"""Compiler turning a validated `NetworkProject` into SUMO inputs via `netconvert`."""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import subprocess
import xml.etree.ElementTree as ET
from collections import defaultdict, deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple
from xml.sax.saxutils import quoteattr

from ..config import resolve_sumo_binary, settings
from .schema import (
    BUILTIN_VTYPES,
    DRIVING_STYLE_PROFILES,
    NetworkProject,
    ObstacleDef,
    PedestrianCrossingDef,
    RoadDef,
    SignalPlanDef,
    UTurnDef,
    ValidationIssue,
    edge_id_for,
    incoming_edge_for_road_at_junction,
    offset_polyline,
    outgoing_edge_for_road_at_junction,
    road_length_m,
    road_polyline,
    split_polyline_at_distances,
    validate_network,
)

logger = logging.getLogger("network_compiler")

COMPILER_VERSION = "17"


def write_text_safe(path: Path, content: str) -> None:
    """Write text atomically when possible, avoiding unnecessary writes."""
    try:
        if path.is_file() and path.read_text(encoding="utf-8") == content:
            return
    except OSError:
        pass
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(content, encoding="utf-8")
    try:
        os.replace(tmp, path)
    except PermissionError:
        path.write_text(content, encoding="utf-8")
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


class CompileError(Exception):
    """Raised when validation or SUMO compilation fails."""

    def __init__(self, message: str, issues: Optional[List[ValidationIssue]] = None):
        super().__init__(message)
        self.issues: List[ValidationIssue] = issues or [
            ValidationIssue(severity="error", code="compile_error", message=message)
        ]


@dataclass
class CompileResult:
    network_id: str
    build_dir: Path
    net_file: Path
    route_file: Path
    sumocfg_file: Path
    tll_file: Optional[Path]
    content_hash: str
    from_cache: bool
    stops_file: Optional[Path] = None
    warnings: List[str] = field(default_factory=list)
    flow_routes: Dict[str, List[str]] = field(default_factory=dict)  # flow_id -> list of edge IDs
    stop_meta: Dict[str, Dict[str, Any]] = field(default_factory=dict)  # stop_id -> {edge, lane, start_pos, end_pos, bus_only, name}
    crossing_meta: List[Dict[str, Any]] = field(default_factory=list)  # pedestrian zebra crossing metadata


