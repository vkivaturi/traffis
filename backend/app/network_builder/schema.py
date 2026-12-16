"""Pydantic v2 schema and semantic validator for user-authored `network.json` files."""

from __future__ import annotations

import math
import re
from typing import Dict, List, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field

ID_PATTERN = re.compile(r"^[A-Za-z][A-Za-z0-9_]*$")

# Built-in vehicle type parameters (matching Traffis's standard vehicle catalog)
BUILTIN_VTYPES: Dict[str, Dict[str, str]] = {
    "car": {
        "vClass": "passenger",
        "guiShape": "passenger",
        "color": "#38bdf8",
        "length": "4.6",
        "width": "1.8",
        "maxSpeed": "33.33",
        "accel": "2.6",
        "decel": "4.5",
        "minGap": "2.0",
    },
    "sports": {
        "vClass": "passenger",
        "guiShape": "passenger/sedan",
        "color": "#f43f5e",
        "length": "4.6",
        "width": "1.9",
        "maxSpeed": "45.0",
        "accel": "4.2",
        "decel": "6.0",
        "minGap": "1.8",
    },
    "van": {
        "vClass": "delivery",
        "guiShape": "delivery",
        "color": "#a78bfa",
        "length": "5.2",
        "width": "2.0",
        "maxSpeed": "28.0",
        "accel": "2.2",
        "decel": "4.2",
        "minGap": "2.5",
    },
    "truck": {
        "vClass": "truck",
        "guiShape": "truck",
        "color": "#94a3b8",
        "length": "9.5",
        "width": "2.4",
        "maxSpeed": "22.22",
        "accel": "1.3",
        "decel": "3.5",
        "minGap": "3.2",
    },
    "motorcycle": {
        "vClass": "motorcycle",
        "guiShape": "motorcycle",
        "color": "#f59e0b",
        "length": "2.1",
        "width": "0.8",
        "maxSpeed": "25.0",
        "accel": "3.5",
        "decel": "6.0",
        "minGap": "1.2",
    },
    "auto_rickshaw": {
        "vClass": "passenger",
        "guiShape": "passenger/hatchback",
        "color": "#facc15",
        "length": "2.6",
        "width": "1.4",
        "maxSpeed": "15.0",
        "accel": "1.8",
        "decel": "4.0",
        "minGap": "1.5",
    },
    "bus": {
        "vClass": "bus",
        "guiShape": "bus",
        "color": "#10b981",
        "length": "12.0",
        "width": "2.5",
        "maxSpeed": "22.22",
        "accel": "1.2",
        "decel": "3.5",
        "minGap": "2.5",
    },
}

DEFAULT_VEHICLE_OCCUPANCY: Dict[str, float] = {
    "car": 3.0,
    "bus": 50.0,
    "auto_rickshaw": 3.0,
    "motorcycle": 1.2,
    "van": 6.0,
    "truck": 1.5,
    "sports": 2.0,
}


DrivingStyle = Literal["very_disciplined", "disciplined", "normal", "aggressive", "chaotic"]

