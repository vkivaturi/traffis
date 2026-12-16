import type { NetworkGeometry } from './simulation';

export type DriveSide = 'left' | 'right';
export type DrivingStyle =
  | 'very_disciplined'
  | 'disciplined'
  | 'normal'
  | 'aggressive'
  | 'chaotic';
export type JunctionType = 'priority' | 'right_before_left' | 'allway_stop' | 'traffic_light' | 'zipper';
export type ObstacleKind = 'blockage' | 'lane_closure';
export type RoadDirection = 'forward' | 'backward';
export type UTurnDirection = 'forward' | 'backward' | 'both';
export type BendPoint = [number, number] | [number, number, number];

export interface UTurnDef {
  id: string;
  direction: UTurnDirection;
  lanes: number;
  position_m?: number | null;
}

export interface PedestrianCrossingDef {
  id: string;
  position_m: number;
  width_m: number;
  vehicle_green_s: number;
  ped_green_s: number;
  amber_s: number;
  offset_s: number;
  name?: string | null;
}

export interface LandmarkDef {
  id: string;
  text: string;
  x: number;
  y: number;
  width_m: number;
  height_m: number;
  color: string;
}

export interface NetworkSettings {
  drive_side: DriveSide;
  default_speed_kmh: number;
  lane_width_m: number;
  driving_style?: DrivingStyle;
  bus_stop_prob_pct?: number;
  auto_stop_prob_pct?: number;
  bus_stop_duration_s?: number;
  auto_stop_duration_s?: number;
  vehicle_occupancy?: Record<string, number>;
}

export interface JunctionDef {
  id: string;
  x: number;
  y: number;
  type: JunctionType;
  label?: string | null;
}

export interface RoadDef {
  id: string;
  from: string;
  to: string;
  lanes: number;
  lanes_back: number;
  speed_kmh?: number | null;
  median_width_m?: number;
  points: BendPoint[];
  uturns?: UTurnDef[];
  crossings?: PedestrianCrossingDef[];
  bus_only_lanes_forward?: number[];
  bus_only_lanes_backward?: number[];
  name?: string | null;
}

export interface TransitStopDef {
  id: string;
  road: string;
  direction: RoadDirection;
  lane: number;
  position_m: number;
  length_m: number;
  name?: string | null;
}

export type SignalControllerType = 'auto' | 'static' | 'actuated' | 'delay_based';

export interface SignalPhaseDef {
  approaches: string[];
  green_s: number;
  min_s?: number | null;
  max_s?: number | null;
  name?: string | null;
}

export interface SignalPlanDef {
  junction: string;
  controller?: SignalControllerType;
  amber_s: number;
  all_red_s: number;
  offset_s: number;
  max_gap_s?: number;
  free_turn_approaches?: string[];
  phases: SignalPhaseDef[];
}

export interface FlowDef {
  id: string;
  from: string;
  to: string;
  vehs_per_hour: number;
  vehicle_counts?: Record<string, number> | null;
}

export interface DemandDef {
  vehicle_mix: Record<string, number>;
  vehicle_counts?: Record<string, number> | null;
  flows: FlowDef[];
}

export interface ObstacleDef {
  id: string;
  kind: ObstacleKind;
  road: string;
  direction: RoadDirection;
  lane: number;
  position_m?: number | null;
  length_m?: number | null;
  label?: string | null;
}

export interface NetworkProject {
  schema_version: 1;
  id: string;
  name: string;
  title?: string;
  description: string;
  settings: NetworkSettings;
  junctions: JunctionDef[];
  roads: RoadDef[];
  signals: SignalPlanDef[];
  demand: DemandDef;
  obstacles: ObstacleDef[];
  stops?: TransitStopDef[];
  landmarks?: LandmarkDef[];
}

export interface NetworkRecord {
  id: string;
  scenario_id: string;
  name: string;
  description: string;
  read_only: boolean;
}

export interface ValidationIssue {
  severity: 'error' | 'warning';
  code: string;
  message: string;
  element_type?: string | null;
  element_id?: string | null;
}

export interface ValidationResponse {
  valid: boolean;
  errors: ValidationIssue[];
  warnings: string[];
}

export interface PreviewResponse extends ValidationResponse {
  geometry: NetworkGeometry | null;
}

export interface SaveNetworkResponse {
  status: string;
  id: string;
  scenario_id: string;
  from_cache: boolean;
  warnings: string[];
  project: NetworkProject;
}

export type EditorTool = 'select' | 'junction' | 'road' | 'shape_point' | 'landmark' | 'delete';

export type EditorSelection =
  | { kind: 'junction'; id: string }
  | { kind: 'road'; id: string }
  | { kind: 'shape_point'; roadId: string; index: number }
  | { kind: 'landmark'; id: string }
  | null;