def compute_project_hash(project: NetworkProject) -> str:
    canonical = json.dumps(
        {
            "compiler_version": COMPILER_VERSION,
            "step_length": settings.STEP_LENGTH,
            "project": project.model_dump(by_alias=True),
        },
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


@dataclass
class _EdgeSpec:
    id: str
    from_node: str
    to_node: str
    num_lanes: int
    speed_ms: float
    width: float
    shape: List[List[float]]
    road_id: str
    direction: str  # "forward" | "backward"
    start_dist_m: float
    end_dist_m: float


@dataclass
class _ConnSpec:
    from_edge: str
    to_edge: str
    from_lane: int
    to_lane: int
    speed_ms: Optional[float] = None
    pass_priority: bool = False
    cont_pos: Optional[float] = None


@dataclass
class _UTurnFlowSpec:
    id: str
    route_id: str
    edges: List[str]
    vehs_per_hour: float


@dataclass
class _RoadLayout:
    # (node_id, x, y, node_type) where node_type is "priority" or "traffic_light"
    extra_nodes: List[Tuple[str, float, float, str]]
    edges: List[_EdgeSpec]
    connections: List[_ConnSpec]
    uturn_flows: List[_UTurnFlowSpec]
    # (road_id, direction) -> ordered list of _EdgeSpec along travel direction
    road_edges: Dict[Tuple[str, str], List[_EdgeSpec]]
    crossing_meta: List[Dict[str, Any]] = field(default_factory=list)


def _build_road_layout(project: NetworkProject) -> _RoadLayout:
    junctions_by_id = {j.id: j for j in project.junctions}
    width = project.settings.lane_width_m
    offset_sign = 1.0 if project.settings.drive_side == "left" else -1.0

    extra_nodes: List[Tuple[str, float, float, str]] = []
    edges: List[_EdgeSpec] = []
    connections: List[_ConnSpec] = []
    uturn_flows: List[_UTurnFlowSpec] = []
    road_edges: Dict[Tuple[str, str], List[_EdgeSpec]] = {}
    crossing_meta: List[Dict[str, Any]] = []

    for r in project.roads:
        speed_ms = (r.speed_kmh if r.speed_kmh is not None else project.settings.default_speed_kmh) / 3.6
        base_poly = road_polyline(r, junctions_by_id)
        total_len = road_length_m(r, junctions_by_id)
        median_offset = (r.median_width_m / 2.0) * offset_sign if (r.lanes_back > 0 and r.median_width_m > 0) else 0.0

        active_uturns = r.uturns if r.lanes_back >= 1 else []
        active_crossings = r.crossings or []

        if not active_uturns and not active_crossings:
            fwd_shape = offset_polyline(base_poly, median_offset) if (r.points or median_offset != 0.0) else []
            fwd_edge = _EdgeSpec(
                id=edge_id_for(r.id, "forward"),
                from_node=r.from_junction,
                to_node=r.to_junction,
                num_lanes=r.lanes,
                speed_ms=speed_ms,
                width=width,
                shape=fwd_shape,
                road_id=r.id,
                direction="forward",
                start_dist_m=0.0,
                end_dist_m=total_len,
            )
            edges.append(fwd_edge)
            road_edges[(r.id, "forward")] = [fwd_edge]

            if r.lanes_back > 0:
                rev_poly = list(reversed(base_poly))
                bwd_shape = offset_polyline(rev_poly, median_offset) if (r.points or median_offset != 0.0) else []
                bwd_edge = _EdgeSpec(
                    id=edge_id_for(r.id, "backward"),
                    from_node=r.to_junction,
                    to_node=r.from_junction,
                    num_lanes=r.lanes_back,
                    speed_ms=speed_ms,
                    width=width,
                    shape=bwd_shape,
                    road_id=r.id,
                    direction="backward",
                    start_dist_m=0.0,
                    end_dist_m=total_len,
                )
                edges.append(bwd_edge)
                road_edges[(r.id, "backward")] = [bwd_edge]
            continue

        # Road with 1+ mid-road splits (U-turns and/or Pedestrian Crossings)
        split_events: List[Tuple[float, str, Any]] = []
        for ut in active_uturns:
            pos = ut.position_m if ut.position_m is not None else round(total_len / 2.0, 2)
            pos = max(5.0, min(total_len - 5.0, pos))
            split_events.append((pos, "uturn", ut))
        for cx in active_crossings:
            pos = max(5.0, min(total_len - 5.0, cx.position_m))
            split_events.append((pos, "crossing", cx))
        split_events.sort(key=lambda item: item[0])

        split_dists = [p for p, _, _ in split_events]
        sub_polys, split_pts = split_polyline_at_distances(base_poly, split_dists)

        node_chain = [r.from_junction]
        for idx_s, ((pos, kind, obj), sp) in enumerate(zip(split_events, split_pts)):
            if kind == "uturn":
                nid = f"ut_{r.id}_{obj.id}"
                extra_nodes.append((nid, sp[0], sp[1], "priority"))
            else:
                nid = f"px_{r.id}_{obj.id}"
                extra_nodes.append((nid, sp[0], sp[1], "traffic_light"))
                # Compute road travel heading at the split point from adjacent sub-polyline
                seg_poly = sub_polys[idx_s]
                if len(seg_poly) >= 2:
                    p1, p2 = seg_poly[-2], seg_poly[-1]
                    hdg = math.atan2(p2[1] - p1[1], p2[0] - p1[0])
                else:
                    hdg = 0.0
                total_road_w = (r.lanes + r.lanes_back) * width + (r.median_width_m if r.lanes_back > 0 else 0.0)
                crossing_meta.append(
                    {
                        "id": f"{r.id}_{obj.id}",
                        "tl_id": nid,
                        "road_id": r.id,
                        "name": obj.name or obj.id,
                        "x": round(sp[0], 2),
                        "y": round(sp[1], 2),
                        "heading": round(hdg, 4),
                        "width_m": float(obj.width_m),
                        "road_width_m": round(total_road_w, 2),
                        "vehicle_green_s": float(obj.vehicle_green_s),
                        "ped_green_s": float(obj.ped_green_s),
                        "amber_s": float(obj.amber_s),
                        "offset_s": float(obj.offset_s),
                    }
                )
            node_chain.append(nid)
        node_chain.append(r.to_junction)

        # Forward sub-edges: 0..k
        fwd_list: List[_EdgeSpec] = []
        cum_d = 0.0
        for i, sub_p in enumerate(sub_polys):
            seg_end = split_dists[i] if i < len(split_dists) else total_len
            shp = offset_polyline(sub_p, median_offset) if (len(sub_p) > 2 or median_offset != 0.0) else []
            spec = _EdgeSpec(
                id=f"{edge_id_for(r.id, 'forward')}_{i}",
                from_node=node_chain[i],
                to_node=node_chain[i + 1],
                num_lanes=r.lanes,
                speed_ms=speed_ms,
                width=width,
                shape=shp,
                road_id=r.id,
                direction="forward",
                start_dist_m=cum_d,
                end_dist_m=seg_end,
            )
            edges.append(spec)
            fwd_list.append(spec)
            cum_d = seg_end
        road_edges[(r.id, "forward")] = fwd_list

        # Backward sub-edges ordered along backward travel (from to_junction -> from_junction)
        bwd_list: List[_EdgeSpec] = []
        num_subs = len(sub_polys)
        if r.lanes_back > 0:
            cum_b = 0.0
            for j in range(num_subs):
                orig_i = num_subs - 1 - j
                sub_p = list(reversed(sub_polys[orig_i]))
                seg_len = (split_dists[orig_i] if orig_i < len(split_dists) else total_len) - (
                    split_dists[orig_i - 1] if orig_i > 0 else 0.0
                )
                shp = offset_polyline(sub_p, median_offset) if (len(sub_p) > 2 or median_offset != 0.0) else []
                spec = _EdgeSpec(
                    id=f"{edge_id_for(r.id, 'backward')}_{j}",
                    from_node=node_chain[orig_i + 1],
                    to_node=node_chain[orig_i],
                    num_lanes=r.lanes_back,
                    speed_ms=speed_ms,
                    width=width,
                    shape=shp,
                    road_id=r.id,
                    direction="backward",
                    start_dist_m=cum_b,
                    end_dist_m=cum_b + seg_len,
                )
                edges.append(spec)
                bwd_list.append(spec)
                cum_b += seg_len
            road_edges[(r.id, "backward")] = bwd_list

        # Explicit connections at each split node: straight-through + allowed U-turns
        for i, (_, kind, obj) in enumerate(split_events):
            f_in = fwd_list[i]
            f_out = fwd_list[i + 1]
            for lane in range(r.lanes):
                connections.append(_ConnSpec(f_in.id, f_out.id, lane, lane))

            if r.lanes_back > 0:
                b_in = bwd_list[num_subs - 2 - i]
                b_out = bwd_list[num_subs - 1 - i]
                for lane in range(r.lanes_back):
                    connections.append(_ConnSpec(b_in.id, b_out.id, lane, lane))

                if kind == "uturn":
                    ut: UTurnDef = obj
                    ut_lanes = min(ut.lanes, r.lanes, r.lanes_back)
                    uturn_speed_ms = max(2.0, round(speed_ms * 0.5, 2))
                    if ut.direction in ("forward", "both"):
                        for k in range(ut_lanes):
                            connections.append(
                                _ConnSpec(
                                    f_in.id,
                                    b_out.id,
                                    r.lanes - 1 - k,
                                    r.lanes_back - 1 - k,
                                    speed_ms=uturn_speed_ms,
                                    pass_priority=True,
                                    cont_pos=0.0,
                                )
                            )
                    if ut.direction in ("backward", "both"):
                        for k in range(ut_lanes):
                            connections.append(
                                _ConnSpec(
                                    b_in.id,
                                    f_out.id,
                                    r.lanes_back - 1 - k,
                                    r.lanes - 1 - k,
                                    speed_ms=uturn_speed_ms,
                                    pass_priority=True,
                                    cont_pos=0.0,
                                )
                            )

    return _RoadLayout(
        extra_nodes=extra_nodes,
        edges=edges,
        connections=connections,
        uturn_flows=uturn_flows,
        road_edges=road_edges,
        crossing_meta=crossing_meta,
    )


def _incoming_edge_id(road: RoadDef, junction_id: str, layout: _RoadLayout) -> Optional[str]:
    if road.to_junction == junction_id and road.lanes >= 1:
        seq = layout.road_edges.get((road.id, "forward"))
        return seq[-1].id if seq else None
    if road.from_junction == junction_id and road.lanes_back >= 1:
        seq = layout.road_edges.get((road.id, "backward"))
        return seq[-1].id if seq else None
    return None


def _outgoing_edge_id(road: RoadDef, junction_id: str, layout: _RoadLayout) -> Optional[str]:
    if road.from_junction == junction_id and road.lanes >= 1:
        seq = layout.road_edges.get((road.id, "forward"))
        return seq[0].id if seq else None
    if road.to_junction == junction_id and road.lanes_back >= 1:
        seq = layout.road_edges.get((road.id, "backward"))
        return seq[0].id if seq else None
    return None


def _write_nod_xml(project: NetworkProject, layout: _RoadLayout, path: Path) -> None:
    plans_by_junc = {s.junction: s for s in project.signals}
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<nodes xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" '
        'xsi:noNamespaceSchemaLocation="http://sumo.dlr.de/xsd/nodes_file.xsd">',
    ]
    for j in project.junctions:
        extra = ""
        if j.type == "traffic_light":
            plan = plans_by_junc.get(j.id)
            tl_type = plan.controller if (plan and plan.controller in ("static", "actuated", "delay_based")) else "static"
            extra = f' tlType="{tl_type}"'
        lines.append(
            f'    <node id={quoteattr(j.id)} x="{j.x:g}" y="{j.y:g}" type={quoteattr(j.type)}{extra}/>'
        )
    for nid, nx, ny, ntype in layout.extra_nodes:
        tl_attr = ' tlType="static"' if ntype == "traffic_light" else ""
        lines.append(f'    <node id={quoteattr(nid)} x="{nx:g}" y="{ny:g}" type={quoteattr(ntype)}{tl_attr}/>')
    lines.append("</nodes>")
    write_text_safe(path, "\n".join(lines) + "\n")