DRIVING_STYLE_PROFILES: Dict[str, Dict[str, str]] = {
    "very_disciplined": {
        "laneChangeModel": "LC2013",
        "sigma": "0.1",
        "tau": "1.4",
        "minGap": "2.5",
        "impatience": "0.1",
        "speedFactor": "0.95",
        "speedDev": "0.03",
        "lcStrategic": "2.5",
        "lcCooperative": "1.0",
        "lcAssertive": "1.6",
        "lcTimeToImpatience": "3.0",
        "lcKeepRight": "1.0",
        "jmIgnoreFoeProb": "0.0",
        "jmTimegapMinor": "4.5",
    },
    "disciplined": {
        "laneChangeModel": "LC2013",
        "sigma": "0.3",
        "tau": "1.1",
        "minGap": "2.0",
        "impatience": "0.2",
        "speedFactor": "1.0",
        "speedDev": "0.06",
        "lcStrategic": "2.5",
        "lcCooperative": "0.95",
        "lcAssertive": "2.2",
        "lcTimeToImpatience": "2.0",
        "jmIgnoreFoeProb": "0.0",
        "jmTimegapMinor": "3.5",
    },
    "normal": {
        "laneChangeModel": "SL2015",
        "latAlignment": "center",
        "minGapLat": "0.4",
        "maxSpeedLat": "1.4",
        "sigma": "0.5",
        "tau": "0.9",
        "minGap": "1.6",
        "impatience": "0.4",
        "speedFactor": "1.0",
        "speedDev": "0.10",
        "lcStrategic": "2.5",
        "lcCooperative": "0.85",
        "lcAssertive": "2.8",
        "lcTimeToImpatience": "1.5",
        "lcPushy": "0.5",
        "lcSublane": "1.0",
        "jmIgnoreFoeProb": "0.05",
        "jmTimegapMinor": "2.5",
    },
    "aggressive": {
        "laneChangeModel": "SL2015",
        "latAlignment": "arbitrary",
        "minGapLat": "0.25",
        "maxSpeedLat": "1.8",
        "sigma": "0.7",
        "tau": "0.65",
        "minGap": "0.9",
        "impatience": "0.8",
        "speedFactor": "1.12",
        "speedDev": "0.18",
        "lcStrategic": "3.0",
        "lcCooperative": "0.5",
        "lcSpeedGain": "2.5",
        "lcKeepRight": "0.0",
        "lcAssertive": "3.8",
        "lcTimeToImpatience": "0.8",
        "lcPushy": "0.85",
        "lcSublane": "2.0",
        "lcOvertakeRight": "1.0",
        "jmIgnoreFoeProb": "0.25",
        "jmTimegapMinor": "1.6",
    },
    "chaotic": {
        "laneChangeModel": "SL2015",
        "latAlignment": "arbitrary",
        "minGapLat": "0.2",
        "maxSpeedLat": "2.2",
        "sigma": "0.9",
        "tau": "0.4",
        "minGap": "0.4",
        "impatience": "1.0",
        "speedFactor": "1.25",
        "speedDev": "0.25",
        "lcStrategic": "3.0",
        "lcCooperative": "0.2",
        "lcSpeedGain": "5.0",
        "lcKeepRight": "0.0",
        "lcAssertive": "5.0",
        "lcTimeToImpatience": "0.3",
        "lcPushy": "1.0",
        "lcSublane": "3.0",
        "lcOvertakeRight": "1.0",
        "jmIgnoreFoeProb": "0.55",
        "jmTimegapMinor": "0.8",
    },
}


class NetworkSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")

    drive_side: Literal["left", "right"] = "left"
    default_speed_kmh: float = Field(default=50.0, ge=5.0, le=150.0)
    lane_width_m: float = Field(default=3.2, ge=2.0, le=5.0)
    driving_style: DrivingStyle = "normal"
    bus_stop_prob_pct: float = Field(default=100.0, ge=0.0, le=100.0)
    auto_stop_prob_pct: float = Field(default=10.0, ge=0.0, le=100.0)
    bus_stop_duration_s: float = Field(default=15.0, ge=1.0, le=120.0)
    auto_stop_duration_s: float = Field(default=8.0, ge=1.0, le=120.0)
    vehicle_occupancy: Dict[str, float] = Field(default_factory=lambda: dict(DEFAULT_VEHICLE_OCCUPANCY))


