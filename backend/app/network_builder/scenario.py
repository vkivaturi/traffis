"""BaseScenario adapter that runs any compiled `network.json` inside Traffis."""

from __future__ import annotations

import json
import logging
import math
import random
import xml.etree.ElementTree as ET
from collections import defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

import traci

from ..config import settings
from ..scenarios.base import BaseScenario
from ..scenarios.net_geometry import NetGeometry, load_net_geometry
from ..scenarios.settings_loader import ScenarioSettings
from ..schemas import (
    ArmFlowMetrics,
    ArmLabel,
    CentreLine,
    EntryQueue,
    JunctionMetrics,
    LandmarkBox,
    MapCallout,
    NetworkGeometry,
    NetworkInfo,
    ODMetrics,
    PedestrianCrossingMarker,
    ScenarioMetadata,
    SignalGroupTiming,
    SignalHead,
    SpawnOriginInfo,
    SpawnRequest,
    TrafficLightState,
    TransitStopMarker,
)
from .compiler import CompileResult, compile_network
from .schema import (
    DEFAULT_VEHICLE_OCCUPANCY,
    NetworkProject,
    edge_id_for,
    road_polyline,
)

logger = logging.getLogger("user_network_scenario")

QUEUE_ZONE_M = 80.0

# Proactive deadlock-resolution thresholds in simulated seconds (step-rate independent).
STUCK_TIER1_S = 2.5   # override junction hesitation / squeeze around blockage
STUCK_TIER2_S = 6.0   # strong forward nudge + assertive lane/sublane shift
STUCK_TIER3_S = 14.0  # clear truly gridlocked vehicle
STUCK_TIER1_TICKS = max(1, round(STUCK_TIER1_S / settings.STEP_LENGTH))
STUCK_TIER2_TICKS = max(STUCK_TIER1_TICKS + 1, round(STUCK_TIER2_S / settings.STEP_LENGTH))
STUCK_TIER3_TICKS = max(STUCK_TIER2_TICKS + 1, round(STUCK_TIER3_S / settings.STEP_LENGTH))

# SUMO speedMode bitmasks:
# 31 = default (safe speed + accel + decel + RoW + red light)
# 55 = disregard approaching & internal intersection RoW, still obey red lights & safe speed
# 16 = obey red lights only (strong deadlock nudge)
SPEED_MODE_DEFAULT = 31
SPEED_MODE_IGNORE_ROW = 55
SPEED_MODE_NUDGE = 16


def _state_from_chars(chars: List[str]) -> str:
    if any(c in ("G", "g") for c in chars):
        return "green"
    if any(c in ("y", "Y") for c in chars):
        return "yellow"
    return "red"


def _sample_polyline_with_heading(pts: List[List[float]], target_dist: float) -> Tuple[float, float, float]:
    if not pts:
        return 0.0, 0.0, 0.0
    if len(pts) == 1:
        return pts[0][0], pts[0][1], 0.0
    cum = 0.0
    for i in range(len(pts) - 1):
        x1, y1 = pts[i][0], pts[i][1]
        x2, y2 = pts[i + 1][0], pts[i + 1][1]
        seg = math.hypot(x2 - x1, y2 - y1)
        if cum + seg >= target_dist or i == len(pts) - 2:
            t = max(0.0, min(1.0, (target_dist - cum) / seg)) if seg > 1e-6 else 0.0
            hdg = math.atan2(y2 - y1, x2 - x1) if seg > 1e-6 else 0.0
            return x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, hdg
        cum += seg
    x1, y1 = pts[-2][0], pts[-2][1]
    x2, y2 = pts[-1][0], pts[-1][1]
    return x2, y2, math.atan2(y2 - y1, x2 - x1)