def _write_edg_xml(project: NetworkProject, layout: _RoadLayout, path: Path) -> None:
    closures: Dict[Tuple[str, str], Set[int]] = defaultdict(set)
    for obs in project.obstacles:
        if obs.kind == "lane_closure":
            closures[(obs.road, obs.direction)].add(obs.lane)

    bus_lanes: Dict[Tuple[str, str], Set[int]] = defaultdict(set)
    for r in project.roads:
        for lidx in r.bus_only_lanes_forward:
            bus_lanes[(r.id, "forward")].add(lidx)
        for lidx in r.bus_only_lanes_backward:
            bus_lanes[(r.id, "backward")].add(lidx)

    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<edges xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" '
        'xsi:noNamespaceSchemaLocation="http://sumo.dlr.de/xsd/edges_file.xsd">',
    ]

    for edge in layout.edges:
        shape_str = " ".join(f"{p[0]:g},{p[1]:g}" for p in edge.shape) if edge.shape else ""
        shape_attr = f" shape={quoteattr(shape_str)}" if shape_str else ""
        closed_set = closures.get((edge.road_id, edge.direction), set())
        bus_set = bus_lanes.get((edge.road_id, edge.direction), set()) - closed_set
        header = (
            f'    <edge id={quoteattr(edge.id)} from={quoteattr(edge.from_node)} to={quoteattr(edge.to_node)} '
            f'numLanes="{edge.num_lanes}" speed="{edge.speed_ms:.3f}" width="{edge.width:g}"{shape_attr}'
        )
        if bus_set or closed_set:
            lines.append(header + ">")
            for lane_idx in range(edge.num_lanes):
                if lane_idx in closed_set:
                    lines.append(f'        <lane index="{lane_idx}" disallow="all"/>')
                elif lane_idx in bus_set:
                    lines.append(f'        <lane index="{lane_idx}" allow="bus"/>')
                elif bus_set:
                    # When BRTS bus-only lanes exist on this edge, keep buses strictly in those lane(s)
                    lines.append(f'        <lane index="{lane_idx}" disallow="bus"/>')
            lines.append("    </edge>")
        else:
            lines.append(header + "/>")

    lines.append("</edges>")
    write_text_safe(path, "\n".join(lines) + "\n")