class JunctionDef(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    x: float
    y: float
    type: Literal["priority", "right_before_left", "allway_stop", "traffic_light", "zipper"] = "priority"
    label: Optional[str] = None


class UTurnDef(BaseModel):
    model_config = ConfigDict(extra="ignore")

    id: str
    direction: Literal["forward", "backward", "both"] = "forward"
    lanes: int = Field(default=1, ge=1, le=8)
    position_m: Optional[float] = Field(default=None, ge=0.0)


class PedestrianCrossingDef(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    position_m: float = Field(default=50.0, ge=5.0)
    width_m: float = Field(default=4.0, ge=2.0, le=12.0)
    vehicle_green_s: float = Field(default=45.0, ge=5.0, le=300.0)
    ped_green_s: float = Field(default=15.0, ge=3.0, le=120.0)
    amber_s: float = Field(default=3.0, ge=0.0, le=10.0)
    offset_s: float = Field(default=0.0, ge=0.0, le=600.0)
    name: Optional[str] = None


class LandmarkDef(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    text: str = "Landmark"
    x: float
    y: float
    width_m: float = Field(default=60.0, ge=5.0, le=500.0)
    height_m: float = Field(default=30.0, ge=5.0, le=500.0)
    color: str = "#334155"


class RoadDef(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    id: str
    from_junction: str = Field(alias="from")
    to_junction: str = Field(alias="to")
    lanes: int = Field(default=2, ge=1, le=8)
    lanes_back: int = Field(default=2, ge=0, le=8)
    speed_kmh: Optional[float] = Field(default=None, ge=5.0, le=150.0)
    median_width_m: float = Field(default=0.0, ge=0.0, le=20.0)
    points: List[List[float]] = Field(default_factory=list)
    uturns: List[UTurnDef] = Field(default_factory=list)
    crossings: List[PedestrianCrossingDef] = Field(default_factory=list)
    bus_only_lanes_forward: List[int] = Field(default_factory=list)
    bus_only_lanes_backward: List[int] = Field(default_factory=list)
    name: Optional[str] = None


class TransitStopDef(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    road: str
    direction: Literal["forward", "backward"] = "forward"
    lane: int = Field(default=0, ge=0, le=7)
    position_m: float = Field(default=50.0, ge=0.0)
    length_m: float = Field(default=14.0, ge=4.0, le=60.0)
    name: Optional[str] = None


SignalControllerType = Literal["auto", "static", "actuated", "delay_based"]


class SignalPhaseDef(BaseModel):
    model_config = ConfigDict(extra="forbid")

    approaches: List[str] = Field(default_factory=list)
    green_s: float = Field(default=30.0, ge=1.0, le=300.0)
    min_s: Optional[float] = Field(default=None, ge=1.0, le=300.0)
    max_s: Optional[float] = Field(default=None, ge=1.0, le=300.0)
    name: Optional[str] = None


class SignalPlanDef(BaseModel):
    model_config = ConfigDict(extra="forbid")

    junction: str
    controller: SignalControllerType = "static"
    amber_s: float = Field(default=3.0, ge=0.0, le=15.0)
    all_red_s: float = Field(default=2.0, ge=0.0, le=15.0)
    offset_s: float = Field(default=0.0, ge=0.0, le=600.0)
    max_gap_s: float = Field(default=3.0, ge=0.5, le=30.0)
    free_turn_approaches: List[str] = Field(default_factory=list)
    phases: List[SignalPhaseDef] = Field(default_factory=list)


class FlowDef(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    id: str
    from_junction: str = Field(alias="from")
    to_junction: str = Field(alias="to")
    vehs_per_hour: float = Field(default=300.0, ge=0.0, le=50000.0)
    vehicle_counts: Optional[Dict[str, float]] = None


class DemandDef(BaseModel):
    model_config = ConfigDict(extra="forbid")

    vehicle_mix: Dict[str, float] = Field(default_factory=lambda: {"car": 0.7, "van": 0.15, "motorcycle": 0.15})
    vehicle_counts: Optional[Dict[str, float]] = None
    flows: List[FlowDef] = Field(default_factory=list)


class ObstacleDef(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    kind: Literal["blockage", "lane_closure"]
    road: str
    direction: Literal["forward", "backward"] = "forward"
    lane: int = Field(default=0, ge=0, le=7)
    position_m: Optional[float] = Field(default=None, ge=0.0)
    length_m: Optional[float] = Field(default=8.0, gt=0.0, le=200.0)
    label: Optional[str] = None


class NetworkProject(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    schema_version: Literal[1] = 1
    id: str
    name: str
    title: str = ""
    description: str = ""
    settings: NetworkSettings = Field(default_factory=NetworkSettings)
    junctions: List[JunctionDef] = Field(default_factory=list)
    roads: List[RoadDef] = Field(default_factory=list)
    signals: List[SignalPlanDef] = Field(default_factory=list)
    demand: DemandDef = Field(default_factory=DemandDef)
    obstacles: List[ObstacleDef] = Field(default_factory=list)
    stops: List[TransitStopDef] = Field(default_factory=list)
    landmarks: List[LandmarkDef] = Field(default_factory=list)


class ValidationIssue(BaseModel):
    severity: Literal["error", "warning"] = "error"
    code: str
    message: str
    element_type: Optional[str] = None
    element_id: Optional[str] = None


def edge_id_for(road_id: str, direction: Literal["forward", "backward"]) -> str:
    return f"{road_id}_f" if direction == "forward" else f"{road_id}_b"


def _fillet_corner(
    p_prev: List[float],
    p_curr: List[float],
    p_next: List[float],
    radius: float,
    segments: int = 8,
) -> List[List[float]]:
    """Expand a single bend point into a circular arc of `radius` metres."""
    if radius <= 0.0:
        return [[p_curr[0], p_curr[1]]]

    v1x, v1y = p_prev[0] - p_curr[0], p_prev[1] - p_curr[1]
    v2x, v2y = p_next[0] - p_curr[0], p_next[1] - p_curr[1]
    len1 = math.hypot(v1x, v1y)
    len2 = math.hypot(v2x, v2y)
    if len1 < 1e-3 or len2 < 1e-3:
        return [[p_curr[0], p_curr[1]]]

    u1x, u1y = v1x / len1, v1y / len1
    u2x, u2y = v2x / len2, v2y / len2
    dot = max(-1.0, min(1.0, u1x * u2x + u1y * u2y))
    theta = math.acos(dot)
    if theta < 0.05 or abs(math.pi - theta) < 0.05:
        return [[p_curr[0], p_curr[1]]]

    half_theta = theta / 2.0
    tan_half = math.tan(half_theta)
    if tan_half < 1e-6:
        return [[p_curr[0], p_curr[1]]]

    max_t = 0.45 * min(len1, len2)
    t = min(radius / tan_half, max_t)
    if t < 0.25:
        return [[p_curr[0], p_curr[1]]]

    r_eff = t * tan_half
    t1x, t1y = p_curr[0] + u1x * t, p_curr[1] + u1y * t
    t2x, t2y = p_curr[0] + u2x * t, p_curr[1] + u2y * t

    bx, by = u1x + u2x, u1y + u2y
    blen = math.hypot(bx, by)
    if blen < 1e-6:
        return [[p_curr[0], p_curr[1]]]
    bx, by = bx / blen, by / blen
    center_dist = r_eff / math.sin(half_theta)
    cx, cy = p_curr[0] + bx * center_dist, p_curr[1] + by * center_dist

    a1 = math.atan2(t1y - cy, t1x - cx)
    a2 = math.atan2(t2y - cy, t2x - cx)
    da = a2 - a1
    while da > math.pi:
        da -= 2.0 * math.pi
    while da < -math.pi:
        da += 2.0 * math.pi

    arc: List[List[float]] = []
    for i in range(segments + 1):
        ang = a1 + da * (i / segments)
        arc.append([round(cx + r_eff * math.cos(ang), 2), round(cy + r_eff * math.sin(ang), 2)])
    return arc


def road_polyline(road: RoadDef, junctions_by_id: Dict[str, JunctionDef]) -> List[List[float]]:
    """Return expanded `[x, y]` polyline for a road, applying fillet radii on bend points."""
    j_from = junctions_by_id[road.from_junction]
    j_to = junctions_by_id[road.to_junction]
    raw_pts: List[List[float]] = [[float(j_from.x), float(j_from.y), 0.0]]
    for pt in road.points:
        if len(pt) >= 2:
            rad = float(pt[2]) if len(pt) >= 3 else 0.0
            raw_pts.append([float(pt[0]), float(pt[1]), max(0.0, rad)])
    raw_pts.append([float(j_to.x), float(j_to.y), 0.0])

    if len(raw_pts) <= 2:
        return [[raw_pts[0][0], raw_pts[0][1]], [raw_pts[-1][0], raw_pts[-1][1]]]

    out: List[List[float]] = [[raw_pts[0][0], raw_pts[0][1]]]
    for i in range(1, len(raw_pts) - 1):
        arc = _fillet_corner(raw_pts[i - 1], raw_pts[i], raw_pts[i + 1], raw_pts[i][2])
        for pt in arc:
            if math.hypot(pt[0] - out[-1][0], pt[1] - out[-1][1]) > 0.05:
                out.append(pt)
    end_pt = [raw_pts[-1][0], raw_pts[-1][1]]
    if math.hypot(end_pt[0] - out[-1][0], end_pt[1] - out[-1][1]) > 0.05:
        out.append(end_pt)
    return out


def offset_polyline(pts: List[List[float]], d: float) -> List[List[float]]:
    """Offset a polyline sideways by `d` metres (`d > 0` moves to the left of travel direction)."""
    if len(pts) < 2 or abs(d) < 1e-6:
        return [[p[0], p[1]] for p in pts]
    normals: List[List[float]] = []
    for i in range(len(pts) - 1):
        dx = pts[i + 1][0] - pts[i][0]
        dy = pts[i + 1][1] - pts[i][1]
        length = math.hypot(dx, dy) or 1.0
        normals.append([-dy / length, dx / length])
    out: List[List[float]] = []
    for i, p in enumerate(pts):
        a = normals[max(0, i - 1)]
        b = normals[min(len(normals) - 1, i)]
        nx = a[0] + b[0]
        ny = a[1] + b[1]
        nl = math.hypot(nx, ny) or 1.0
        nx /= nl
        ny /= nl
        cos_val = max(0.5, nx * b[0] + ny * b[1])
        out.append([round(p[0] + (nx * d) / cos_val, 2), round(p[1] + (ny * d) / cos_val, 2)])
    return out


def split_polyline_at_distances(
    pts: List[List[float]], distances: List[float]
) -> tuple[List[List[List[float]]], List[List[float]]]:
    """Split `pts` at sorted cumulative distances (in metres).

    Returns `(sub_polylines, split_points)`.
    """
    if not distances:
        return [pts], []
    sub_polys: List[List[List[float]]] = []
    split_pts: List[List[float]] = []
    curr_poly: List[List[float]] = [[pts[0][0], pts[0][1]]]
    cum = 0.0
    d_idx = 0
    for i in range(len(pts) - 1):
        p0, p1 = pts[i], pts[i + 1]
        seg_len = math.hypot(p1[0] - p0[0], p1[1] - p0[1])
        seg_start = cum
        seg_end = cum + seg_len
        while d_idx < len(distances) and distances[d_idx] <= seg_end + 1e-6:
            target = distances[d_idx]
            t = 0.0 if seg_len < 1e-6 else max(0.0, min(1.0, (target - seg_start) / seg_len))
            sp = [round(p0[0] + (p1[0] - p0[0]) * t, 2), round(p0[1] + (p1[1] - p0[1]) * t, 2)]
            if math.hypot(sp[0] - curr_poly[-1][0], sp[1] - curr_poly[-1][1]) > 0.05:
                curr_poly.append(sp)
            sub_polys.append(curr_poly)
            split_pts.append(sp)
            curr_poly = [sp]
            d_idx += 1
        if math.hypot(p1[0] - curr_poly[-1][0], p1[1] - curr_poly[-1][1]) > 0.05:
            curr_poly.append([p1[0], p1[1]])
        cum = seg_end
    sub_polys.append(curr_poly)
    return sub_polys, split_pts


def road_length_m(road: RoadDef, junctions_by_id: Dict[str, JunctionDef]) -> float:
    pts = road_polyline(road, junctions_by_id)
    total = 0.0
    for i in range(len(pts) - 1):
        total += math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1])
    return total


def incoming_edge_for_road_at_junction(road: RoadDef, junction_id: str) -> Optional[str]:
    """Return the SUMO edge ID of `road` that enters `junction_id`, or None if it does not enter."""
    if road.to_junction == junction_id and road.lanes >= 1:
        return edge_id_for(road.id, "forward")
    if road.from_junction == junction_id and road.lanes_back >= 1:
        return edge_id_for(road.id, "backward")
    return None


def outgoing_edge_for_road_at_junction(road: RoadDef, junction_id: str) -> Optional[str]:
    """Return the SUMO edge ID of `road` that leaves `junction_id`, or None if it does not leave."""
    if road.from_junction == junction_id and road.lanes >= 1:
        return edge_id_for(road.id, "forward")
    if road.to_junction == junction_id and road.lanes_back >= 1:
        return edge_id_for(road.id, "backward")
    return None


def validate_network(project: NetworkProject) -> List[ValidationIssue]:
    """Run semantic validation rules on a parsed `NetworkProject`."""
    issues: List[ValidationIssue] = []

    def add_err(code: str, msg: str, el_type: Optional[str] = None, el_id: Optional[str] = None) -> None:
        issues.append(ValidationIssue(severity="error", code=code, message=msg, element_type=el_type, element_id=el_id))

    if not ID_PATTERN.match(project.id):
        add_err("invalid_id", f"Network id '{project.id}' must match [A-Za-z][A-Za-z0-9_]*.", "network", project.id)

    if len(project.junctions) < 2:
        add_err("too_few_junctions", "Network must define at least 2 junctions.", "network", project.id)
    if len(project.roads) < 1:
        add_err("too_few_roads", "Network must define at least 1 road.", "network", project.id)

    # 1. Junctions
    junctions_by_id: Dict[str, JunctionDef] = {}
    for j in project.junctions:
        if not ID_PATTERN.match(j.id):
            add_err("invalid_id", f"Junction id '{j.id}' must match [A-Za-z][A-Za-z0-9_]*.", "junction", j.id)
        if j.id in junctions_by_id:
            add_err("duplicate_id", f"Duplicate junction id '{j.id}'.", "junction", j.id)
        else:
            junctions_by_id[j.id] = j

    # 2. Roads
    roads_by_id: Dict[str, RoadDef] = {}
    connected_roads: Dict[str, List[RoadDef]] = {jid: [] for jid in junctions_by_id}
    for r in project.roads:
        if not ID_PATTERN.match(r.id):
            add_err("invalid_id", f"Road id '{r.id}' must match [A-Za-z][A-Za-z0-9_]*.", "road", r.id)
        if r.id in roads_by_id:
            add_err("duplicate_id", f"Duplicate road id '{r.id}'.", "road", r.id)
        else:
            roads_by_id[r.id] = r

        if r.from_junction == r.to_junction:
            add_err("self_loop_road", f"Road '{r.id}' cannot start and end at the same junction '{r.from_junction}'.", "road", r.id)
        if r.from_junction not in junctions_by_id:
            add_err("unknown_junction", f"Road '{r.id}' references unknown 'from' junction '{r.from_junction}'.", "road", r.id)
        if r.to_junction not in junctions_by_id:
            add_err("unknown_junction", f"Road '{r.id}' references unknown 'to' junction '{r.to_junction}'.", "road", r.id)

        for idx, pt in enumerate(r.points):
            if len(pt) not in (2, 3):
                add_err("invalid_point", f"Road '{r.id}' shape point {idx} must be [x, y] or [x, y, radius_m].", "road", r.id)
            elif len(pt) == 3 and (pt[2] < 0 or pt[2] > 500):
                add_err(
                    "invalid_bend_radius",
                    f"Road '{r.id}' shape point {idx} radius must be between 0 and 500m.",
                    "road",
                    r.id,
                )

        if r.from_junction in junctions_by_id and r.to_junction in junctions_by_id and r.from_junction != r.to_junction:
            connected_roads[r.from_junction].append(r)
            connected_roads[r.to_junction].append(r)
            length = road_length_m(r, junctions_by_id)
            if length < 5.0:
                add_err("road_too_short", f"Road '{r.id}' is too short ({length:.1f}m; minimum 5m).", "road", r.id)

            # Validate U-turns on this road
            seen_ut = set()
            for ut in r.uturns:
                if not ID_PATTERN.match(ut.id):
                    add_err("invalid_id", f"U-turn id '{ut.id}' on road '{r.id}' must match [A-Za-z][A-Za-z0-9_]*.", "road", r.id)
                if ut.id in seen_ut:
                    add_err("duplicate_id", f"Duplicate U-turn id '{ut.id}' on road '{r.id}'.", "road", r.id)
                seen_ut.add(ut.id)
                if r.lanes_back < 1:
                    add_err("uturn_requires_bidirectional", f"U-turn '{ut.id}' on road '{r.id}' requires a bi-directional road (lanes_back >= 1).", "road", r.id)
                else:
                    max_ut_lanes = min(r.lanes, r.lanes_back)
                    if ut.lanes > max_ut_lanes:
                        add_err(
                            "uturn_too_many_lanes",
                            f"U-turn '{ut.id}' on road '{r.id}' requests {ut.lanes} lane(s), but max is {max_ut_lanes}.",
                            "road",
                            r.id,
                        )
                if ut.position_m is not None and (ut.position_m < 5.0 or ut.position_m > length - 5.0):
                    add_err(
                        "uturn_out_of_bounds",
                        f"U-turn '{ut.id}' position ({ut.position_m}m) must be at least 5m from both ends of road '{r.id}' ({length:.1f}m).",
                        "road",
                        r.id,
                    )

            # Validate mid-block pedestrian crossings on this road
            seen_cx = set()
            for cx in r.crossings:
                if not ID_PATTERN.match(cx.id):
                    add_err("invalid_id", f"Crossing id '{cx.id}' on road '{r.id}' must match [A-Za-z][A-Za-z0-9_]*.", "road", r.id)
                if cx.id in seen_cx:
                    add_err("duplicate_id", f"Duplicate crossing id '{cx.id}' on road '{r.id}'.", "road", r.id)
                seen_cx.add(cx.id)
                if cx.position_m < 5.0 or cx.position_m > length - 5.0:
                    add_err(
                        "crossing_out_of_bounds",
                        f"Crossing '{cx.id}' position ({cx.position_m}m) must be at least 5m from both ends of road '{r.id}' ({length:.1f}m).",
                        "road",
                        r.id,
                    )

    # 3. Traffic light junctions need >= 2 connected roads
    for j in project.junctions:
        if j.type == "traffic_light" and len(connected_roads.get(j.id, [])) < 2:
            add_err(
                "tl_needs_two_roads",
                f"Traffic-light junction '{j.id}' must have at least 2 connected roads.",
                "junction",
                j.id,
            )

    # 4. Signals
    seen_signal_junctions = set()
    for sig in project.signals:
        if sig.junction in seen_signal_junctions:
            add_err("duplicate_signal_plan", f"Multiple signal plans target junction '{sig.junction}'.", "signal", sig.junction)
        seen_signal_junctions.add(sig.junction)

        j = junctions_by_id.get(sig.junction)
        if j is None:
            add_err("unknown_junction", f"Signal plan references unknown junction '{sig.junction}'.", "signal", sig.junction)
            continue
        if j.type != "traffic_light":
            add_err(
                "signal_on_non_tl",
                f"Signal plan targets junction '{sig.junction}' which has type '{j.type}' (expected 'traffic_light').",
                "signal",
                sig.junction,
            )
        if sig.controller != "auto" and not sig.phases:
            add_err("empty_signal_plan", f"Signal plan for junction '{sig.junction}' must have at least 1 phase.", "signal", sig.junction)
        for rid in sig.free_turn_approaches:
            road = roads_by_id.get(rid)
            if road is None:
                add_err(
                    "unknown_road",
                    f"Signal plan '{sig.junction}' free-turn references unknown road '{rid}'.",
                    "signal",
                    sig.junction,
                )
            elif incoming_edge_for_road_at_junction(road, sig.junction) is None:
                add_err(
                    "approach_not_entering",
                    f"Free-turn road '{rid}' does not enter junction '{sig.junction}'.",
                    "signal",
                    sig.junction,
                )
        for p_idx, phase in enumerate(sig.phases):
            if phase.min_s is not None and phase.max_s is not None and phase.min_s > phase.max_s:
                add_err(
                    "invalid_phase_bounds",
                    f"Signal plan '{sig.junction}' phase {p_idx + 1} min_s ({phase.min_s}s) cannot exceed max_s ({phase.max_s}s).",
                    "signal",
                    sig.junction,
                )
            if not phase.approaches:
                add_err(
                    "empty_phase_approaches",
                    f"Signal plan '{sig.junction}' phase {p_idx + 1} must list at least 1 approach road.",
                    "signal",
                    sig.junction,
                )
            for rid in phase.approaches:
                road = roads_by_id.get(rid)
                if road is None:
                    add_err(
                        "unknown_road",
                        f"Signal plan '{sig.junction}' phase {p_idx + 1} references unknown road '{rid}'.",
                        "signal",
                        sig.junction,
                    )
                elif incoming_edge_for_road_at_junction(road, sig.junction) is None:
                    add_err(
                        "approach_not_entering",
                        f"Road '{rid}' does not have an incoming lane entering junction '{sig.junction}'.",
                        "signal",
                        sig.junction,
                    )

    # 5. Demand: absolute vehicle counts (preferred) or legacy vehicle_mix, plus flows
    for vt, occ in project.settings.vehicle_occupancy.items():
        if occ < 0:
            add_err("negative_occupancy", f"Vehicle occupancy for '{vt}' cannot be negative.", "settings", vt)
    if project.demand.vehicle_counts is not None:
        for vt, cnt in project.demand.vehicle_counts.items():
            if vt not in BUILTIN_VTYPES:
                add_err(
                    "unknown_vtype",
                    f"Unknown vehicle type '{vt}' in vehicle_counts; allowed: {sorted(BUILTIN_VTYPES)}.",
                    "demand",
                    vt,
                )
            if cnt < 0:
                add_err("negative_count", f"Vehicle count for '{vt}' cannot be negative.", "demand", vt)
    else:
        mix = project.demand.vehicle_mix
        if not mix:
            add_err("empty_vehicle_mix", "Demand vehicle_mix must specify at least one vehicle type.", "demand", None)
        else:
            for vt, share in mix.items():
                if vt not in BUILTIN_VTYPES:
                    add_err(
                        "unknown_vtype",
                        f"Unknown vehicle type '{vt}' in vehicle_mix; allowed: {sorted(BUILTIN_VTYPES)}.",
                        "demand",
                        vt,
                    )
                if share < 0:
                    add_err("negative_share", f"Vehicle mix share for '{vt}' cannot be negative.", "demand", vt)
            total_share = sum(mix.values())
            if abs(total_share - 1.0) > 0.01:
                add_err(
                    "invalid_mix_sum",
                    f"Vehicle mix shares sum to {total_share:.3f} (expected 1.0 ± 0.01).",
                    "demand",
                    None,
                )

    seen_flows = set()
    for flow in project.demand.flows:
        if flow.vehicle_counts is not None:
            for vt, cnt in flow.vehicle_counts.items():
                if vt not in BUILTIN_VTYPES:
                    add_err(
                        "unknown_vtype",
                        f"Unknown vehicle type '{vt}' in flow '{flow.id}' vehicle_counts.",
                        "flow",
                        flow.id,
                    )
                if cnt < 0:
                    add_err(
                        "negative_count",
                        f"Vehicle count for '{vt}' in flow '{flow.id}' cannot be negative.",
                        "flow",
                        flow.id,
                    )
        if not ID_PATTERN.match(flow.id):
            add_err("invalid_id", f"Flow id '{flow.id}' must match [A-Za-z][A-Za-z0-9_]*.", "flow", flow.id)
        if flow.id in seen_flows:
            add_err("duplicate_id", f"Duplicate flow id '{flow.id}'.", "flow", flow.id)
        seen_flows.add(flow.id)

        if flow.from_junction not in junctions_by_id:
            add_err("unknown_junction", f"Flow '{flow.id}' references unknown origin junction '{flow.from_junction}'.", "flow", flow.id)
        else:
            adj = connected_roads[flow.from_junction]
            if len(adj) != 1:
                add_err(
                    "non_boundary_origin",
                    f"Flow '{flow.id}' origin '{flow.from_junction}' must be a boundary junction (connected to 1 road, has {len(adj)}).",
                    "flow",
                    flow.id,
                )
            elif outgoing_edge_for_road_at_junction(adj[0], flow.from_junction) is None:
                add_err(
                    "no_outgoing_lane",
                    f"Flow '{flow.id}' origin '{flow.from_junction}' has no outgoing lane on road '{adj[0].id}'.",
                    "flow",
                    flow.id,
                )

        if flow.to_junction not in junctions_by_id:
            add_err("unknown_junction", f"Flow '{flow.id}' references unknown destination junction '{flow.to_junction}'.", "flow", flow.id)
        else:
            adj = connected_roads[flow.to_junction]
            if len(adj) != 1:
                add_err(
                    "non_boundary_dest",
                    f"Flow '{flow.id}' destination '{flow.to_junction}' must be a boundary junction (connected to 1 road, has {len(adj)}).",
                    "flow",
                    flow.id,
                )
            elif incoming_edge_for_road_at_junction(adj[0], flow.to_junction) is None:
                add_err(
                    "no_incoming_lane",
                    f"Flow '{flow.id}' destination '{flow.to_junction}' has no incoming lane on road '{adj[0].id}'.",
                    "flow",
                    flow.id,
                )

    # 6. Obstacles
    seen_obstacles = set()
    for obs in project.obstacles:
        if not ID_PATTERN.match(obs.id):
            add_err("invalid_id", f"Obstacle id '{obs.id}' must match [A-Za-z][A-Za-z0-9_]*.", "obstacle", obs.id)
        if obs.id in seen_obstacles:
            add_err("duplicate_id", f"Duplicate obstacle id '{obs.id}'.", "obstacle", obs.id)
        seen_obstacles.add(obs.id)

        road = roads_by_id.get(obs.road)
        if road is None:
            add_err("unknown_road", f"Obstacle '{obs.id}' references unknown road '{obs.road}'.", "obstacle", obs.id)
            continue

        num_lanes = road.lanes if obs.direction == "forward" else road.lanes_back
        if num_lanes == 0:
            add_err(
                "invalid_direction",
                f"Obstacle '{obs.id}' targets '{obs.direction}' direction on one-way road '{obs.road}'.",
                "obstacle",
                obs.id,
            )
            continue
        if obs.lane >= num_lanes:
            add_err(
                "invalid_lane",
                f"Obstacle '{obs.id}' targets lane {obs.lane} on road '{obs.road}' ({obs.direction}), which only has {num_lanes} lane(s).",
                "obstacle",
                obs.id,
            )

        if obs.kind == "blockage":
            if obs.position_m is None:
                add_err("missing_position", f"Blockage obstacle '{obs.id}' must specify position_m.", "obstacle", obs.id)
            elif road.from_junction in junctions_by_id and road.to_junction in junctions_by_id:
                rlen = road_length_m(road, junctions_by_id)
                ob_len = obs.length_m or 8.0
                if obs.position_m + ob_len > rlen:
                    add_err(
                        "obstacle_out_of_bounds",
                        f"Blockage '{obs.id}' (pos {obs.position_m}m + len {ob_len}m) exceeds road '{obs.road}' length ({rlen:.1f}m).",
                        "obstacle",
                        obs.id,
                    )

    # 7. Bus-only lanes on roads
    for r in project.roads:
        for lidx in r.bus_only_lanes_forward:
            if lidx < 0 or lidx >= r.lanes:
                add_err(
                    "invalid_bus_lane",
                    f"Bus-only forward lane {lidx} on road '{r.id}' is out of range (0..{r.lanes - 1}).",
                    "road",
                    r.id,
                )
        for lidx in r.bus_only_lanes_backward:
            if r.lanes_back == 0 or lidx < 0 or lidx >= r.lanes_back:
                add_err(
                    "invalid_bus_lane",
                    f"Bus-only backward lane {lidx} on road '{r.id}' is out of range.",
                    "road",
                    r.id,
                )

    # 8. Transit stops (Bus / Auto-Rickshaw)
    seen_stops = set()
    for st in project.stops:
        if not ID_PATTERN.match(st.id):
            add_err("invalid_id", f"Stop id '{st.id}' must match [A-Za-z][A-Za-z0-9_]*.", "stop", st.id)
        if st.id in seen_stops:
            add_err("duplicate_id", f"Duplicate stop id '{st.id}'.", "stop", st.id)
        seen_stops.add(st.id)

        road = roads_by_id.get(st.road)
        if road is None:
            add_err("unknown_road", f"Stop '{st.id}' references unknown road '{st.road}'.", "stop", st.id)
            continue
        num_lanes = road.lanes if st.direction == "forward" else road.lanes_back
        if num_lanes == 0:
            add_err(
                "invalid_direction",
                f"Stop '{st.id}' targets '{st.direction}' direction on one-way road '{st.road}'.",
                "stop",
                st.id,
            )
            continue
        if st.lane >= num_lanes:
            add_err(
                "invalid_lane",
                f"Stop '{st.id}' targets lane {st.lane} on road '{st.road}' ({st.direction}), which only has {num_lanes} lane(s).",
                "stop",
                st.id,
            )

    return issues