class UserNetworkScenario(BaseScenario):
    """Scenario backed by a `network.json` project file and its compiled SUMO build."""

    type = "intersection"
    demand_from_route_file = True
    apply_default_speed_limit = False

    def __init__(self, network_json_path: Path, build_dir: Optional[Path] = None):
        self.network_json_path = Path(network_json_path).resolve()
        self.build_dir = Path(build_dir).resolve() if build_dir else self.network_json_path.parent / "build"

        self.project: NetworkProject = self._load_project()
        self.id = f"net_{self.project.id}"
        self.name = self.project.name
        self.description = self.project.description or f"User network '{self.project.name}'"
        self.tl_id = next((j.id for j in self.project.junctions if j.type == "traffic_light"), "")
        self.tl_x = 0.0
        self.tl_y = 0.0

        self._compile_result: Optional[CompileResult] = None
        self._geometry: Optional[NetGeometry] = None
        self._network_info: Optional[NetworkInfo] = None
        # tl_id -> edge_id -> list of link indices
        self._tl_edge_links: Dict[str, Dict[str, List[int]]] = {}
        self._tl_approach_names: Dict[str, str] = {}
        self._signal_heads: List[SignalHead] = []
        self._flow_map: Dict[str, Tuple[str, str]] = {}  # flow_id -> (from_j, to_j)

        self.settings = ScenarioSettings(
            default_speed_kmh=self.project.settings.default_speed_kmh,
            vehicles_per_hour=0.0,
        )
        self.current_phase_idx = 0
        self.phase_timer = 0.0
        self.sumocfg_file = str(self.build_dir / f"{self.project.id}.sumocfg")
        self.bounds = self._estimate_bounds()
        self.default_camera = self._compute_default_camera(self.bounds)
        self._reset_metrics()

    def _load_project(self) -> NetworkProject:
        raw = json.loads(self.network_json_path.read_text(encoding="utf-8"))
        return NetworkProject.model_validate(raw)

    def _estimate_bounds(self) -> Dict[str, float]:
        xs = [j.x for j in self.project.junctions] or [-100.0, 100.0]
        ys = [j.y for j in self.project.junctions] or [-100.0, 100.0]
        return {
            "min_x": round(min(xs) - 40.0, 1),
            "max_x": round(max(xs) + 40.0, 1),
            "min_y": round(min(ys) - 40.0, 1),
            "max_y": round(max(ys) + 40.0, 1),
        }

    @staticmethod
    def _compute_default_camera(bounds: Dict[str, float]) -> Dict[str, Any]:
        cx = round((bounds["min_x"] + bounds["max_x"]) / 2.0, 1)
        cy = round((bounds["min_y"] + bounds["max_y"]) / 2.0, 1)
        span = max(bounds["max_x"] - bounds["min_x"], bounds["max_y"] - bounds["min_y"], 100.0)
        zoom = round(max(0.8, min(6.0, 900.0 / span)), 2)
        return {"x": cx, "y": cy, "zoom": zoom}

    def ensure_compiled(self, force: bool = False) -> CompileResult:
        self.project = self._load_project()
        self.name = self.project.name
        self.description = self.project.description or f"User network '{self.project.name}'"
        self.tl_id = next((j.id for j in self.project.junctions if j.type == "traffic_light"), "")
        self.settings.default_speed_kmh = self.project.settings.default_speed_kmh

        result = compile_network(self.project, self.build_dir, force=force)
        if self._compile_result is None or self._compile_result.content_hash != result.content_hash or force:
            self._compile_result = result
            self.sumocfg_file = str(result.sumocfg_file)
            self._geometry = load_net_geometry(result.net_file)
            self.bounds = self._geometry.bounds(margin=30.0)
            self.default_camera = self._compute_default_camera(self.bounds)
            self._extract_signal_metadata(result.net_file, self._geometry)
            self._flow_map = {f.id: (f.from_junction, f.to_junction) for f in self.project.demand.flows}
            self._network_info = None
        return result

    def _extract_signal_metadata(self, net_file: Path, geo: NetGeometry) -> None:
        root = ET.parse(net_file).getroot()
        tl_edge_links: Dict[str, Dict[str, List[int]]] = defaultdict(lambda: defaultdict(list))
        lane_to_tl_group: Dict[str, Tuple[str, str]] = {}

        for conn in root.findall("connection"):
            tl = conn.get("tl")
            link_idx = conn.get("linkIndex")
            frm = conn.get("from", "")
            from_lane = conn.get("fromLane")
            if tl and link_idx is not None and not frm.startswith(":"):
                tl_edge_links[tl][frm].append(int(link_idx))
                if from_lane is not None:
                    lane_to_tl_group[f"{frm}_{from_lane}"] = (tl, f"{tl}:{frm}")

        road_names: Dict[str, str] = {}
        for r in self.project.roads:
            label = r.name or r.id
            road_names[edge_id_for(r.id, "forward")] = label
            if r.lanes_back > 0:
                road_names[edge_id_for(r.id, "backward")] = label

        approach_names: Dict[str, str] = {}
        for tl, edges in tl_edge_links.items():
            for edge_id in edges:
                approach_names[f"{tl}:{edge_id}"] = f"{tl} ← {road_names.get(edge_id, edge_id)}"

        heads: List[SignalHead] = []
        for ln in geo.lanes:
            info = lane_to_tl_group.get(ln.id)
            if not info or len(ln.shape) < 2:
                continue
            tl, grp = info
            p1, p2 = ln.shape[-2], ln.shape[-1]
            dx, dy = p2[0] - p1[0], p2[1] - p1[1]
            heading = math.atan2(dy, dx) if (dx or dy) else 0.0
            heads.append(
                SignalHead(
                    id=f"sig_{tl}_{ln.id}",
                    group=grp,
                    lane_id=ln.id,
                    label=approach_names.get(grp, grp),
                    x=p2[0],
                    y=p2[1],
                    heading=round(heading, 4),
                    width=ln.width,
                )
            )

        self._tl_edge_links = {tl: dict(edges) for tl, edges in tl_edge_links.items()}
        self._tl_approach_names = approach_names
        self._signal_heads = heads

    def reload_settings(self) -> None:
        """Validate & compile `network.json` (cached by hash) before SUMO starts/resets."""
        self.ensure_compiled(force=False)

    def extra_sumo_args(self) -> List[str]:
        if self.project.settings.driving_style in ("normal", "aggressive", "chaotic"):
            return ["--lateral-resolution", "0.8"]
        return []

    # ------------------------------------------------------------------ #
    # Metadata & Geometry
    # ------------------------------------------------------------------ #
    def get_metadata(self) -> ScenarioMetadata:
        origins = [
            SpawnOriginInfo(
                id=j.id,
                label=j.label or j.id,
                description=f"Boundary junction {j.label or j.id}",
            )
            for j in self.project.junctions
            if any(f.from_junction == j.id for f in self.project.demand.flows)
        ]
        return ScenarioMetadata(
            id=self.id,
            name=self.name,
            description=self.description,
            type=self.type,
            bounds=self.bounds,
            default_camera=self.default_camera,
            spawn_origins=origins,
            options=[],
        )

    def get_network_info(self) -> NetworkInfo:
        self.ensure_compiled(force=False)
        if self._network_info is not None:
            return self._network_info

        assert self._geometry is not None
        geo = self._geometry
        junctions_by_id = {j.id: j for j in self.project.junctions}

        centre_lines: List[CentreLine] = []
        for r in self.project.roads:
            if r.lanes >= 1 and r.lanes_back >= 1:
                centre_lines.append(
                    CentreLine(
                        id=f"centre_{r.id}",
                        edges=[edge_id_for(r.id, "forward"), edge_id_for(r.id, "backward")],
                        shape=road_polyline(r, junctions_by_id),
                    )
                )

        labels = [
            ArmLabel(
                id=j.id,
                name=j.label or j.id,
                x=j.x,
                y=j.y + 14.0,
                description=f"{j.type} junction",
            )
            for j in self.project.junctions
            if j.label
        ]

        callouts: List[MapCallout] = []
        for obs in self.project.obstacles:
            if obs.label:
                r = next((rd for rd in self.project.roads if rd.id == obs.road), None)
                if r:
                    pts = road_polyline(r, junctions_by_id)
                    mid_x = (pts[0][0] + pts[-1][0]) / 2.0
                    mid_y = (pts[0][1] + pts[-1][1]) / 2.0 + 10.0
                    callouts.append(MapCallout(text=obs.label, x=round(mid_x, 1), y=round(mid_y, 1)))
        for r in self.project.roads:
            if r.uturns:
                pts = road_polyline(r, junctions_by_id)
                mid_x = (pts[0][0] + pts[-1][0]) / 2.0
                mid_y = (pts[0][1] + pts[-1][1]) / 2.0 - 12.0
                callouts.append(MapCallout(text="U-TURN", x=round(mid_x, 1), y=round(mid_y, 1)))

        lanes_meta = [
            {
                "id": ln.id,
                "arm": ln.edge,
                "index": ln.index,
                "name": f"{ln.edge} lane {ln.index}",
                "width": ln.width,
                "speed_limit_kmh": ln.speed_limit_kmh,
            }
            for ln in geo.lanes
        ]

        landmarks = [
            LandmarkBox(
                id=lm.id,
                text=lm.text,
                x=lm.x,
                y=lm.y,
                width_m=lm.width_m,
                height_m=lm.height_m,
                color=lm.color,
            )
            for lm in self.project.landmarks
        ]

        lanes_by_id = {ln.id: ln for ln in geo.lanes}
        bus_stops: List[TransitStopMarker] = []
        if self._compile_result and self._compile_result.stop_meta:
            for sid, sm in self._compile_result.stop_meta.items():
                ln = lanes_by_id.get(sm.get("lane", ""))
                if not ln or len(ln.shape) < 2:
                    continue
                s_pos = float(sm.get("start_pos", 0.0))
                e_pos = float(sm.get("end_pos", s_pos + 14.0))
                mid = (s_pos + e_pos) / 2.0
                sx, sy, shdg = _sample_polyline_with_heading(ln.shape, mid)
                bus_stops.append(
                    TransitStopMarker(
                        id=sid,
                        name=str(sm.get("name") or sid),
                        lane_id=ln.id,
                        x=round(sx, 2),
                        y=round(sy, 2),
                        heading=round(shdg, 4),
                        length_m=round(max(4.0, e_pos - s_pos), 1),
                        bus_only=bool(sm.get("bus_only", False)),
                    )
                )

        crossings: List[PedestrianCrossingMarker] = []
        if self._compile_result and self._compile_result.crossing_meta:
            for cm in self._compile_result.crossing_meta:
                crossings.append(
                    PedestrianCrossingMarker(
                        id=str(cm.get("id", "")),
                        tl_id=str(cm.get("tl_id", "")),
                        name=str(cm.get("name", "")),
                        x=float(cm.get("x", 0.0)),
                        y=float(cm.get("y", 0.0)),
                        heading=float(cm.get("heading", 0.0)),
                        width_m=float(cm.get("width_m", 4.0)),
                        road_width_m=float(cm.get("road_width_m", 12.8)),
                    )
                )

        self._network_info = NetworkInfo(
            scenario=self.get_metadata(),
            road_length=round(geo.total_edge_length, 1),
            num_lanes=len(geo.lanes),
            num_lanes_per_dir=max((r.lanes for r in self.project.roads), default=2),
            lane_width=self.project.settings.lane_width_m,
            traffic_light_x=self.tl_x,
            traffic_light_y=self.tl_y,
            lanes=lanes_meta,
            geometry=NetworkGeometry(
                lanes=geo.lanes,
                connectors=geo.connectors,
                junctions=geo.junctions,
                centre_lines=centre_lines,
                labels=labels,
                callouts=callouts,
                landmarks=landmarks,
                bus_stops=bus_stops,
                crossings=crossings,
                title=self.project.title or None,
                signal_heads=self._signal_heads,
                bounds=self.bounds,
            ),
        )
        return self._network_info

    def get_spawn_route(self, req: SpawnRequest) -> str:
        if self.project.demand.flows:
            return f"r_{self.project.demand.flows[0].id}"
        return ""

    def enrich_vehicle_direction(self, lane_id: str, angle: float, x: float, y: float) -> str:
        if 45 <= angle <= 135:
            return "east"
        if 135 < angle <= 225:
            return "south"
        if 225 < angle <= 315:
            return "west"
        return "north"

    # ------------------------------------------------------------------ #
    # Traffic lights (SUMO runs compiled tlLogic natively; we report state)
    # ------------------------------------------------------------------ #
    def apply_traffic_light_state(self) -> None:
        return

    def update_traffic_light(self, dt: float) -> None:
        return

    def get_traffic_light_data(self) -> Optional[TrafficLightState]:
        if not self._tl_edge_links:
            return None

        groups: List[SignalGroupTiming] = []
        primary_tl = self.tl_id or next(iter(self._tl_edge_links))
        primary_raw = ""
        primary_state = "green"
        primary_remaining = 0.0

        for tl_id, edge_links in self._tl_edge_links.items():
            try:
                raw_state = traci.trafficlight.getRedYellowGreenState(tl_id)
                now = traci.simulation.getTime()
                next_sw = traci.trafficlight.getNextSwitch(tl_id)
                remaining = max(0.0, round(next_sw - now, 1))
            except Exception:
                continue

            if tl_id == primary_tl:
                primary_raw = raw_state
                primary_state = _state_from_chars(list(raw_state))
                primary_remaining = remaining

            for edge_id, indices in edge_links.items():
                chars = [raw_state[i] for i in indices if 0 <= i < len(raw_state)]
                st = _state_from_chars(chars)
                gid = f"{tl_id}:{edge_id}"
                groups.append(
                    SignalGroupTiming(
                        id=gid,
                        name=self._tl_approach_names.get(gid, gid),
                        green_duration=30.0,
                        amber_duration=3.0,
                        calculated_red_duration=30.0,
                        is_active_green=(st == "green"),
                        state=st,
                    )
                )

        if not groups:
            return None

        return TrafficLightState(
            id=primary_tl,
            x=self.tl_x,
            y=self.tl_y,
            state=primary_state,
            raw_state=primary_raw,
            mode="auto",
            phase_remaining=primary_remaining,
            next_state="yellow" if primary_state == "green" else "red",
            signal_groups=groups,
        )

    # ------------------------------------------------------------------ #
    # Metrics
    # ------------------------------------------------------------------ #
    def _reset_metrics(self) -> None:
        self.inflow: Dict[str, int] = defaultdict(int)
        self.outflow: Dict[str, int] = defaultdict(int)
        self.flow_arrived: Dict[str, int] = defaultdict(int)
        self.flow_persons: Dict[str, float] = defaultdict(float)
        self.flow_travel_sum: Dict[str, float] = defaultdict(float)
        self.delay_sum: Dict[str, float] = defaultdict(float)
        self.delay_n: Dict[str, int] = defaultdict(int)
        self.depart_time: Dict[str, float] = {}
        self.veh_type_map: Dict[str, str] = {}
        self.free_flow_s: Dict[str, float] = {}
        self.route_length_m: Dict[str, float] = {}
        self.uturn_count = 0
        self.teleports = 0
        self.stopped_ticks: Dict[str, int] = {}
        self.nudged_ids: Set[str] = set()
        self._rng = random.Random(42)
        self._stops_by_edge: Dict[str, List[Tuple[str, bool, bool]]] = defaultdict(list)
        if self._compile_result and self._compile_result.stop_meta:
            for sid, sm in self._compile_result.stop_meta.items():
                eid = sm.get("edge")
                if eid:
                    self._stops_by_edge[str(eid)].append(
                        (sid, bool(sm.get("bus_only", False)), bool(sm.get("allows_bus", True)))
                    )

    def reset_state(self) -> None:
        self._reset_metrics()
        if not self._compile_result:
            return
        for fid, edges in self._compile_result.flow_routes.items():
            total_s = 0.0
            total_len = 0.0
            for eid in edges:
                lane = f"{eid}_0"
                try:
                    length = traci.lane.getLength(lane)
                    vmax = max(0.1, traci.lane.getMaxSpeed(lane))
                    total_len += length
                    total_s += length / vmax
                except traci.TraCIException:
                    pass
            self.free_flow_s[fid] = total_s
            self.route_length_m[fid] = total_len

    def _flow_id_of(self, veh_id: str) -> Optional[str]:
        base = veh_id.split(".", 1)[0]
        if base in self._flow_map:
            return base
        if "__" in base:
            fid = base.rsplit("__", 1)[0]
            if fid in self._flow_map:
                return fid
        return None

    def _assign_transit_stops(self, vid: str) -> None:
        """Schedule native SUMO <busStop> dwells for departing buses and auto-rickshaws."""
        if not self._stops_by_edge or vid.startswith("obs_"):
            return
        try:
            vtype = traci.vehicle.getTypeID(vid)
            if vtype == "bus":
                prob = self.project.settings.bus_stop_prob_pct
                dur = self.project.settings.bus_stop_duration_s
            elif vtype == "auto_rickshaw":
                prob = self.project.settings.auto_stop_prob_pct
                dur = self.project.settings.auto_stop_duration_s
            else:
                return
            if prob <= 0.0:
                return
            route_edges = traci.vehicle.getRoute(vid)
            for eid in route_edges:
                for sid, is_bus_only, allows_bus in self._stops_by_edge.get(eid, ()):
                    if is_bus_only and vtype != "bus":
                        continue
                    if vtype == "bus" and not allows_bus:
                        continue
                    if self._rng.random() * 100.0 < prob:
                        try:
                            traci.vehicle.setBusStop(vid, sid, duration=dur)
                        except traci.TraCIException:
                            pass
        except traci.TraCIException:
            pass

    def _vtype_of_vehicle(self, vid: str) -> str:
        vt = self.veh_type_map.pop(vid, None)
        if vt:
            return vt
        base = vid.split(".", 1)[0]
        if "__" in base:
            return base.rsplit("__", 1)[1]
        return "car"

    def _occupancy_for(self, vtype: str) -> float:
        occ_map = self.project.settings.vehicle_occupancy
        if vtype in occ_map:
            return float(occ_map[vtype])
        return float(DEFAULT_VEHICLE_OCCUPANCY.get(vtype, 1.0))

    def on_step(self) -> None:
        now = traci.simulation.getTime()
        for vid in traci.simulation.getDepartedIDList():
            fid = self._flow_id_of(vid)
            if fid:
                orig, _ = self._flow_map[fid]
                self.inflow[orig] += 1
                self.depart_time[vid] = now
            try:
                self.veh_type_map[vid] = traci.vehicle.getTypeID(vid)
            except traci.TraCIException:
                pass
            self._assign_transit_stops(vid)

        for vid in traci.simulation.getArrivedIDList():
            fid = self._flow_id_of(vid)
            vtype = self._vtype_of_vehicle(vid)
            if not fid:
                continue
            orig, dest = self._flow_map[fid]
            if orig == dest:
                self.uturn_count += 1
            self.flow_arrived[fid] += 1
            self.flow_persons[fid] += self._occupancy_for(vtype)
            self.outflow[dest] += 1
            t0 = self.depart_time.pop(vid, None)
            if t0 is not None:
                travel = now - t0
                self.flow_travel_sum[fid] += travel
                self.delay_sum[orig] += max(0.0, travel - self.free_flow_s.get(fid, 0.0))
                self.delay_n[orig] += 1

        self.teleports += traci.simulation.getStartingTeleportNumber()
        self._resolve_deadlocks()

    def _is_waiting_at_red_light(self, vid: str) -> bool:
        try:
            next_tls = traci.vehicle.getNextTLS(vid)
            if next_tls:
                _, _, dist, state = next_tls[0]
                if dist < 15.0 and state.lower() in ("r", "y"):
                    return True
        except traci.TraCIException:
            pass
        return False

    def _try_shift_lane(self, vid: str) -> None:
        """Encourage a stuck vehicle to shift laterally / change lanes around a blockage."""
        try:
            road_id = traci.vehicle.getRoadID(vid)
            if not road_id or road_id.startswith(":"):
                return
            num_lanes = traci.edge.getLaneNumber(road_id)
            if num_lanes <= 1:
                return
            lane_idx = traci.vehicle.getLaneIndex(vid)
            delta = 1 if lane_idx + 1 < num_lanes else -1
            traci.vehicle.setLaneChangeMode(vid, 1365)
            traci.vehicle.changeLaneRelative(vid, delta, 3.0)
        except traci.TraCIException:
            pass

    def _resolve_deadlocks(self) -> None:
        """Proactively unstick vehicles that freeze at junctions, U-turns, or merges."""
        active_vids = set(traci.vehicle.getIDList())
        for vid in list(self.stopped_ticks.keys()):
            if vid not in active_vids:
                self.stopped_ticks.pop(vid, None)
                self.nudged_ids.discard(vid)

        for vid in active_vids:
            if vid.startswith("obs_"):
                continue
            try:
                spd = traci.vehicle.getSpeed(vid)
                if spd < 0.25:
                    if traci.vehicle.isStopped(vid) or self._is_waiting_at_red_light(vid):
                        self.stopped_ticks[vid] = 0
                        continue

                    ticks = self.stopped_ticks.get(vid, 0) + 1
                    self.stopped_ticks[vid] = ticks

                    if STUCK_TIER1_TICKS <= ticks < STUCK_TIER2_TICKS:
                        leader = traci.vehicle.getLeader(vid, 12.0)
                        traci.vehicle.setImpatience(vid, 1.0)
                        if leader is None or leader[1] > 3.5:
                            # Space ahead: override junction / U-turn right-of-way hesitation
                            traci.vehicle.setSpeedMode(vid, SPEED_MODE_IGNORE_ROW)
                            traci.vehicle.setSpeed(vid, 5.0)
                            self.nudged_ids.add(vid)
                        else:
                            # Blocked ahead (obstacle or stalled car): push into adjacent lane / sublane
                            self._try_shift_lane(vid)

                    elif STUCK_TIER2_TICKS <= ticks < STUCK_TIER3_TICKS:
                        leader = traci.vehicle.getLeader(vid, 10.0)
                        traci.vehicle.setImpatience(vid, 1.0)
                        self._try_shift_lane(vid)
                        if leader is None or leader[1] > 2.0:
                            traci.vehicle.setSpeedMode(vid, SPEED_MODE_NUDGE)
                            traci.vehicle.setSpeed(vid, 7.0)
                            self.nudged_ids.add(vid)

                    elif ticks >= STUCK_TIER3_TICKS:
                        self.stopped_ticks.pop(vid, None)
                        self.nudged_ids.discard(vid)
                        traci.vehicle.remove(vid, reason=traci.constants.REMOVE_TELEPORT)
                        self.teleports += 1
                else:
                    if vid in self.stopped_ticks:
                        del self.stopped_ticks[vid]
                    if vid in self.nudged_ids:
                        traci.vehicle.setSpeed(vid, -1)
                        traci.vehicle.setSpeedMode(vid, SPEED_MODE_DEFAULT)
                        self.nudged_ids.discard(vid)
            except traci.TraCIException:
                self.stopped_ticks.pop(vid, None)
                self.nudged_ids.discard(vid)

    def _queue_length(self, edge_id: str) -> int:
        halting = 0
        try:
            for i in range(traci.edge.getLaneNumber(edge_id)):
                lane = f"{edge_id}_{i}"
                zone_start = max(0.0, traci.lane.getLength(lane) - QUEUE_ZONE_M)
                for vid in traci.lane.getLastStepVehicleIDs(lane):
                    if vid.startswith("obs_"):
                        continue
                    if traci.vehicle.getSpeed(vid) < 0.1 and traci.vehicle.getLanePosition(vid) >= zone_start:
                        halting += 1
        except traci.TraCIException:
            pass
        return halting

    def get_junction_metrics(self) -> Optional[JunctionMetrics]:
        if not self.project.demand.flows:
            return None
        sim_time = traci.simulation.getTime()

        arm_ids: List[str] = []
        for f in self.project.demand.flows:
            for jid in (f.from_junction, f.to_junction):
                if jid not in arm_ids:
                    arm_ids.append(jid)
        j_labels = {j.id: (j.label or j.id) for j in self.project.junctions}

        arms = [
            ArmFlowMetrics(
                id=aid,
                name=j_labels.get(aid, aid),
                inflow=self.inflow[aid],
                outflow=self.outflow[aid],
                avg_delay_s=round(self.delay_sum[aid] / self.delay_n[aid], 1) if self.delay_n[aid] else None,
            )
            for aid in arm_ids
        ]

        od = []
        total_persons = 0
        for f in self.project.demand.flows:
            arrived = self.flow_arrived[f.id]
            persons_raw = self.flow_persons[f.id]
            persons_int = round(persons_raw)
            total_persons += persons_int
            avg_t = round(self.flow_travel_sum[f.id] / arrived, 1) if arrived else None
            rlen = self.route_length_m.get(f.id, 0.0)
            avg_spd = round((rlen / avg_t) * 3.6, 1) if (avg_t and avg_t > 0 and rlen > 0) else None
            if f.vehicle_counts is not None:
                cfg_vph = round(sum(v for v in f.vehicle_counts.values() if v > 0), 1)
            elif self.project.demand.vehicle_counts is not None:
                cfg_vph = round(sum(v for v in self.project.demand.vehicle_counts.values() if v > 0), 1)
            else:
                cfg_vph = f.vehs_per_hour
            od.append(
                ODMetrics(
                    key=f.id,
                    configured_vph=cfg_vph,
                    arrived=arrived,
                    throughput_vph=round(arrived * 3600.0 / sim_time, 0) if sim_time > 0 else 0.0,
                    persons_moved=persons_int,
                    persons_per_hour=round(persons_raw * 3600.0 / sim_time, 0) if sim_time > 0 else 0.0,
                    avg_travel_time_s=avg_t,
                    avg_speed_kmh=avg_spd,
                )
            )

        entry_queues = []
        for tl_id, edges in self._tl_edge_links.items():
            for edge_id in edges:
                gid = f"{tl_id}:{edge_id}"
                entry_queues.append(
                    EntryQueue(
                        id=edge_id,
                        label=self._tl_approach_names.get(gid, gid),
                        halting=self._queue_length(edge_id),
                    )
                )

        return JunctionMetrics(
            arms=arms,
            od=od,
            entry_queues=entry_queues,
            roundabout_occupancy=0,
            uturn_count=self.uturn_count,
            teleports=self.teleports,
            total_persons_moved=total_persons,
        )