def _write_con_xml(layout: _RoadLayout, path: Path) -> Optional[Path]:
    if not layout.connections:
        if path.exists():
            path.unlink(missing_ok=True)
        return None
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<connections xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" '
        'xsi:noNamespaceSchemaLocation="http://sumo.dlr.de/xsd/connections_file.xsd">',
    ]
    for c in layout.connections:
        spd = f' speed="{c.speed_ms:.2f}"' if c.speed_ms is not None else ""
        pass_attr = ' pass="true"' if c.pass_priority else ""
        cont_attr = f' contPos="{c.cont_pos:g}"' if c.cont_pos is not None else ""
        lines.append(
            f'    <connection from={quoteattr(c.from_edge)} to={quoteattr(c.to_edge)} '
            f'fromLane="{c.from_lane}" toLane="{c.to_lane}"{spd}{pass_attr}{cont_attr}/>'
        )
    lines.append("</connections>")
    write_text_safe(path, "\n".join(lines) + "\n")
    return path


def _write_netccfg(
    project: NetworkProject,
    nod_name: str,
    edg_name: str,
    con_name: Optional[str],
    net_name: str,
    path: Path,
) -> None:
    lefthand = "true" if project.settings.drive_side == "left" else "false"
    con_line = f'        <connection-files value={quoteattr(con_name)}/>\n' if con_name else ""
    xml = f"""<?xml version="1.0" encoding="UTF-8"?>
<configuration xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://sumo.dlr.de/xsd/netconvertConfiguration.xsd">
    <input>
        <node-files value={quoteattr(nod_name)}/>
        <edge-files value={quoteattr(edg_name)}/>
{con_line}    </input>
    <output>
        <output-file value={quoteattr(net_name)}/>
    </output>
    <processing>
        <lefthand value="{lefthand}"/>
        <no-turnarounds value="true"/>
        <junctions.corner-detail value="5"/>
        <offset.disable-normalization value="true"/>
    </processing>
    <tls_building>
        <tls.guess value="false"/>
    </tls_building>
    <report>
        <verbose value="false"/>
    </report>
</configuration>
"""
    write_text_safe(path, xml)


def _run_netconvert(netccfg_path: Path) -> List[str]:
    netconvert_bin = resolve_sumo_binary("netconvert")
    try:
        proc = subprocess.run(
            [netconvert_bin, "-c", str(netccfg_path)],
            cwd=str(netccfg_path.parent),
            capture_output=True,
            text=True,
            timeout=30,
        )
    except FileNotFoundError:
        raise CompileError(
            f"netconvert binary not found ('{netconvert_bin}'). Ensure Eclipse SUMO is installed and SUMO_HOME is set."
        )
    except subprocess.TimeoutExpired:
        raise CompileError("netconvert timed out after 30 seconds.")

    warnings: List[str] = []
    for line in (proc.stdout + "\n" + proc.stderr).splitlines():
        stripped = line.strip()
        if stripped.startswith("Warning:"):
            warnings.append(stripped)

    if proc.returncode != 0:
        err_lines = [l.strip() for l in (proc.stderr or proc.stdout).splitlines() if l.strip()]
        summary = "\n".join(err_lines[:10]) or f"netconvert exited with code {proc.returncode}"
        raise CompileError(f"netconvert failed:\n{summary}")

    return warnings


def _parse_compiled_net(net_path: Path) -> Tuple[
    Dict[str, Set[str]],
    Dict[str, float],
    Dict[str, Dict[int, str]],
    Dict[str, Dict[int, str]],
    Dict[str, Dict[int, str]],
]:
    """Parse compiled `.net.xml` for:
    - adjacency: edge_id -> set of reachable next edge_ids (excluding internal edges)
    - lane_lengths: lane_id -> compiled length in metres
    - tl_links: tl_id -> {linkIndex: from_edge_id}
    - tl_link_dirs: tl_id -> {linkIndex: SUMO turn dir ('l','r','s','t',...)}
    - junction_responses: junction_id -> {request_index: response bitstring}
    """
    root = ET.parse(net_path).getroot()

    adjacency: Dict[str, Set[str]] = defaultdict(set)
    lane_lengths: Dict[str, float] = {}
    tl_links: Dict[str, Dict[int, str]] = defaultdict(dict)
    tl_link_dirs: Dict[str, Dict[int, str]] = defaultdict(dict)
    junction_responses: Dict[str, Dict[int, str]] = defaultdict(dict)

    for edge in root.findall("edge"):
        if edge.get("function") == "internal":
            continue
        for lane in edge.findall("lane"):
            lid = lane.get("id")
            if lid:
                lane_lengths[lid] = float(lane.get("length", "0.0"))

    for conn in root.findall("connection"):
        frm = conn.get("from", "")
        to = conn.get("to", "")
        if not frm.startswith(":") and not to.startswith(":"):
            adjacency[frm].add(to)
        tl = conn.get("tl")
        link_idx = conn.get("linkIndex")
        if tl and link_idx is not None:
            idx_int = int(link_idx)
            tl_links[tl][idx_int] = frm
            tl_link_dirs[tl][idx_int] = (conn.get("dir") or "").lower()

    for junc in root.findall("junction"):
        jid = junc.get("id")
        if not jid or junc.get("type") == "internal":
            continue
        for req in junc.findall("request"):
            idx = req.get("index")
            resp = req.get("response") or req.get("foes") or ""
            if idx is not None:
                junction_responses[jid][int(idx)] = resp

    return adjacency, lane_lengths, tl_links, tl_link_dirs, junction_responses


def _bfs_shortest_path(adjacency: Dict[str, Set[str]], start_edge: str, end_edge: str) -> Optional[List[str]]:
    if start_edge == end_edge:
        return [start_edge]
    queue: deque[List[str]] = deque([[start_edge]])
    visited = {start_edge}
    while queue:
        path = queue.popleft()
        last = path[-1]
        for nxt in sorted(adjacency.get(last, set())):
            if nxt == end_edge:
                return path + [nxt]
            if nxt not in visited:
                visited.add(nxt)
                queue.append(path + [nxt])
    return None


def _resolve_flow_routes(
    project: NetworkProject,
    layout: _RoadLayout,
    adjacency: Dict[str, Set[str]],
) -> Tuple[Dict[str, List[str]], List[ValidationIssue]]:
    connected: Dict[str, List[RoadDef]] = defaultdict(list)
    for r in project.roads:
        connected[r.from_junction].append(r)
        connected[r.to_junction].append(r)

    routes: Dict[str, List[str]] = {}
    issues: List[ValidationIssue] = []

    for flow in project.demand.flows:
        orig_roads = connected.get(flow.from_junction, [])
        dest_roads = connected.get(flow.to_junction, [])
        if not orig_roads or not dest_roads:
            continue
        start_edge = _outgoing_edge_id(orig_roads[0], flow.from_junction, layout)
        end_edge = _incoming_edge_id(dest_roads[0], flow.to_junction, layout)
        if not start_edge or not end_edge:
            continue

        path = _bfs_shortest_path(adjacency, start_edge, end_edge)
        if path is None:
            issues.append(
                ValidationIssue(
                    severity="error",
                    code="unreachable_flow",
                    message=f"No route from '{flow.from_junction}' to '{flow.to_junction}' for flow '{flow.id}'.",
                    element_type="flow",
                    element_id=flow.id,
                )
            )
        else:
            routes[flow.id] = path

    return routes, issues


def _build_phase_state_string(
    num_links: int,
    link_to_edge: Dict[int, str],
    responses: Dict[int, str],
    green_edges: Set[str],
    free_turn_indices: Set[int],
) -> str:
    green_indices = {idx for idx, edge in link_to_edge.items() if edge in green_edges}
    chars: List[str] = []
    for i in range(num_links):
        if i not in green_indices:
            chars.append("g" if i in free_turn_indices else "r")
            continue
        resp = responses.get(i, "")
        must_yield = False
        if resp:
            n = len(resp)
            for j in green_indices:
                if j == i:
                    continue
                pos = n - 1 - j
                if 0 <= pos < n and resp[pos] == "1":
                    must_yield = True
                    break
        chars.append("g" if must_yield else "G")
    return "".join(chars)


def _write_tll_xml(
    project: NetworkProject,
    layout: _RoadLayout,
    tl_links: Dict[str, Dict[int, str]],
    tl_link_dirs: Dict[str, Dict[int, str]],
    junction_responses: Dict[str, Dict[int, str]],
    path: Path,
) -> Optional[Path]:
    if not project.signals and not layout.crossing_meta:
        return None

    roads_by_id = {r.id: r for r in project.roads}
    free_dir = "l" if project.settings.drive_side == "left" else "r"
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<additional xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" '
        'xsi:noNamespaceSchemaLocation="http://sumo.dlr.de/xsd/additional_file.xsd">',
    ]

    wrote_any = False
    for plan in project.signals:
        if plan.controller == "auto" or not plan.phases:
            continue
        link_map = tl_links.get(plan.junction)
        if not link_map:
            continue
        dir_map = tl_link_dirs.get(plan.junction, {})
        num_links = max(link_map.keys()) + 1
        responses = junction_responses.get(plan.junction, {})
        wrote_any = True

        free_turn_edges: Set[str] = set()
        for rid in plan.free_turn_approaches:
            r = roads_by_id.get(rid)
            if r:
                inc = _incoming_edge_id(r, plan.junction, layout)
                if inc:
                    free_turn_edges.add(inc)
        free_turn_indices: Set[int] = {
            idx
            for idx, edge in link_map.items()
            if edge in free_turn_edges and dir_map.get(idx, "") == free_dir
        }

        tl_type = plan.controller if plan.controller in ("static", "actuated", "delay_based") else "static"
        lines.append(
            f'    <tlLogic id={quoteattr(plan.junction)} type="{tl_type}" '
            f'programID="traffis" offset="{plan.offset_s:g}">'
        )
        if tl_type == "actuated":
            lines.append(f'        <param key="max-gap" value="{plan.max_gap_s:g}"/>')

        for phase in plan.phases:
            green_edges: Set[str] = set()
            for rid in phase.approaches:
                r = roads_by_id.get(rid)
                if r:
                    inc = _incoming_edge_id(r, plan.junction, layout)
                    if inc:
                        green_edges.add(inc)

            green_state = _build_phase_state_string(
                num_links, link_map, responses, green_edges, free_turn_indices
            )
            dur_attrs = f'duration="{phase.green_s:g}"'
            if tl_type in ("actuated", "delay_based"):
                min_dur = phase.min_s if phase.min_s is not None else max(5.0, round(phase.green_s * 0.4, 1))
                max_dur = phase.max_s if phase.max_s is not None else max(min_dur, round(phase.green_s * 1.8, 1))
                dur_attrs += f' minDur="{min_dur:g}" maxDur="{max_dur:g}"'
            lines.append(f'        <phase {dur_attrs} state="{green_state}"/>')

            if plan.amber_s > 0:
                amber_chars = []
                for idx, c in enumerate(green_state):
                    if idx in free_turn_indices:
                        amber_chars.append("g")
                    elif c in ("G", "g"):
                        amber_chars.append("y")
                    else:
                        amber_chars.append("r")
                lines.append(f'        <phase duration="{plan.amber_s:g}" state="{"".join(amber_chars)}"/>')

            if plan.all_red_s > 0:
                all_red_chars = ["g" if idx in free_turn_indices else "r" for idx in range(num_links)]
                lines.append(f'        <phase duration="{plan.all_red_s:g}" state="{"".join(all_red_chars)}"/>')

        lines.append("    </tlLogic>")

    # Mid-block pedestrian zebra crossings: all-green -> amber -> all-red (pedestrians cross)
    for cx in layout.crossing_meta:
        tl_id = cx["tl_id"]
        link_map = tl_links.get(tl_id)
        if not link_map:
            continue
        num_links = max(link_map.keys()) + 1
        wrote_any = True
        lines.append(
            f'    <tlLogic id={quoteattr(tl_id)} type="static" '
            f'programID="traffis" offset="{cx["offset_s"]:g}">'
        )
        lines.append(f'        <phase duration="{cx["vehicle_green_s"]:g}" state="{"G" * num_links}"/>')
        if cx["amber_s"] > 0:
            lines.append(f'        <phase duration="{cx["amber_s"]:g}" state="{"y" * num_links}"/>')
        lines.append(f'        <phase duration="{cx["ped_green_s"]:g}" state="{"r" * num_links}"/>')
        lines.append("    </tlLogic>")

    lines.append("</additional>")
    if not wrote_any:
        return None

    write_text_safe(path, "\n".join(lines) + "\n")
    return path


def _resolve_flow_vtype_rates(project: NetworkProject, flow_vph: float, flow_counts: Optional[Dict[str, float]]) -> Dict[str, float]:
    """Return exact per-vehicle-type vehs/hour for a flow.

    Priority:
    1. Per-flow `vehicle_counts` (absolute veh/h per vehicle type)
    2. Network-level `demand.vehicle_counts` (absolute veh/h per vehicle type)
    3. Legacy `demand.vehicle_mix` shares multiplied by `flow_vph`
    """
    if flow_counts is not None:
        return {vt: float(vph) for vt, vph in flow_counts.items() if vt in BUILTIN_VTYPES and vph > 0}
    if project.demand.vehicle_counts is not None:
        return {vt: float(vph) for vt, vph in project.demand.vehicle_counts.items() if vt in BUILTIN_VTYPES and vph > 0}
    if flow_vph <= 0:
        return {}
    return {
        vt: round(flow_vph * share, 2)
        for vt, share in project.demand.vehicle_mix.items()
        if vt in BUILTIN_VTYPES and share > 0
    }


def _write_rou_xml(
    project: NetworkProject,
    layout: _RoadLayout,
    flow_routes: Dict[str, List[str]],
    lane_lengths: Dict[str, float],
    path: Path,
    warnings: List[str],
) -> None:
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<routes xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" '
        'xsi:noNamespaceSchemaLocation="http://sumo.dlr.de/xsd/routes_file.xsd">',
    ]

    style_attrs = DRIVING_STYLE_PROFILES.get(project.settings.driving_style, DRIVING_STYLE_PROFILES["normal"])
    for vid, base_attrs in BUILTIN_VTYPES.items():
        attrs = {**base_attrs, **style_attrs}
        attr_str = " ".join(f"{k}={quoteattr(v)}" for k, v in attrs.items())
        lines.append(f'    <vType id={quoteattr(vid)} {attr_str}/>')
    lines.append("")

    # Blockage obstacles as stationary vehicles with permanent stops
    blockages: List[ObstacleDef] = [o for o in project.obstacles if o.kind == "blockage"]
    for obs in blockages:
        ob_len = obs.length_m or 8.0
        vtype_id = f"obs_type_{obs.id}"
        lines.append(
            f'    <vType id={quoteattr(vtype_id)} vClass="emergency" guiShape="truck" '
            f'color="#ef4444" length="{ob_len:g}" width="2.2" maxSpeed="0.1" accel="0.5" decel="4.5"/>'
        )
    if blockages:
        lines.append("")

    for flow in project.demand.flows:
        edges = flow_routes.get(flow.id)
        if not edges:
            continue
        lines.append(f'    <route id={quoteattr(f"r_{flow.id}")} edges={quoteattr(" ".join(edges))}/>')
    for utf in layout.uturn_flows:
        lines.append(f'    <route id={quoteattr(utf.route_id)} edges={quoteattr(" ".join(utf.edges))}/>')
    if flow_routes or layout.uturn_flows:
        lines.append("")

    for obs in blockages:
        sub_edges = layout.road_edges.get((obs.road, obs.direction)) or []
        pos_m = obs.position_m or 0.0
        target_spec = sub_edges[0] if sub_edges else None
        local_pos = pos_m
        for sp in sub_edges:
            if sp.start_dist_m <= pos_m <= sp.end_dist_m:
                target_spec = sp
                local_pos = pos_m - sp.start_dist_m
                break
        eid = target_spec.id if target_spec else edge_id_for(obs.road, obs.direction)
        lid = f"{eid}_{obs.lane}"
        ob_len = obs.length_m or 8.0
        raw_end = local_pos + ob_len
        compiled_len = lane_lengths.get(lid)
        end_pos = raw_end
        if compiled_len is not None and compiled_len > 0:
            max_end = max(ob_len + 0.5, compiled_len - 1.0)
            if raw_end > max_end:
                end_pos = max_end
                warnings.append(
                    f"Obstacle '{obs.id}' end position clamped from {raw_end:.1f}m to {end_pos:.1f}m "
                    f"(compiled lane length {compiled_len:.1f}m)."
                )
        lines.append(
            f'    <vehicle id={quoteattr(f"obs_{obs.id}")} type={quoteattr(f"obs_type_{obs.id}")} '
            f'depart="0" departLane="{obs.lane}" departPos="{end_pos:.2f}" departSpeed="0">'
        )
        lines.append(f'        <route edges={quoteattr(eid)}/>')
        lines.append(
            f'        <stop lane={quoteattr(lid)} endPos="{end_pos:.2f}" duration="100000" parking="false"/>'
        )
        lines.append("    </vehicle>")
    if blockages:
        lines.append("")

    # Track which compiled edges have BRTS bus-only lanes or a closed lane 0
    edge_has_brts: Set[str] = set()
    edge_lane0_closed: Set[str] = set()
    closed_lane0_roads: Set[Tuple[str, str]] = {
        (obs.road, obs.direction)
        for obs in project.obstacles
        if obs.kind == "lane_closure" and obs.lane == 0
    }
    roads_by_id = {r.id: r for r in project.roads}
    for edge in layout.edges:
        r = roads_by_id.get(edge.road_id)
        if r:
            bl = r.bus_only_lanes_forward if edge.direction == "forward" else r.bus_only_lanes_backward
            if bl:
                edge_has_brts.add(edge.id)
        if (edge.road_id, edge.direction) in closed_lane0_roads:
            edge_lane0_closed.add(edge.id)

    is_chaotic = project.settings.driving_style == "chaotic"
    depart_pos_lat_attr = ' departPosLat="random"' if is_chaotic else ""
    for flow in project.demand.flows:
        if flow.id not in flow_routes:
            continue
        start_edge = flow_routes[flow.id][0] if flow_routes[flow.id] else ""
        vtype_rates = _resolve_flow_vtype_rates(project, flow.vehs_per_hour, flow.vehicle_counts)
        for vt, vph in vtype_rates.items():
            if vph <= 0:
                continue
            fid = f"{flow.id}__{vt}"
            if vt == "bus" and start_edge not in edge_has_brts and start_edge not in edge_lane0_closed:
                depart_lane = "0"
            else:
                depart_lane = "best"
            lines.append(
                f'    <flow id={quoteattr(fid)} route={quoteattr(f"r_{flow.id}")} type={quoteattr(vt)} '
                f'begin="0" end="100000" vehsPerHour="{vph:g}" '
                f'departLane="{depart_lane}" departPos="base"{depart_pos_lat_attr} departSpeed="max"/>'
            )
    for utf in layout.uturn_flows:
        vtype_rates = _resolve_flow_vtype_rates(project, utf.vehs_per_hour, None)
        for vt, vph in vtype_rates.items():
            if vph <= 0:
                continue
            fid = f"{utf.id}__{vt}"
            lines.append(
                f'    <flow id={quoteattr(fid)} route={quoteattr(utf.route_id)} type={quoteattr(vt)} '
                f'begin="0" end="100000" vehsPerHour="{vph:g}" '
                f'departLane="best" departPos="base" departSpeed="max"/>'
            )

    lines.append("</routes>")
    write_text_safe(path, "\n".join(lines) + "\n")


def _write_stops_xml(
    project: NetworkProject,
    layout: _RoadLayout,
    lane_lengths: Dict[str, float],
    path: Path,
    warnings: List[str],
) -> Tuple[Optional[Path], Dict[str, Dict[str, Any]]]:
    if not project.stops:
        if path.exists():
            path.unlink(missing_ok=True)
        return None, {}

    roads_by_id = {r.id: r for r in project.roads}
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<additional xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" '
        'xsi:noNamespaceSchemaLocation="http://sumo.dlr.de/xsd/additional_file.xsd">',
    ]
    stop_meta: Dict[str, Dict[str, Any]] = {}

    for st in project.stops:
        sub_edges = layout.road_edges.get((st.road, st.direction)) or []
        pos_m = st.position_m
        target_spec = sub_edges[0] if sub_edges else None
        local_pos = pos_m
        for sp in sub_edges:
            if sp.start_dist_m <= pos_m <= sp.end_dist_m:
                target_spec = sp
                local_pos = pos_m - sp.start_dist_m
                break
        eid = target_spec.id if target_spec else edge_id_for(st.road, st.direction)
        lid = f"{eid}_{st.lane}"
        compiled_len = lane_lengths.get(lid)
        if compiled_len is None or compiled_len <= 1.0:
            warnings.append(f"Transit stop '{st.id}' skipped because lane '{lid}' was not found in compiled network.")
            continue

        stop_len = min(st.length_m, max(4.0, compiled_len - 2.0))
        start_pos = max(1.0, min(local_pos, compiled_len - stop_len - 1.0))
        end_pos = min(compiled_len - 0.5, start_pos + stop_len)
        if end_pos <= start_pos + 1.0:
            start_pos = max(0.5, compiled_len - 5.0)
            end_pos = compiled_len - 0.5

        road = roads_by_id.get(st.road)
        bus_only_set = set(
            (road.bus_only_lanes_forward if st.direction == "forward" else road.bus_only_lanes_backward)
            if road
            else []
        )
        is_bus_only = st.lane in bus_only_set
        name_val = st.name or st.id
        lines.append(
            f'    <busStop id={quoteattr(st.id)} lane={quoteattr(lid)} '
            f'startPos="{start_pos:.2f}" endPos="{end_pos:.2f}" name={quoteattr(name_val)}/>'
        )
        stop_meta[st.id] = {
            "edge": eid,
            "lane": lid,
            "start_pos": round(start_pos, 2),
            "end_pos": round(end_pos, 2),
            "bus_only": is_bus_only,
            "allows_bus": (not bus_only_set) or is_bus_only,
            "name": name_val,
        }

    lines.append("</additional>")
    if not stop_meta:
        if path.exists():
            path.unlink(missing_ok=True)
        return None, {}

    write_text_safe(path, "\n".join(lines) + "\n")
    return path, stop_meta


def _write_sumocfg(net_name: str, rou_name: str, additional_files: List[str], path: Path) -> None:
    add_val = ",".join(additional_files)
    add_line = f'        <additional-files value={quoteattr(add_val)}/>\n' if add_val else ""
    xml = f"""<?xml version="1.0" encoding="UTF-8"?>
<configuration xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://sumo.dlr.de/xsd/sumoConfiguration.xsd">
    <input>
        <net-file value={quoteattr(net_name)}/>
        <route-files value={quoteattr(rou_name)}/>
{add_line}    </input>
    <time>
        <begin value="0"/>
        <end value="100000"/>
        <step-length value="{settings.STEP_LENGTH:g}"/>
    </time>
    <processing>
        <collision.action value="none"/>
        <extrapolate-departpos value="true"/>
        <time-to-impatience value="5"/>
        <time-to-teleport value="30"/>
    </processing>
    <report>
        <no-step-log value="true"/>
        <no-warnings value="true"/>
    </report>
</configuration>
"""
    write_text_safe(path, xml)


def compile_network(project: NetworkProject, build_dir: Path, force: bool = False) -> CompileResult:
    """Validate and compile `project` into SUMO files inside `build_dir`."""
    issues = validate_network(project)
    errors = [i for i in issues if i.severity == "error"]
    if errors:
        summary = "; ".join(e.message for e in errors[:5])
        raise CompileError(f"Network validation failed: {summary}", issues=errors)

    build_dir.mkdir(parents=True, exist_ok=True)
    nid = project.id
    nod_file = build_dir / f"{nid}.nod.xml"
    edg_file = build_dir / f"{nid}.edg.xml"
    con_file = build_dir / f"{nid}.con.xml"
    netccfg_file = build_dir / f"{nid}.netccfg"
    net_file = build_dir / f"{nid}.net.xml"
    tll_file = build_dir / f"{nid}.tll.xml"
    stops_file = build_dir / f"{nid}.stops.xml"
    rou_file = build_dir / f"{nid}.rou.xml"
    sumocfg_file = build_dir / f"{nid}.sumocfg"
    meta_file = build_dir / ".build_meta.json"

    content_hash = compute_project_hash(project)
    if not force and meta_file.is_file() and net_file.is_file() and rou_file.is_file() and sumocfg_file.is_file():
        try:
            meta = json.loads(meta_file.read_text(encoding="utf-8"))
            if meta.get("hash") == content_hash:
                return CompileResult(
                    network_id=nid,
                    build_dir=build_dir,
                    net_file=net_file,
                    route_file=rou_file,
                    sumocfg_file=sumocfg_file,
                    tll_file=tll_file if meta.get("has_tll") and tll_file.is_file() else None,
                    stops_file=stops_file if meta.get("has_stops") and stops_file.is_file() else None,
                    content_hash=content_hash,
                    from_cache=True,
                    warnings=meta.get("warnings", []),
                    flow_routes=meta.get("flow_routes", {}),
                    stop_meta=meta.get("stop_meta", {}),
                    crossing_meta=meta.get("crossing_meta", []),
                )
        except Exception:
            pass

    layout = _build_road_layout(project)
    _write_nod_xml(project, layout, nod_file)
    _write_edg_xml(project, layout, edg_file)
    written_con = _write_con_xml(layout, con_file)
    _write_netccfg(
        project,
        nod_file.name,
        edg_file.name,
        written_con.name if written_con else None,
        net_file.name,
        netccfg_file,
    )

    warnings = _run_netconvert(netccfg_file)

    adjacency, lane_lengths, tl_links, tl_link_dirs, junction_responses = _parse_compiled_net(net_file)

    flow_routes, reach_issues = _resolve_flow_routes(project, layout, adjacency)
    if reach_issues:
        summary = "; ".join(i.message for i in reach_issues[:5])
        raise CompileError(f"Route reachability check failed: {summary}", issues=reach_issues)

    written_tll = _write_tll_xml(project, layout, tl_links, tl_link_dirs, junction_responses, tll_file)
    if written_tll is None and tll_file.exists():
        tll_file.unlink(missing_ok=True)

    written_stops, stop_meta = _write_stops_xml(project, layout, lane_lengths, stops_file, warnings)

    _write_rou_xml(project, layout, flow_routes, lane_lengths, rou_file, warnings)
    additional_files = [f.name for f in (written_tll, written_stops) if f is not None]
    _write_sumocfg(
        net_file.name,
        rou_file.name,
        additional_files,
        sumocfg_file,
    )

    write_text_safe(
        meta_file,
        json.dumps(
            {
                "hash": content_hash,
                "has_tll": written_tll is not None,
                "has_stops": written_stops is not None,
                "warnings": warnings,
                "flow_routes": flow_routes,
                "stop_meta": stop_meta,
                "crossing_meta": layout.crossing_meta,
            },
            indent=2,
        )
        + "\n",
    )

    logger.info("Compiled user network '%s' into %s (%d flows, %d stops, %d crossings)", nid, build_dir, len(flow_routes), len(stop_meta), len(layout.crossing_meta))
    return CompileResult(
        network_id=nid,
        build_dir=build_dir,
        net_file=net_file,
        route_file=rou_file,
        sumocfg_file=sumocfg_file,
        tll_file=written_tll,
        stops_file=written_stops,
        content_hash=content_hash,
        from_cache=False,
        warnings=warnings,
        flow_routes=flow_routes,
        stop_meta=stop_meta,
        crossing_meta=layout.crossing_meta,
    )
