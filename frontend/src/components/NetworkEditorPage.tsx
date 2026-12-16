import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  ArrowLeft,
  MousePointer2,
  PlusCircle,
  Spline,
  Waypoints,
  Square,
  Trash2,
  Undo2,
  Redo2,
  Magnet,
  Layers,
  CheckCircle2,
  Save,
  Play,
  FilePlus2,
  Copy,
  Upload,
  Download,
  ZoomIn,
  ZoomOut,
  Maximize2,
  AlertCircle,
  AlertTriangle,
  Plus,
  ChevronUp,
  ChevronDown,
  Sparkles,
  Zap,
} from 'lucide-react';
import type {
  BendPoint,
  DrivingStyle,
  EditorSelection,
  EditorTool,
  FlowDef,
  JunctionDef,
  JunctionType,
  LandmarkDef,
  NetworkProject,
  NetworkRecord,
  ObstacleDef,
  ObstacleKind,
  PedestrianCrossingDef,
  RoadDef,
  RoadDirection,
  SignalControllerType,
  SignalPhaseDef,
  SignalPlanDef,
  TransitStopDef,
  UTurnDef,
  UTurnDirection,
  ValidationIssue,
} from '../types/networkBuilder';
import type { NetworkGeometry } from '../types/simulation';
import {
  NetworkApiError,
  deleteNetwork,
  getNetwork,
  listNetworks,
  previewNetworkGeometry,
  saveNetwork,
  validateNetworkProject,
} from '../utils/networkApi';
import { renderGeometryNetwork } from '../utils/geometryRenderer';
import { drawDistanceGrid } from '../utils/gridRuler';
import './NetworkEditorPage.css';

interface NetworkEditorPageProps {
  onBackToSimulator: () => void;
  onRunScenario: (scenarioId: string) => Promise<void> | void;
  preferredNetworkId?: string | null;
}

interface NumericInputProps {
  value: number;
  min?: number;
  max?: number;
  step?: number;
  fallback?: number;
  onCommit: (value: number) => void;
  className?: string;
  style?: React.CSSProperties;
  title?: string;
}

const NumericInput: React.FC<NumericInputProps> = ({
  value,
  min,
  max,
  step,
  fallback,
  onCommit,
  className,
  style,
  title,
}) => {
  const [isFocused, setIsFocused] = useState(false);
  const [draft, setDraft] = useState(() => String(value));

  const clamp = (n: number): number => {
    let out = n;
    if (min !== undefined) out = Math.max(min, out);
    if (max !== undefined) out = Math.min(max, out);
    return out;
  };

  const commitDraft = (raw: string) => {
    const trimmed = raw.trim();
    const parsed = trimmed === '' ? Number.NaN : Number(trimmed);
    const base = Number.isFinite(parsed) ? parsed : (fallback ?? value);
    const next = clamp(base);
    if (next !== value) {
      onCommit(next);
    }
  };

  return (
    <input
      type="number"
      min={min}
      max={max}
      step={step}
      value={isFocused ? draft : String(value)}
      onFocus={() => {
        setDraft(String(value));
        setIsFocused(true);
      }}
      onChange={(e) => {
        const raw = e.target.value;
        setDraft(raw);
        if (raw.trim() === '') return;
        const parsed = Number(raw);
        if (!Number.isFinite(parsed)) return;
        const inMin = min === undefined || parsed >= min;
        const inMax = max === undefined || parsed <= max;
        if (inMin && inMax) {
          onCommit(parsed);
        }
      }}
      onBlur={() => {
        commitDraft(draft);
        setIsFocused(false);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          commitDraft(draft);
          setIsFocused(false);
          e.currentTarget.blur();
        } else if (e.key === 'Escape') {
          setIsFocused(false);
          e.currentTarget.blur();
        }
      }}
      className={className}
      style={style}
      title={title}
    />
  );
};

const LAST_NETWORK_STORAGE_KEY = 'traffis_last_editor_network_id';
const GRID_STEP_M = 10;

const VEHICLE_TYPE_CATALOG: { id: string; label: string; color: string; defaultOccupancy: number }[] = [
  { id: 'car', label: 'Car', color: '#38bdf8', defaultOccupancy: 3 },
  { id: 'bus', label: 'Bus', color: '#10b981', defaultOccupancy: 50 },
  { id: 'motorcycle', label: 'Motorcycle', color: '#f59e0b', defaultOccupancy: 1.2 },
  { id: 'auto_rickshaw', label: 'Auto-Rickshaw', color: '#facc15', defaultOccupancy: 3 },
  { id: 'van', label: 'Van', color: '#a78bfa', defaultOccupancy: 6 },
  { id: 'truck', label: 'Truck', color: '#94a3b8', defaultOccupancy: 1.5 },
  { id: 'sports', label: 'Sports Car', color: '#f43f5e', defaultOccupancy: 2 },
];

const DRIVING_STYLES: { id: DrivingStyle; label: string; desc: string; color: string }[] = [
  {
    id: 'very_disciplined',
    label: 'Very Disciplined',
    desc: 'Large gaps (3m), strict lane discipline, 1.5s headway, full yielding.',
    color: '#10b981',
  },
  {
    id: 'disciplined',
    label: 'Disciplined',
    desc: 'Polite lane changes, steady speeds, cautious gap acceptance.',
    color: '#34d399',
  },
  {
    id: 'normal',
    label: 'Normal',
    desc: 'Balanced everyday urban driving behaviour.',
    color: '#38bdf8',
  },
  {
    id: 'aggressive',
    label: 'Aggressive',
    desc: 'Tight gaps (1m), impatient drivers, assertive merges, faster speeds.',
    color: '#f59e0b',
  },
  {
    id: 'chaotic',
    label: 'Absolutely Chaotic',
    desc: 'Sub-lane weaving (SL2015), minimal gaps (0.4m), pushy overtakes, ignoring right-of-way.',
    color: '#f43f5e',
  },
];

function normalizeVehicleMix(mix: Record<string, number>): Record<string, number> {
  const entries = Object.entries(mix).filter(([, v]) => v > 0);
  if (entries.length === 0) return { car: 1.0 };
  const total = entries.reduce((sum, [, v]) => sum + v, 0);
  const out: Record<string, number> = {};
  let running = 0;
  entries.forEach(([k, v], idx) => {
    if (idx === entries.length - 1) {
      out[k] = Math.max(0.01, Math.round((1 - running) * 1000) / 1000);
    } else {
      const share = Math.round((v / total) * 1000) / 1000;
      out[k] = share;
      running += share;
    }
  });
  return out;
}

function createBlankProject(id = 'my_network', name = 'My Network'): NetworkProject {
  return {
    schema_version: 1,
    id,
    name,
    description: '',
    settings: {
      drive_side: 'left',
      default_speed_kmh: 50,
      lane_width_m: 3.2,
    },
    junctions: [
      { id: 'W', x: -150, y: 0, type: 'priority', label: 'West' },
      { id: 'E', x: 150, y: 0, type: 'priority', label: 'East' },
    ],
    roads: [
      {
        id: 'W_E',
        from: 'W',
        to: 'E',
        lanes: 2,
        lanes_back: 2,
        speed_kmh: 50,
        points: [],
        name: 'Main Road',
      },
    ],
    signals: [],
    demand: {
      vehicle_mix: { car: 0.7, motorcycle: 0.2, van: 0.1 },
      flows: [
        { id: 'W_to_E', from: 'W', to: 'E', vehs_per_hour: 400 },
        { id: 'E_to_W', from: 'E', to: 'W', vehs_per_hour: 400 },
      ],
    },
    obstacles: [],
  };
}

function filletCorner(
  pPrev: [number, number],
  pCurr: [number, number],
  pNext: [number, number],
  radius: number,
  segments = 8
): [number, number][] {
  if (radius <= 0) return [pCurr];
  const v1x = pPrev[0] - pCurr[0];
  const v1y = pPrev[1] - pCurr[1];
  const v2x = pNext[0] - pCurr[0];
  const v2y = pNext[1] - pCurr[1];
  const len1 = Math.hypot(v1x, v1y);
  const len2 = Math.hypot(v2x, v2y);
  if (len1 < 1e-3 || len2 < 1e-3) return [pCurr];

  const u1x = v1x / len1;
  const u1y = v1y / len1;
  const u2x = v2x / len2;
  const u2y = v2y / len2;
  const dot = Math.max(-1, Math.min(1, u1x * u2x + u1y * u2y));
  const theta = Math.acos(dot);
  if (theta < 0.05 || Math.abs(Math.PI - theta) < 0.05) return [pCurr];

  const halfTheta = theta / 2;
  const tanHalf = Math.tan(halfTheta);
  if (tanHalf < 1e-6) return [pCurr];

  const t = Math.min(radius / tanHalf, 0.45 * Math.min(len1, len2));
  if (t < 0.25) return [pCurr];

  const rEff = t * tanHalf;
  const t1x = pCurr[0] + u1x * t;
  const t1y = pCurr[1] + u1y * t;
  const t2x = pCurr[0] + u2x * t;
  const t2y = pCurr[1] + u2y * t;

  let bx = u1x + u2x;
  let by = u1y + u2y;
  const blen = Math.hypot(bx, by);
  if (blen < 1e-6) return [pCurr];
  bx /= blen;
  by /= blen;
  const centerDist = rEff / Math.sin(halfTheta);
  const cx = pCurr[0] + bx * centerDist;
  const cy = pCurr[1] + by * centerDist;

  const a1 = Math.atan2(t1y - cy, t1x - cx);
  const a2 = Math.atan2(t2y - cy, t2x - cx);
  let da = a2 - a1;
  while (da > Math.PI) da -= 2 * Math.PI;
  while (da < -Math.PI) da += 2 * Math.PI;

  const arc: [number, number][] = [];
  for (let i = 0; i <= segments; i++) {
    const ang = a1 + da * (i / segments);
    arc.push([cx + rEff * Math.cos(ang), cy + rEff * Math.sin(ang)]);
  }
  return arc;
}

function getRoadControlPoints(road: RoadDef, junctionsById: Map<string, JunctionDef>): [number, number][] {
  const a = junctionsById.get(road.from);
  const b = junctionsById.get(road.to);
  if (!a || !b) return [];
  return [[a.x, a.y], ...road.points.map((p): [number, number] => [p[0], p[1]]), [b.x, b.y]];
}

function getRoadPolyline(road: RoadDef, junctionsById: Map<string, JunctionDef>): [number, number][] {
  const a = junctionsById.get(road.from);
  const b = junctionsById.get(road.to);
  if (!a || !b) return [];
  if (road.points.length === 0) return [[a.x, a.y], [b.x, b.y]];

  const raw: [number, number, number][] = [
    [a.x, a.y, 0],
    ...road.points.map((p): [number, number, number] => [p[0], p[1], p[2] ?? 0]),
    [b.x, b.y, 0],
  ];
  const out: [number, number][] = [[raw[0][0], raw[0][1]]];
  for (let i = 1; i < raw.length - 1; i++) {
    const arc = filletCorner(
      [raw[i - 1][0], raw[i - 1][1]],
      [raw[i][0], raw[i][1]],
      [raw[i + 1][0], raw[i + 1][1]],
      raw[i][2]
    );
    for (const pt of arc) {
      const last = out[out.length - 1];
      if (Math.hypot(pt[0] - last[0], pt[1] - last[1]) > 0.05) {
        out.push(pt);
      }
    }
  }
  const end: [number, number] = [raw[raw.length - 1][0], raw[raw.length - 1][1]];
  const last = out[out.length - 1];
  if (Math.hypot(end[0] - last[0], end[1] - last[1]) > 0.05) {
    out.push(end);
  }
  return out;
}

function pointAtDistance(pts: [number, number][], targetDist: number): [number, number] {
  if (pts.length === 0) return [0, 0];
  let cum = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const segLen = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
    if (cum + segLen >= targetDist || i === pts.length - 2) {
      const t = segLen > 1e-6 ? Math.max(0, Math.min(1, (targetDist - cum) / segLen)) : 0;
      return [
        pts[i][0] + (pts[i + 1][0] - pts[i][0]) * t,
        pts[i][1] + (pts[i + 1][1] - pts[i][1]) * t,
      ];
    }
    cum += segLen;
  }
  return pts[pts.length - 1];
}

function polylineLength(pts: [number, number][]): number {
  let sum = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    sum += Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
  }
  return sum;
}

function distToSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number
): { dist: number; t: number; projX: number; projY: number } {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return { dist: Math.hypot(px - ax, py - ay), t: 0, projX: ax, projY: ay };
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const projX = ax + t * dx;
  const projY = ay + t * dy;
  return { dist: Math.hypot(px - projX, py - projY), t, projX, projY };
}

function nextUniqueId(prefix: string, existing: Set<string>): string {
  let n = 1;
  while (existing.has(`${prefix}${n}`)) n++;
  return `${prefix}${n}`;
}

function computeNiceScaleMeters(zoom: number): { meters: number; pixels: number } {
  const candidates = [5, 10, 20, 25, 50, 100, 200, 500, 1000];
  for (const m of candidates) {
    const px = m * zoom;
    if (px >= 60 && px <= 160) return { meters: m, pixels: px };
  }
  const fallback = zoom > 1 ? 10 : 200;
  return { meters: fallback, pixels: fallback * zoom };
}

interface IncomingApproachInfo {
  road: RoadDef;
  otherJunctionId: string;
  angle: number;
  label: string;
}

function getIncomingApproaches(
  junctionId: string,
  roads: RoadDef[],
  junctionsById: Map<string, JunctionDef>
): IncomingApproachInfo[] {
  const j = junctionsById.get(junctionId);
  const out: IncomingApproachInfo[] = [];
  for (const r of roads) {
    const entersForward = r.to === junctionId && r.lanes >= 1;
    const entersBackward = r.from === junctionId && r.lanes_back >= 1;
    if (!entersForward && !entersBackward) continue;
    const otherId = entersForward ? r.from : r.to;
    const other = junctionsById.get(otherId);
    const angle =
      j && other ? Math.atan2(other.y - j.y, other.x - j.x) : 0;
    const roadTitle = r.name ? `${r.name} (${r.id})` : r.id;
    out.push({
      road: r,
      otherJunctionId: otherId,
      angle,
      label: `${roadTitle} · from ${otherId}`,
    });
  }
  return out;
}

function buildDefaultSignalPhases(
  junctionId: string,
  roads: RoadDef[],
  junctionsById: Map<string, JunctionDef>
): SignalPhaseDef[] {
  const incoming = getIncomingApproaches(junctionId, roads, junctionsById);
  if (incoming.length === 0) return [];
  if (incoming.length === 4) {
    // Pair most-opposite arms (angular separation closest to pi)
    const [a0, a1, a2, a3] = incoming;
    const angDiff = (x: number, y: number) => {
      let d = Math.abs(x - y) % (2 * Math.PI);
      if (d > Math.PI) d = 2 * Math.PI - d;
      return Math.abs(Math.PI - d);
    };
    const candidates: [IncomingApproachInfo[], IncomingApproachInfo[], number][] = [
      [[a0, a1], [a2, a3], angDiff(a0.angle, a1.angle) + angDiff(a2.angle, a3.angle)],
      [[a0, a2], [a1, a3], angDiff(a0.angle, a2.angle) + angDiff(a1.angle, a3.angle)],
      [[a0, a3], [a1, a2], angDiff(a0.angle, a3.angle) + angDiff(a1.angle, a2.angle)],
    ];
    candidates.sort((p, q) => p[2] - q[2]);
    const [pair1, pair2] = candidates[0];
    return [
      { approaches: pair1.map((p) => p.road.id), green_s: 30, name: 'Phase 1' },
      { approaches: pair2.map((p) => p.road.id), green_s: 30, name: 'Phase 2' },
    ];
  }
  return incoming.map((inc, idx) => ({
    approaches: [inc.road.id],
    green_s: 25,
    name: `Phase ${idx + 1}`,
  }));
}

export const NetworkEditorPage: React.FC<NetworkEditorPageProps> = ({
  onBackToSimulator,
  onRunScenario,
  preferredNetworkId,
}) => {
  // Saved networks list
  const [records, setRecords] = useState<NetworkRecord[]>([]);
  const [project, setProject] = useState<NetworkProject>(() => createBlankProject());
  const [historyPast, setHistoryPast] = useState<NetworkProject[]>([]);
  const [historyFuture, setHistoryFuture] = useState<NetworkProject[]>([]);
  const [isDirty, setIsDirty] = useState(false);

  // Tool & selection state
  const [tool, setTool] = useState<EditorTool>('select');
  const [selection, setSelection] = useState<EditorSelection>(null);
  const [roadStartJunctionId, setRoadStartJunctionId] = useState<string | null>(null);
  const [snapToGrid, setSnapToGrid] = useState(true);

  // Camera (world coords: Y-up, matching SUMO & CanvasView)
  const [camera, setCamera] = useState({ x: 0, y: 0, zoom: 1.8 });
  const [canvasSize, setCanvasSize] = useState({ width: 900, height: 600 });
  const [cursorWorld, setCursorWorld] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [hoveredJunctionId, setHoveredJunctionId] = useState<string | null>(null);
  const [previewPhaseIdx, setPreviewPhaseIdx] = useState<number | null>(null);
  const [expandedFlowId, setExpandedFlowId] = useState<string | null>(null);

  // Validation, save & compiled geometry preview
  const [issues, setIssues] = useState<ValidationIssue[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<'validate' | 'save' | 'run' | 'preview' | null>(null);
  const [showCompiledPreview, setShowCompiledPreview] = useState(false);
  const [previewGeometry, setPreviewGeometry] = useState<NetworkGeometry | null>(null);

  // Canvas & interaction refs
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragRef = useRef<
    | { mode: 'pan'; startX: number; startY: number; camX: number; camY: number }
    | { mode: 'junction'; id: string; moved: boolean; before: NetworkProject }
    | { mode: 'shape_point'; roadId: string; index: number; moved: boolean; before: NetworkProject }
    | { mode: 'landmark'; id: string; offsetX: number; offsetY: number; moved: boolean; before: NetworkProject }
    | null
  >(null);

  const junctionsById = useMemo(
    () => new Map(project.junctions.map((j) => [j.id, j])),
    [project.junctions]
  );

  const errorElementIds = useMemo(() => {
    const set = new Set<string>();
    for (const iss of issues) {
      if (iss.element_id) set.add(iss.element_id);
    }
    return set;
  }, [issues]);

  const boundaryJunctions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const j of project.junctions) counts.set(j.id, 0);
    for (const r of project.roads) {
      counts.set(r.from, (counts.get(r.from) ?? 0) + 1);
      counts.set(r.to, (counts.get(r.to) ?? 0) + 1);
    }
    return project.junctions.filter((j) => counts.get(j.id) === 1);
  }, [project.junctions, project.roads]);

  const activeRecord = useMemo(
    () => records.find((r) => r.id === project.id) ?? null,
    [records, project.id]
  );

  // Push a mutation onto undo history
  const commitProject = useCallback((updater: (prev: NetworkProject) => NetworkProject) => {
    setProject((prev) => {
      const next = updater(prev);
      setHistoryPast((past) => [...past.slice(-49), prev]);
      setHistoryFuture([]);
      setIsDirty(true);
      return next;
    });
  }, []);

  const handleUndo = useCallback(() => {
    setHistoryPast((past) => {
      if (past.length === 0) return past;
      const previous = past[past.length - 1];
      setHistoryFuture((fut) => [project, ...fut]);
      setProject(previous);
      setIsDirty(true);
      return past.slice(0, -1);
    });
  }, [project]);

  const handleRedo = useCallback(() => {
    setHistoryFuture((fut) => {
      if (fut.length === 0) return fut;
      const next = fut[0];
      setHistoryPast((past) => [...past, project]);
      setProject(next);
      setIsDirty(true);
      return fut.slice(1);
    });
  }, [project]);

  const fitToNetwork = useCallback((proj: NetworkProject) => {
    if (proj.junctions.length === 0) {
      setCamera({ x: 0, y: 0, zoom: 1.8 });
      return;
    }
    const xs = proj.junctions.map((j) => j.x);
    const ys = proj.junctions.map((j) => j.y);
    for (const r of proj.roads) {
      for (const p of r.points) {
        xs.push(p[0]);
        ys.push(p[1]);
      }
    }
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const span = Math.max(maxX - minX + 100, maxY - minY + 100, 140);
    const canvasW = containerRef.current?.clientWidth || 900;
    const canvasH = containerRef.current?.clientHeight || 600;
    const zoom = Math.max(0.4, Math.min(5.0, Math.min(canvasW, canvasH) / span));
    setCamera({ x: cx, y: cy, zoom });
  }, []);

  // Load network list & open demo_corridor on first mount
  const refreshRecords = useCallback(async () => {
    try {
      const list = await listNetworks();
      setRecords(list);
      return list;
    } catch (e) {
      console.warn('Could not load networks list:', e);
      return [];
    }
  }, []);

  const loadNetworkById = useCallback(
    async (networkId: string) => {
      try {
        const loaded = await getNetwork(networkId);
        setProject(loaded);
        setHistoryPast([]);
        setHistoryFuture([]);
        setIsDirty(false);
        setSelection(null);
        setRoadStartJunctionId(null);
        setIssues([]);
        setWarnings([]);
        setPreviewGeometry(null);
        setStatusMessage(`Loaded '${loaded.name}'`);
        try {
          localStorage.setItem(LAST_NETWORK_STORAGE_KEY, loaded.id);
        } catch {
          // ignore storage errors
        }
        fitToNetwork(loaded);
      } catch (e) {
        setStatusMessage(e instanceof Error ? e.message : String(e));
      }
    },
    [fitToNetwork]
  );

  useEffect(() => {
    let active = true;
    // oxlint-disable-next-line react/set-state-in-effect
    refreshRecords().then((list) => {
      if (!active || list.length === 0) return;
      let savedLastId: string | null = null;
      try {
        savedLastId = localStorage.getItem(LAST_NETWORK_STORAGE_KEY);
      } catch {
        savedLastId = null;
      }
      const preferred =
        (preferredNetworkId ? list.find((r) => r.id === preferredNetworkId) : undefined) ??
        (savedLastId ? list.find((r) => r.id === savedLastId) : undefined) ??
        list.find((r) => r.id === 'demo_corridor') ??
        list[0];
      void loadNetworkById(preferred.id);
    });
    return () => {
      active = false;
    };
  }, [refreshRecords, loadNetworkById, preferredNetworkId]);

  // Coordinate conversions
  const screenToWorld = useCallback(
    (sx: number, sy: number) => {
      const canvas = canvasRef.current;
      const w = canvas ? canvas.clientWidth : 800;
      const h = canvas ? canvas.clientHeight : 600;
      const wx = (sx - w / 2) / camera.zoom + camera.x;
      const wy = -(sy - h / 2) / camera.zoom + camera.y;
      return { x: wx, y: wy };
    },
    [camera]
  );

  const snapCoord = useCallback(
    (v: number) => (snapToGrid ? Math.round(v / GRID_STEP_M) * GRID_STEP_M : Math.round(v * 10) / 10),
    [snapToGrid]
  );

  // Delete currently selected item or specific item
  const deleteElement = useCallback(
    (target: EditorSelection) => {
      if (!target) return;
      if (target.kind === 'junction') {
        commitProject((prev) => {
          const removedRoads = new Set(
            prev.roads
              .filter((r) => r.from === target.id || r.to === target.id)
              .map((r) => r.id)
          );
          return {
            ...prev,
            junctions: prev.junctions.filter((j) => j.id !== target.id),
            roads: prev.roads.filter((r) => !removedRoads.has(r.id)),
            signals: prev.signals
              .filter((s) => s.junction !== target.id)
              .map((s) => ({
                ...s,
                phases: s.phases.map((p) => ({
                  ...p,
                  approaches: p.approaches.filter((a) => !removedRoads.has(a)),
                })),
              })),
            demand: {
              ...prev.demand,
              flows: prev.demand.flows.filter(
                (f) => f.from !== target.id && f.to !== target.id
              ),
            },
            obstacles: prev.obstacles.filter((o) => !removedRoads.has(o.road)),
            stops: (prev.stops ?? []).filter((st) => !removedRoads.has(st.road)),
          };
        });
        setSelection(null);
      } else if (target.kind === 'road') {
        commitProject((prev) => ({
          ...prev,
          roads: prev.roads.filter((r) => r.id !== target.id),
          signals: prev.signals.map((s) => ({
            ...s,
            phases: s.phases.map((p) => ({
              ...p,
              approaches: p.approaches.filter((a) => a !== target.id),
            })),
          })),
          obstacles: prev.obstacles.filter((o) => o.road !== target.id),
          stops: (prev.stops ?? []).filter((st) => st.road !== target.id),
        }));
        setSelection(null);
      } else if (target.kind === 'shape_point') {
        commitProject((prev) => ({
          ...prev,
          roads: prev.roads.map((r) =>
            r.id === target.roadId
              ? { ...r, points: r.points.filter((_, idx) => idx !== target.index) }
              : r
          ),
        }));
        setSelection({ kind: 'road', id: target.roadId });
      } else if (target.kind === 'landmark') {
        commitProject((prev) => ({
          ...prev,
          landmarks: (prev.landmarks ?? []).filter((lm) => lm.id !== target.id),
        }));
        setSelection(null);
      }
    },
    [commitProject]
  );

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (['INPUT', 'SELECT', 'TEXTAREA'].includes((e.target as HTMLElement).tagName)) {
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        handleRedo();
        return;
      }
      if (e.key === 'Escape') {
        setRoadStartJunctionId(null);
        setTool('select');
      } else if (e.key === 'v' || e.key === 'V') {
        setTool('select');
        setRoadStartJunctionId(null);
      } else if (e.key === 'j' || e.key === 'J') {
        setTool('junction');
        setRoadStartJunctionId(null);
      } else if (e.key === 'r' || e.key === 'R') {
        setTool('road');
      } else if (e.key === 'p' || e.key === 'P') {
        setTool('shape_point');
        setRoadStartJunctionId(null);
      } else if (e.key === 'l' || e.key === 'L') {
        setTool('landmark');
        setRoadStartJunctionId(null);
      } else if (e.key === 'x' || e.key === 'X') {
        setTool('delete');
        setRoadStartJunctionId(null);
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selection) {
        e.preventDefault();
        deleteElement(selection);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, handleRedo, selection, deleteElement]);

  // Hit-testing in world coordinates
  const hitTest = useCallback(
    (wx: number, wy: number) => {
      const hitRadiusM = Math.max(8, 14 / camera.zoom);

      // 1. Junctions
      for (const j of project.junctions) {
        if (Math.hypot(wx - j.x, wy - j.y) <= hitRadiusM) {
          return { kind: 'junction' as const, id: j.id };
        }
      }

      // 2. Shape points on roads
      for (const r of project.roads) {
        for (let idx = 0; idx < r.points.length; idx++) {
          const [px, py] = r.points[idx];
          if (Math.hypot(wx - px, wy - py) <= hitRadiusM * 0.85) {
            return { kind: 'shape_point' as const, roadId: r.id, index: idx };
          }
        }
      }

      // 3. Roads (control segments for bend insertion & hit testing)
      let bestRoad: { id: string; segIdx: number; dist: number; projX: number; projY: number } | null = null;
      for (const r of project.roads) {
        const ctrlPts = getRoadControlPoints(r, junctionsById);
        for (let i = 0; i < ctrlPts.length - 1; i++) {
          const res = distToSegment(wx, wy, ctrlPts[i][0], ctrlPts[i][1], ctrlPts[i + 1][0], ctrlPts[i + 1][1]);
          if (res.dist <= hitRadiusM && (!bestRoad || res.dist < bestRoad.dist)) {
            bestRoad = { id: r.id, segIdx: i, ...res };
          }
        }
      }
      if (bestRoad) {
        return { kind: 'road' as const, ...bestRoad };
      }

      // 4. Landmark rectangular boxes
      for (const lm of [...(project.landmarks ?? [])].reverse()) {
        if (
          Math.abs(wx - lm.x) <= lm.width_m / 2 &&
          Math.abs(wy - lm.y) <= lm.height_m / 2
        ) {
          return { kind: 'landmark' as const, id: lm.id };
        }
      }
      return null;
    },
    [project.junctions, project.roads, project.landmarks, junctionsById, camera.zoom]
  );

  // Mouse handlers on canvas
  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const world = screenToWorld(sx, sy);

    // Middle or right mouse button -> pan
    if (e.button === 1 || e.button === 2 || e.altKey) {
      dragRef.current = { mode: 'pan', startX: e.clientX, startY: e.clientY, camX: camera.x, camY: camera.y };
      return;
    }

    const hit = hitTest(world.x, world.y);

    if (tool === 'junction') {
      const existing = new Set(project.junctions.map((j) => j.id));
      const newId = nextUniqueId('J', existing);
      const newJ: JunctionDef = {
        id: newId,
        x: snapCoord(world.x),
        y: snapCoord(world.y),
        type: 'priority',
        label: newId,
      };
      commitProject((prev) => ({ ...prev, junctions: [...prev.junctions, newJ] }));
      setSelection({ kind: 'junction', id: newId });
      return;
    }

    if (tool === 'road') {
      if (hit && hit.kind === 'junction') {
        if (!roadStartJunctionId) {
          setRoadStartJunctionId(hit.id);
          setSelection({ kind: 'junction', id: hit.id });
        } else if (roadStartJunctionId !== hit.id) {
          const existing = new Set(project.roads.map((r) => r.id));
          const candidate = `${roadStartJunctionId}_${hit.id}`;
          const newId = existing.has(candidate) ? nextUniqueId('R', existing) : candidate;
          const newRoad: RoadDef = {
            id: newId,
            from: roadStartJunctionId,
            to: hit.id,
            lanes: 2,
            lanes_back: 2,
            speed_kmh: project.settings.default_speed_kmh,
            points: [],
            name: newId,
          };
          commitProject((prev) => ({ ...prev, roads: [...prev.roads, newRoad] }));
          setSelection({ kind: 'road', id: newId });
          setRoadStartJunctionId(null);
        }
      } else {
        setRoadStartJunctionId(null);
      }
      return;
    }

    if (tool === 'shape_point') {
      if (hit && hit.kind === 'road') {
        const pt: BendPoint = [snapCoord(hit.projX), snapCoord(hit.projY), 20];
        commitProject((prev) => ({
          ...prev,
          roads: prev.roads.map((r) => {
            if (r.id !== hit.id) return r;
            const nextPts = [...r.points];
            nextPts.splice(hit.segIdx, 0, pt);
            return { ...r, points: nextPts };
          }),
        }));
        setSelection({ kind: 'shape_point', roadId: hit.id, index: hit.segIdx });
      }
      return;
    }

    if (tool === 'landmark') {
      const existing = new Set((project.landmarks ?? []).map((lm) => lm.id));
      const newId = nextUniqueId('lm_', existing);
      const newLm: LandmarkDef = {
        id: newId,
        text: 'Landmark',
        x: snapCoord(world.x),
        y: snapCoord(world.y),
        width_m: 60,
        height_m: 30,
        color: '#334155',
      };
      commitProject((prev) => ({
        ...prev,
        landmarks: [...(prev.landmarks ?? []), newLm],
      }));
      setSelection({ kind: 'landmark', id: newId });
      setTool('select');
      return;
    }

    if (tool === 'delete') {
      if (hit) {
        if (hit.kind === 'junction') deleteElement({ kind: 'junction', id: hit.id });
        else if (hit.kind === 'road') deleteElement({ kind: 'road', id: hit.id });
        else if (hit.kind === 'shape_point')
          deleteElement({ kind: 'shape_point', roadId: hit.roadId, index: hit.index });
        else if (hit.kind === 'landmark') deleteElement({ kind: 'landmark', id: hit.id });
      }
      return;
    }

    // Select tool
    if (hit && hit.kind === 'junction') {
      setSelection({ kind: 'junction', id: hit.id });
      dragRef.current = { mode: 'junction', id: hit.id, moved: false, before: project };
    } else if (hit && hit.kind === 'shape_point') {
      setSelection({ kind: 'shape_point', roadId: hit.roadId, index: hit.index });
      dragRef.current = {
        mode: 'shape_point',
        roadId: hit.roadId,
        index: hit.index,
        moved: false,
        before: project,
      };
    } else if (hit && hit.kind === 'road') {
      setSelection({ kind: 'road', id: hit.id });
    } else if (hit && hit.kind === 'landmark') {
      const lm = (project.landmarks ?? []).find((l) => l.id === hit.id);
      setSelection({ kind: 'landmark', id: hit.id });
      if (lm) {
        dragRef.current = {
          mode: 'landmark',
          id: hit.id,
          offsetX: world.x - lm.x,
          offsetY: world.y - lm.y,
          moved: false,
          before: project,
        };
      }
    } else {
      setSelection(null);
      dragRef.current = { mode: 'pan', startX: e.clientX, startY: e.clientY, camX: camera.x, camY: camera.y };
    }
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const world = screenToWorld(sx, sy);
    setCursorWorld({ x: Math.round(world.x * 10) / 10, y: Math.round(world.y * 10) / 10 });

    const drag = dragRef.current;
    if (drag) {
      if (drag.mode === 'pan') {
        const dx = (e.clientX - drag.startX) / camera.zoom;
        const dy = -(e.clientY - drag.startY) / camera.zoom;
        setCamera((c) => ({ ...c, x: drag.camX - dx, y: drag.camY - dy }));
      } else if (drag.mode === 'junction') {
        drag.moved = true;
        const nx = snapCoord(world.x);
        const ny = snapCoord(world.y);
        setProject((prev) => ({
          ...prev,
          junctions: prev.junctions.map((j) => (j.id === drag.id ? { ...j, x: nx, y: ny } : j)),
        }));
      } else if (drag.mode === 'shape_point') {
        drag.moved = true;
        const nx = snapCoord(world.x);
        const ny = snapCoord(world.y);
        setProject((prev) => ({
          ...prev,
          roads: prev.roads.map((r) =>
            r.id === drag.roadId
              ? {
                  ...r,
                  points: r.points.map((pt, idx): BendPoint =>
                    idx === drag.index
                      ? pt[2] !== undefined
                        ? [nx, ny, pt[2]]
                        : [nx, ny]
                      : pt
                  ),
                }
              : r
          ),
        }));
      } else if (drag.mode === 'landmark') {
        drag.moved = true;
        const nx = snapCoord(world.x - drag.offsetX);
        const ny = snapCoord(world.y - drag.offsetY);
        setProject((prev) => ({
          ...prev,
          landmarks: (prev.landmarks ?? []).map((lm) =>
            lm.id === drag.id ? { ...lm, x: nx, y: ny } : lm
          ),
        }));
      }
      return;
    }

    const hit = hitTest(world.x, world.y);
    setHoveredJunctionId(hit && hit.kind === 'junction' ? hit.id : null);
  };

  const handleMouseUp = () => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (
      drag &&
      (drag.mode === 'junction' || drag.mode === 'shape_point' || drag.mode === 'landmark') &&
      drag.moved
    ) {
      setHistoryPast((past) => [...past.slice(-49), drag.before]);
      setHistoryFuture([]);
      setIsDirty(true);
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    setCamera((c) => ({ ...c, zoom: Math.max(0.25, Math.min(10, c.zoom * factor)) }));
  };

  // Actions: Validate, Preview, Save, Save & Run, New, Import, Export, Delete
  const handleValidate = async () => {
    setBusyAction('validate');
    setStatusMessage(null);
    try {
      const res = await validateNetworkProject(project, true);
      setIssues(res.errors);
      setWarnings(res.warnings);
      setStatusMessage(
        res.valid
          ? `Valid! Compiled cleanly${res.warnings.length ? ` (${res.warnings.length} warning(s))` : ''}.`
          : `Found ${res.errors.length} validation error(s).`
      );
    } catch (e) {
      setStatusMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleTogglePreview = async () => {
    if (showCompiledPreview) {
      setShowCompiledPreview(false);
      return;
    }
    setBusyAction('preview');
    try {
      const res = await previewNetworkGeometry(project);
      setIssues(res.errors);
      setWarnings(res.warnings);
      if (res.valid && res.geometry) {
        setPreviewGeometry(res.geometry);
        setShowCompiledPreview(true);
        setStatusMessage('Showing compiled netconvert geometry overlay.');
      } else {
        setStatusMessage(`Cannot preview: ${res.errors[0]?.message || 'validation failed'}`);
      }
    } catch (e) {
      setStatusMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSave = async (andRun = false) => {
    setBusyAction(andRun ? 'run' : 'save');
    setStatusMessage(null);
    try {
      const saved = await saveNetwork(project.id, project);
      setProject(saved.project);
      setIsDirty(false);
      setIssues([]);
      setWarnings(saved.warnings);
      try {
        localStorage.setItem(LAST_NETWORK_STORAGE_KEY, saved.project.id);
      } catch {
        // ignore storage errors
      }
      await refreshRecords();
      setStatusMessage(`Saved & compiled '${saved.project.name}' (${saved.scenario_id}).`);
      if (andRun) {
        await onRunScenario(saved.scenario_id);
      }
    } catch (e) {
      if (e instanceof NetworkApiError) {
        setIssues(e.issues);
        setStatusMessage(e.message);
      } else {
        setStatusMessage(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleNewNetwork = () => {
    const existing = new Set(records.map((r) => r.id));
    const newId = nextUniqueId('custom_net_', existing);
    const blank = createBlankProject(newId, `Custom Network ${newId.replace('custom_net_', '')}`);
    setProject(blank);
    setHistoryPast([]);
    setHistoryFuture([]);
    setIsDirty(true);
    setSelection(null);
    setIssues([]);
    setWarnings([]);
    setPreviewGeometry(null);
    setShowCompiledPreview(false);
    setStatusMessage(`Created draft '${blank.id}'.`);
    fitToNetwork(blank);
  };

  const handleDuplicateNetwork = () => {
    const existing = new Set([...records.map((r) => r.id), project.id]);
    const baseId = project.id.replace(/_copy\d*$/, '') || 'network';
    let newId = `${baseId}_copy`;
    let n = 2;
    while (existing.has(newId)) {
      newId = `${baseId}_copy${n}`;
      n++;
    }
    const cloned: NetworkProject = JSON.parse(JSON.stringify(project));
    cloned.id = newId;
    cloned.name = `${project.name} (Copy)`;
    setProject(cloned);
    setHistoryPast([]);
    setHistoryFuture([]);
    setIsDirty(true);
    setSelection(null);
    setIssues([]);
    setWarnings([]);
    setPreviewGeometry(null);
    setShowCompiledPreview(false);
    setStatusMessage(`Duplicated as '${newId}'. Click Save to persist.`);
  };

  const handleExportJson = () => {
    const blob = new Blob([JSON.stringify(project, null, 2) + '\n'], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${project.id || 'network'}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportJson = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    file.text().then((text) => {
      try {
        const parsed = JSON.parse(text) as NetworkProject;
        setProject(parsed);
        setHistoryPast([]);
        setHistoryFuture([]);
        setIsDirty(true);
        setSelection(null);
        setIssues([]);
        setWarnings([]);
        setPreviewGeometry(null);
        setStatusMessage(`Imported '${file.name}'.`);
        fitToNetwork(parsed);
      } catch (err) {
        setStatusMessage(`Invalid JSON file: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    e.target.value = '';
  };

  const handleDeleteCurrentNetwork = async () => {
    if (!activeRecord || activeRecord.read_only) return;
    try {
      await deleteNetwork(project.id);
      const list = await refreshRecords();
      setStatusMessage(`Deleted '${project.id}'.`);
      if (list.length > 0) {
        await loadNetworkById(list[0].id);
      } else {
        handleNewNetwork();
      }
    } catch (e) {
      setStatusMessage(e instanceof Error ? e.message : String(e));
    }
  };

  // Focus an issue's element on click
  const focusIssue = (iss: ValidationIssue) => {
    if (!iss.element_id) return;
    const j = junctionsById.get(iss.element_id);
    if (j) {
      setSelection({ kind: 'junction', id: j.id });
      setCamera((c) => ({ ...c, x: j.x, y: j.y }));
      return;
    }
    const r = project.roads.find((rd) => rd.id === iss.element_id);
    if (r) {
      setSelection({ kind: 'road', id: r.id });
      const pts = getRoadPolyline(r, junctionsById);
      if (pts.length >= 2) {
        setCamera((c) => ({
          ...c,
          x: (pts[0][0] + pts[pts.length - 1][0]) / 2,
          y: (pts[0][1] + pts[pts.length - 1][1]) / 2,
        }));
      }
    }
  };

  // Track container dimensions cleanly via ResizeObserver
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const updateSize = () => {
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w > 0 && h > 0) {
        setCanvasSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
      }
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(container);
    return () => ro.disconnect();
  }, []);

  // Render canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const dpr = window.devicePixelRatio || 1;
    const { width, height } = canvasSize;
    if (width <= 0 || height <= 0) return;

    const targetW = Math.round(width * dpr);
    const targetH = Math.round(height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Background
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, width, height);

    const sx = (wx: number) => (wx - camera.x) * camera.zoom + width / 2;
    const sy = (wy: number) => -(wy - camera.y) * camera.zoom + height / 2;

    // 1. Background Grid with real-world distance ruler labels
    drawDistanceGrid(ctx, {
      width,
      height,
      camX: camera.x,
      camY: camera.y,
      zoom: camera.zoom,
      theme: 'dark',
      topOffsetPx: 6,
      leftOffsetPx: 6,
    });

    // 2. Compiled netconvert geometry overlay (if toggled on)
    if (showCompiledPreview && previewGeometry) {
      ctx.save();
      ctx.globalAlpha = 0.65;
      renderGeometryNetwork(ctx, sx, sy, camera.zoom, previewGeometry, null);
      ctx.restore();
    }

    // 2b. Landmark rectangular boxes
    for (const lm of project.landmarks ?? []) {
      const wPx = lm.width_m * camera.zoom;
      const hPx = lm.height_m * camera.zoom;
      const left = sx(lm.x) - wPx / 2;
      const top = sy(lm.y) - hPx / 2;
      const isSelected = selection?.kind === 'landmark' && selection.id === lm.id;

      ctx.save();
      ctx.fillStyle = lm.color || '#334155';
      ctx.globalAlpha = 0.78;
      ctx.beginPath();
      ctx.roundRect(left, top, wPx, hPx, Math.max(4, Math.min(10, 2 * camera.zoom)));
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = isSelected ? '#38bdf8' : 'rgba(203, 213, 225, 0.45)';
      ctx.lineWidth = isSelected ? 2.5 : 1.25;
      ctx.stroke();

      if (lm.text && wPx > 20 && hPx > 12) {
        const fontSize = Math.max(10, Math.min(16, 3.6 * camera.zoom));
        ctx.font = `700 ${fontSize}px Inter, system-ui, sans-serif`;
        ctx.fillStyle = '#f8fafc';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(lm.text, sx(lm.x), sy(lm.y), Math.max(10, wPx - 10));
      }
      ctx.restore();
    }

    // 3. Schematic roads
    for (const r of project.roads) {
      const pts = getRoadPolyline(r, junctionsById);
      if (pts.length < 2) continue;

      const isSelected =
        (selection?.kind === 'road' && selection.id === r.id) ||
        (selection?.kind === 'shape_point' && selection.roadId === r.id);
      const hasError = errorElementIds.has(r.id);
      const totalLanes = r.lanes + r.lanes_back;
      const medianW = r.lanes_back > 0 ? r.median_width_m ?? 0 : 0;
      const roadWpx = Math.max(
        4,
        (totalLanes * project.settings.lane_width_m + medianW) * camera.zoom
      );

      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      // Outer road ribbon
      ctx.strokeStyle = hasError
        ? 'rgba(244, 63, 94, 0.85)'
        : isSelected
        ? 'rgba(56, 189, 248, 0.9)'
        : 'rgba(51, 65, 85, 0.9)';
      ctx.lineWidth = roadWpx + (isSelected || hasError ? 4 : 0);
      ctx.beginPath();
      ctx.moveTo(sx(pts[0][0]), sy(pts[0][1]));
      for (let i = 1; i < pts.length; i++) ctx.lineTo(sx(pts[i][0]), sy(pts[i][1]));
      ctx.stroke();

      // Inner asphalt (tinted crimson when road has BRTS bus-only lanes)
      const hasBusLane =
        (r.bus_only_lanes_forward?.length ?? 0) > 0 ||
        (r.bus_only_lanes_backward?.length ?? 0) > 0;
      ctx.strokeStyle = hasBusLane ? '#451219' : '#1e293b';
      ctx.lineWidth = Math.max(2, roadWpx - 2);
      ctx.stroke();

      if (hasBusLane) {
        ctx.save();
        ctx.strokeStyle = 'rgba(239, 68, 68, 0.65)';
        ctx.lineWidth = Math.max(2, project.settings.lane_width_m * camera.zoom * 0.45);
        ctx.setLineDash([8, 6]);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.restore();
      }

      // Median divider strip (when median_width_m > 0) or yellow/dashed centreline
      if (r.lanes_back > 0 && medianW > 0) {
        const medPx = Math.max(2, medianW * camera.zoom);
        ctx.strokeStyle = '#14532d';
        ctx.lineWidth = medPx;
        ctx.stroke();
        ctx.strokeStyle = '#facc15';
        ctx.lineWidth = 1;
        ctx.stroke();
      } else {
        ctx.strokeStyle = r.lanes_back > 0 ? '#facc15' : '#38bdf8';
        ctx.lineWidth = Math.max(1, 1.5);
        if (r.lanes_back === 0) ctx.setLineDash([6, 6]);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // U-turn markers along the road
      const totalRoadLen = polylineLength(pts);
      if (camera.zoom >= 0.35 && totalRoadLen >= 10) {
        const [mx, my] = pointAtDistance(pts, totalRoadLen / 2);
        const msx = sx(mx);
        const msy = sy(my) - Math.max(12, roadWpx / 2 + 10);
        const lenLabel = `${Math.round(totalRoadLen)} m`;
        ctx.save();
        ctx.font = '600 10px JetBrains Mono, ui-monospace, monospace';
        const tw = ctx.measureText(lenLabel).width + 8;
        ctx.fillStyle = isSelected ? 'rgba(14, 116, 144, 0.88)' : 'rgba(15, 23, 42, 0.78)';
        ctx.strokeStyle = isSelected ? '#38bdf8' : 'rgba(100, 116, 139, 0.45)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(msx - tw / 2, msy - 7, tw, 14, 4);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = isSelected ? '#e0f2fe' : '#cbd5e1';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(lenLabel, msx, msy);
        ctx.restore();
      }
      for (const ut of r.uturns ?? []) {
        const posM = ut.position_m ?? totalRoadLen / 2;
        const [ux, uy] = pointAtDistance(pts, posM);
        const usx = sx(ux);
        const usy = sy(uy);
        ctx.fillStyle = '#0f172a';
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(usx, usy, 9, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        const arrow = ut.direction === 'both' ? '⇄' : ut.direction === 'forward' ? '↺' : '↻';
        ctx.font = '700 10px Inter, system-ui, sans-serif';
        ctx.fillStyle = '#fbbf24';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(arrow, usx, usy);
      }

      // Transit stop markers along the road
      for (const st of project.stops ?? []) {
        if (st.road !== r.id) continue;
        const posM =
          st.direction === 'forward'
            ? st.position_m
            : Math.max(0, totalRoadLen - st.position_m);
        const [stx, sty] = pointAtDistance(pts, posM);
        const ssx = sx(stx);
        const ssy = sy(sty);
        const busSet = new Set(
          st.direction === 'forward'
            ? r.bus_only_lanes_forward ?? []
            : r.bus_only_lanes_backward ?? []
        );
        const isBusOnlyStop = busSet.has(st.lane);
        ctx.fillStyle = '#0f172a';
        ctx.strokeStyle = isBusOnlyStop ? '#10b981' : '#facc15';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.roundRect(ssx - 9, ssy - 9, 18, 18, 4);
        ctx.fill();
        ctx.stroke();
        ctx.font = '800 10px Inter, system-ui, sans-serif';
        ctx.fillStyle = isBusOnlyStop ? '#34d399' : '#fde047';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('B', ssx, ssy);
      }

      // Mid-block pedestrian zebra crossing markers along the road
      for (const cx of r.crossings ?? []) {
        const posM = Math.max(5, Math.min(totalRoadLen - 5, cx.position_m));
        const [cxX, cxY] = pointAtDistance(pts, posM);
        const [cxX2, cxY2] = pointAtDistance(pts, Math.min(totalRoadLen, posM + 1));
        const hdg = Math.atan2(-(cxY2 - cxY), cxX2 - cxX);
        const csx = sx(cxX);
        const csy = sy(cxY);
        const stripeLenPx = Math.max(6, cx.width_m * camera.zoom);
        const spanPx = Math.max(10, roadWpx);
        const nStripes = Math.max(4, Math.min(10, Math.round(spanPx / 4)));
        const step = spanPx / nStripes;
        ctx.save();
        ctx.translate(csx, csy);
        ctx.rotate(hdg);
        ctx.fillStyle = 'rgba(248, 250, 252, 0.92)';
        for (let i = 0; i < nStripes; i++) {
          ctx.fillRect(-stripeLenPx / 2, -spanPx / 2 + i * step + step * 0.2, stripeLenPx, step * 0.55);
        }
        ctx.restore();
      }

      // Obstacle markers along the road
      for (const obs of project.obstacles) {
        if (obs.road !== r.id) continue;
        const posM =
          obs.kind === 'blockage' && obs.position_m != null
            ? obs.direction === 'forward'
              ? obs.position_m
              : Math.max(0, totalRoadLen - obs.position_m)
            : totalRoadLen / 2;
        const [ox, oy] = pointAtDistance(pts, posM);
        const osx = sx(ox);
        const osy = sy(oy);

        ctx.fillStyle = '#f97316';
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.75;
        ctx.beginPath();
        ctx.roundRect(osx - 8, osy - 8, 16, 16, 4);
        ctx.fill();
        ctx.stroke();

        ctx.font = '800 10px Inter, system-ui, sans-serif';
        ctx.fillStyle = '#0f172a';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('!', osx, osy + 0.5);
      }

      // Midpoint label (name + lanes + length)
      const midSeg = Math.floor((pts.length - 1) / 2);
      const mx = (pts[midSeg][0] + pts[midSeg + 1][0]) / 2;
      const my = (pts[midSeg][1] + pts[midSeg + 1][1]) / 2;
      const lenM = Math.round(polylineLength(pts));
      if (camera.zoom >= 0.7) {
        const label = `${r.name || r.id} (${r.lanes}${r.lanes_back > 0 ? `+${r.lanes_back}` : '→'}L · ${lenM}m)`;
        ctx.font = '600 11px Inter, system-ui, sans-serif';
        const tw = ctx.measureText(label).width;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.82)';
        ctx.beginPath();
        ctx.roundRect(sx(mx) - tw / 2 - 5, sy(my) - 18, tw + 10, 16, 4);
        ctx.fill();
        ctx.fillStyle = isSelected ? '#38bdf8' : '#cbd5e1';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, sx(mx), sy(my) - 10);
      }

      // Shape point handles
      for (let idx = 0; idx < r.points.length; idx++) {
        const [px, py] = r.points[idx];
        const ptSelected = selection?.kind === 'shape_point' && selection.roadId === r.id && selection.index === idx;
        ctx.fillStyle = ptSelected ? '#38bdf8' : '#f8fafc';
        ctx.strokeStyle = '#0f172a';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(sx(px), sy(py), ptSelected ? 6 : 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }

    // 4. Rubber-band preview while drawing a road
    if (tool === 'road' && roadStartJunctionId) {
      const startJ = junctionsById.get(roadStartJunctionId);
      if (startJ) {
        const hoverJ = hoveredJunctionId ? junctionsById.get(hoveredJunctionId) : null;
        const tx = hoverJ ? hoverJ.x : snapCoord(cursorWorld.x);
        const ty = hoverJ ? hoverJ.y : snapCoord(cursorWorld.y);
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 2.5;
        ctx.setLineDash([7, 5]);
        ctx.beginPath();
        ctx.moveTo(sx(startJ.x), sy(startJ.y));
        ctx.lineTo(sx(tx), sy(ty));
        ctx.stroke();
        ctx.setLineDash([]);

        const liveLen = Math.round(Math.hypot(tx - startJ.x, ty - startJ.y));
        const lx = sx((startJ.x + tx) / 2);
        const ly = sy((startJ.y + ty) / 2) - 14;
        ctx.font = '700 12px monospace';
        ctx.fillStyle = '#38bdf8';
        ctx.textAlign = 'center';
        ctx.fillText(`${liveLen} m`, lx, ly);
      }
    }

    // 4b. Live Signal Phase approach highlight overlay (when hovering/inspecting a phase)
    if (selection?.kind === 'junction' && previewPhaseIdx !== null) {
      const selJ = junctionsById.get(selection.id);
      const selPlan = project.signals.find((s) => s.junction === selection.id);
      const phase = selPlan?.phases[previewPhaseIdx];
      if (selJ && selJ.type === 'traffic_light' && phase) {
        const greenSet = new Set(phase.approaches);
        const freeSet = new Set(selPlan.free_turn_approaches ?? []);
        const incoming = getIncomingApproaches(selJ.id, project.roads, junctionsById);
        for (const inc of incoming) {
          const poly = getRoadPolyline(inc.road, junctionsById);
          if (poly.length < 2) continue;
          const isGreen = greenSet.has(inc.road.id);
          const isFreeTurn = freeSet.has(inc.road.id);
          // Highlight the portion of the incoming road approaching the junction
          const drawPts = inc.road.to === selJ.id ? poly : [...poly].reverse();
          ctx.save();
          ctx.strokeStyle = isGreen
            ? 'rgba(16, 185, 129, 0.85)'
            : isFreeTurn
            ? 'rgba(250, 204, 21, 0.7)'
            : 'rgba(244, 63, 94, 0.78)';
          ctx.lineWidth = Math.max(5, 7 * camera.zoom);
          ctx.lineCap = 'round';
          ctx.lineJoin = 'round';
          ctx.beginPath();
          drawPts.forEach(([wx, wy], i) => {
            if (i === 0) ctx.moveTo(sx(wx), sy(wy));
            else ctx.lineTo(sx(wx), sy(wy));
          });
          ctx.stroke();
          ctx.restore();
        }
      }
    }

    // 5. Junction nodes
    for (const j of project.junctions) {
      const cx = sx(j.x);
      const cy = sy(j.y);
      const isSelected = selection?.kind === 'junction' && selection.id === j.id;
      const isRoadStart = roadStartJunctionId === j.id;
      const isHovered = hoveredJunctionId === j.id;
      const hasError = errorElementIds.has(j.id);
      const radius = isSelected || isRoadStart ? 10 : isHovered ? 9 : 7.5;

      if (hasError) {
        ctx.strokeStyle = '#f43f5e';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(cx, cy, radius + 5, 0, Math.PI * 2);
        ctx.stroke();
      }

      ctx.fillStyle =
        j.type === 'traffic_light'
          ? '#f59e0b'
          : j.type === 'allway_stop'
          ? '#ef4444'
          : j.type === 'zipper'
          ? '#14b8a6'
          : '#38bdf8';
      ctx.strokeStyle = isSelected || isRoadStart ? '#ffffff' : '#0f172a';
      ctx.lineWidth = isSelected || isRoadStart ? 3 : 2;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Mini traffic-light housing badge for signalised junctions
      if (j.type === 'traffic_light') {
        const bx = cx + radius + 5;
        const by = cy - 11;
        ctx.fillStyle = '#0f172a';
        ctx.strokeStyle = '#475569';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.roundRect(bx, by, 9, 22, 3);
        ctx.fill();
        ctx.stroke();
        const dots: [number, string][] = [
          [by + 4.5, '#ef4444'],
          [by + 11, '#f59e0b'],
          [by + 17.5, '#10b981'],
        ];
        for (const [dy, col] of dots) {
          ctx.fillStyle = col;
          ctx.beginPath();
          ctx.arc(bx + 4.5, dy, 2.2, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // Label
      const tag = j.label && j.label !== j.id ? `${j.id} · ${j.label}` : j.id;
      ctx.font = '700 11px Inter, system-ui, sans-serif';
      ctx.fillStyle = '#f8fafc';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.fillText(tag, cx, cy + radius + 4);
    }

    ctx.restore();
  }, [
    project,
    junctionsById,
    camera,
    canvasSize,
    selection,
    tool,
    roadStartJunctionId,
    hoveredJunctionId,
    previewPhaseIdx,
    cursorWorld,
    errorElementIds,
    showCompiledPreview,
    previewGeometry,
    screenToWorld,
    snapCoord,
  ]);

  const selectedJunction =
    selection?.kind === 'junction' ? junctionsById.get(selection.id) ?? null : null;
  const selectedRoad =
    selection?.kind === 'road'
      ? project.roads.find((r) => r.id === selection.id) ?? null
      : selection?.kind === 'shape_point'
      ? project.roads.find((r) => r.id === selection.roadId) ?? null
      : null;

  const selectedLandmark =
    selection?.kind === 'landmark'
      ? (project.landmarks ?? []).find((lm) => lm.id === selection.id) ?? null
      : null;

  const selectedSignalPlan = useMemo(() => {
    if (!selectedJunction || selectedJunction.type !== 'traffic_light') return null;
    return project.signals.find((s) => s.junction === selectedJunction.id) ?? null;
  }, [project.signals, selectedJunction]);

  const upsertSignalPlan = useCallback(
    (junctionId: string, updater: (prevPlan: SignalPlanDef | null) => SignalPlanDef | null) => {
      commitProject((prev) => {
        const existing = prev.signals.find((s) => s.junction === junctionId) ?? null;
        const nextPlan = updater(existing);
        const others = prev.signals.filter((s) => s.junction !== junctionId);
        return {
          ...prev,
          signals: nextPlan ? [...others, nextPlan] : others,
        };
      });
    },
    [commitProject]
  );

  const resizeRoadLength = useCallback(
    (road: RoadDef, targetLengthM: number) => {
      const fromJ = junctionsById.get(road.from);
      const toJ = junctionsById.get(road.to);
      if (!fromJ || !toJ) return;
      const currentLen = polylineLength(getRoadPolyline(road, junctionsById));
      if (currentLen < 1e-3 || Math.abs(targetLengthM - currentLen) < 0.5) return;

      const scale = targetLengthM / currentLen;
      const round1 = (v: number) => Math.round(v * 10) / 10;
      const newToX = round1(fromJ.x + (toJ.x - fromJ.x) * scale);
      const newToY = round1(fromJ.y + (toJ.y - fromJ.y) * scale);
      const dx = round1(newToX - toJ.x);
      const dy = round1(newToY - toJ.y);

      const scaledPoints: BendPoint[] = road.points.map((pt): BendPoint => {
        const nx = round1(fromJ.x + (pt[0] - fromJ.x) * scale);
        const ny = round1(fromJ.y + (pt[1] - fromJ.y) * scale);
        return pt[2] !== undefined ? [nx, ny, pt[2]] : [nx, ny];
      });

      // Find downstream connected component starting at road.to without crossing `road`.
      // If it doesn't loop back to road.from, shift the whole downstream branch by (dx, dy)
      // so other road lengths stay preserved.
      const downstream = new Set<string>([road.to]);
      const queue: string[] = [road.to];
      let reachesFrom = false;
      while (queue.length > 0) {
        const cur = queue.shift()!;
        for (const r of project.roads) {
          if (r.id === road.id) continue;
          const nxt = r.from === cur ? r.to : r.to === cur ? r.from : null;
          if (!nxt) continue;
          if (nxt === road.from) {
            reachesFrom = true;
            break;
          }
          if (!downstream.has(nxt)) {
            downstream.add(nxt);
            queue.push(nxt);
          }
        }
        if (reachesFrom) break;
      }

      const movedJunctions = reachesFrom ? new Set<string>([road.to]) : downstream;

      commitProject((prev) => ({
        ...prev,
        junctions: prev.junctions.map((j) =>
          movedJunctions.has(j.id)
            ? { ...j, x: round1(j.x + dx), y: round1(j.y + dy) }
            : j
        ),
        roads: prev.roads.map((r) => {
          if (r.id === road.id) {
            return { ...r, points: scaledPoints };
          }
          if (
            !reachesFrom &&
            movedJunctions.has(r.from) &&
            movedJunctions.has(r.to) &&
            r.points.length > 0
          ) {
            return {
              ...r,
              points: r.points.map((pt): BendPoint => {
                const nx = round1(pt[0] + dx);
                const ny = round1(pt[1] + dy);
                return pt[2] !== undefined ? [nx, ny, pt[2]] : [nx, ny];
              }),
            };
          }
          return r;
        }),
      }));
      setStatusMessage(`Resized road '${road.id}' to ${Math.round(targetLengthM)} m.`);
    },
    [junctionsById, project.roads, commitProject]
  );

  const splitRoadWithSignal = useCallback(
    (road: RoadDef) => {
      const poly = getRoadPolyline(road, junctionsById);
      const totalLen = polylineLength(poly);
      if (totalLen < 20) {
        setStatusMessage('Road must be at least 20m long to insert a traffic signal.');
        return;
      }
      const midDist = totalLen / 2;
      const [rawMx, rawMy] = pointAtDistance(poly, midDist);
      const mx = snapCoord(rawMx);
      const my = snapCoord(rawMy);

      const existingJIds = new Set(project.junctions.map((j) => j.id));
      const newJId = nextUniqueId('S', existingJIds);

      const existingRIds = new Set(project.roads.map((r) => r.id));
      existingRIds.delete(road.id);
      const rAId = nextUniqueId(`${road.id}_a`, existingRIds);
      existingRIds.add(rAId);
      const rBId = nextUniqueId(`${road.id}_b`, existingRIds);

      // Partition any bend points between first half and second half based on distance along polyline
      const ptsA: BendPoint[] = [];
      const ptsB: BendPoint[] = [];
      const startJ = junctionsById.get(road.from);
      if (startJ && road.points.length > 0) {
        let cum = 0;
        let prevX = startJ.x;
        let prevY = startJ.y;
        for (const bp of road.points) {
          cum += Math.hypot(bp[0] - prevX, bp[1] - prevY);
          prevX = bp[0];
          prevY = bp[1];
          if (cum < midDist) ptsA.push(bp);
          else ptsB.push(bp);
        }
      }

      const newJunction: JunctionDef = {
        id: newJId,
        x: mx,
        y: my,
        type: 'traffic_light',
        label: `Signal ${newJId}`,
      };

      const roadA: RoadDef = {
        id: rAId,
        from: road.from,
        to: newJId,
        lanes: road.lanes,
        lanes_back: road.lanes_back,
        speed_kmh: road.speed_kmh,
        median_width_m: road.median_width_m,
        points: ptsA,
        uturns: [],
        name: road.name ? `${road.name} (A)` : null,
      };
      const roadB: RoadDef = {
        id: rBId,
        from: newJId,
        to: road.to,
        lanes: road.lanes,
        lanes_back: road.lanes_back,
        speed_kmh: road.speed_kmh,
        median_width_m: road.median_width_m,
        points: ptsB,
        uturns: [],
        name: road.name ? `${road.name} (B)` : null,
      };

      commitProject((prev) => {
        const nextRoads = prev.roads.flatMap((r) => (r.id === road.id ? [roadA, roadB] : [r]));
        // Update any existing signal plans at road.from or road.to that referenced road.id
        const nextSignals = prev.signals.map((sig) => {
          const replacement =
            sig.junction === road.from ? rAId : sig.junction === road.to ? rBId : null;
          if (!replacement) return sig;
          return {
            ...sig,
            free_turn_approaches: (sig.free_turn_approaches ?? []).map((rid) =>
              rid === road.id ? replacement : rid
            ),
            phases: sig.phases.map((p) => ({
              ...p,
              approaches: p.approaches.map((rid) => (rid === road.id ? replacement : rid)),
            })),
          };
        });
        // Re-map obstacles on the split road to the appropriate half
        const nextObstacles = prev.obstacles.map((obs) => {
          if (obs.road !== road.id) return obs;
          const pos = obs.position_m ?? 0;
          if (obs.direction === 'forward') {
            return pos < midDist
              ? { ...obs, road: rAId }
              : { ...obs, road: rBId, position_m: Math.max(0, Math.round(pos - midDist)) };
          }
          return pos < midDist
            ? { ...obs, road: rBId }
            : { ...obs, road: rAId, position_m: Math.max(0, Math.round(pos - midDist)) };
        });
        // Re-map stops on the split road to the appropriate half
        const nextStops = (prev.stops ?? []).map((st) => {
          if (st.road !== road.id) return st;
          const pos = st.position_m ?? 0;
          if (st.direction === 'forward') {
            return pos < midDist
              ? { ...st, road: rAId }
              : { ...st, road: rBId, position_m: Math.max(0, Math.round(pos - midDist)) };
          }
          return pos < midDist
            ? { ...st, road: rBId }
            : { ...st, road: rAId, position_m: Math.max(0, Math.round(pos - midDist)) };
        });

        // Create a ready-to-edit static signal plan for the newly inserted traffic light
        const newSignalApproaches: string[] = [];
        if (roadA.lanes >= 1) newSignalApproaches.push(rAId);
        if (roadB.lanes_back >= 1) newSignalApproaches.push(rBId);
        const newSignalPlan: SignalPlanDef = {
          junction: newJId,
          controller: 'static',
          amber_s: 3,
          all_red_s: 2,
          offset_s: 0,
          max_gap_s: 3,
          free_turn_approaches: [],
          phases: newSignalApproaches.map((rid, idx) => ({
            approaches: [rid],
            green_s: 25,
            name: `Phase ${idx + 1}`,
          })),
        };

        return {
          ...prev,
          junctions: [...prev.junctions, newJunction],
          roads: nextRoads,
          signals: newSignalApproaches.length > 0 ? [...nextSignals, newSignalPlan] : nextSignals,
          obstacles: nextObstacles,
          stops: nextStops,
        };
      });

      setSelection({ kind: 'junction', id: newJId });
      setStatusMessage(`Inserted traffic signal '${newJId}' on road '${road.id}'.`);
    },
    [project.junctions, project.roads, junctionsById, snapCoord, commitProject]
  );

  const scaleBar = computeNiceScaleMeters(camera.zoom);

  return (
    <div className="ne-root">
      {/* Top Toolbar */}
      <header className="ne-header">
        <div className="ne-header-group">
          <button onClick={onBackToSimulator} className="ne-btn">
            <ArrowLeft size={14} />
            Simulator
          </button>

          <div className="ne-divider" />

          <select
            value={records.some((r) => r.id === project.id) ? project.id : '__draft__'}
            onChange={(e) => {
              if (e.target.value !== '__draft__') loadNetworkById(e.target.value);
            }}
            className="ne-select"
            title="Open saved or example network"
          >
            {!records.some((r) => r.id === project.id) && (
              <option value="__draft__">{project.name} (unsaved draft)</option>
            )}
            {records.map((rec) => (
              <option key={rec.id} value={rec.id}>
                {rec.name} {rec.read_only ? '(Example)' : ''}
              </option>
            ))}
          </select>

          <button onClick={handleNewNetwork} className="ne-btn" title="Create new blank network">
            <FilePlus2 size={14} />
            New
          </button>

          <button
            onClick={handleDuplicateNetwork}
            className="ne-btn"
            title="Duplicate the current network as a new editable copy"
          >
            <Copy size={14} />
            Duplicate
          </button>

          <button
            onClick={() => fileInputRef.current?.click()}
            className="ne-btn"
            title="Import network.json from disk"
          >
            <Upload size={14} />
            Import
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            onChange={handleImportJson}
            style={{ display: 'none' }}
          />

          <button onClick={handleExportJson} className="ne-btn" title="Export network.json">
            <Download size={14} />
            Export
          </button>

          {isDirty && <span className="ne-badge-dirty">Unsaved</span>}
        </div>

        <div className="ne-header-group">
          <button
            onClick={handleUndo}
            disabled={historyPast.length === 0}
            className="ne-btn ne-btn-icon"
            title="Undo (Cmd/Ctrl+Z)"
          >
            <Undo2 size={14} />
          </button>
          <button
            onClick={handleRedo}
            disabled={historyFuture.length === 0}
            className="ne-btn ne-btn-icon"
            title="Redo (Cmd/Ctrl+Shift+Z)"
          >
            <Redo2 size={14} />
          </button>

          <button
            onClick={() => setSnapToGrid((s) => !s)}
            className={`ne-btn ${snapToGrid ? 'ne-btn-active-sky' : ''}`}
            title="Toggle 10m grid snapping"
          >
            <Magnet size={14} />
            Snap 10m
          </button>

          <button
            onClick={handleTogglePreview}
            disabled={busyAction !== null}
            className={`ne-btn ${showCompiledPreview ? 'ne-btn-active-emerald' : ''}`}
            title="Overlay compiled SUMO netconvert geometry"
          >
            <Layers size={14} />
            Preview
          </button>

          <button onClick={handleValidate} disabled={busyAction !== null} className="ne-btn">
            <CheckCircle2 size={14} color="#38bdf8" />
            {busyAction === 'validate' ? 'Checking...' : 'Validate'}
          </button>

          <button onClick={() => handleSave(false)} disabled={busyAction !== null} className="ne-btn">
            <Save size={14} />
            {busyAction === 'save' ? 'Saving...' : 'Save'}
          </button>

          <button
            onClick={() => handleSave(true)}
            disabled={busyAction !== null}
            className="ne-btn ne-btn-primary"
          >
            <Play size={14} fill="currentColor" />
            {busyAction === 'run' ? 'Compiling...' : 'Save & Run'}
          </button>
        </div>
      </header>

      {/* Main 3-Pane Workspace */}
      <div className="ne-workspace">
        {/* Left Tool Rail */}
        <aside className="ne-tool-rail">
          {(
            [
              { id: 'select', icon: MousePointer2, label: 'Select / Move (V)' },
              { id: 'junction', icon: PlusCircle, label: 'Add Junction (J)' },
              { id: 'road', icon: Spline, label: 'Draw Road (R)' },
              { id: 'shape_point', icon: Waypoints, label: 'Add Bend Point (P)' },
              { id: 'landmark', icon: Square, label: 'Add Landmark Box (L)' },
              { id: 'delete', icon: Trash2, label: 'Delete Element (X)' },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const active = tool === item.id;
            return (
              <button
                key={item.id}
                onClick={() => {
                  setTool(item.id);
                  setRoadStartJunctionId(null);
                }}
                title={item.label}
                className={`ne-tool-btn ${active ? 'ne-tool-btn-active' : ''}`}
              >
                <Icon size={16} />
              </button>
            );
          })}

          <div className="ne-tool-spacer" />

          <button
            onClick={() => setCamera((c) => ({ ...c, zoom: Math.min(10, c.zoom * 1.25) }))}
            title="Zoom In"
            className="ne-tool-btn"
          >
            <ZoomIn size={16} />
          </button>
          <button
            onClick={() => setCamera((c) => ({ ...c, zoom: Math.max(0.25, c.zoom / 1.25) }))}
            title="Zoom Out"
            className="ne-tool-btn"
          >
            <ZoomOut size={16} />
          </button>
          <button
            onClick={() => fitToNetwork(project)}
            title="Fit Network to View"
            className="ne-tool-btn"
          >
            <Maximize2 size={16} />
          </button>
        </aside>

        {/* Center Canvas */}
        <div ref={containerRef} className="ne-canvas-wrap">
          <canvas
            ref={canvasRef}
            onMouseDown={handleMouseDown}
            onMouseMove={handleMouseMove}
            onMouseUp={handleMouseUp}
            onMouseLeave={handleMouseUp}
            onWheel={handleWheel}
            onContextMenu={(e) => e.preventDefault()}
            className="ne-canvas"
            style={{
              cursor:
                tool === 'select' ? 'default' : tool === 'delete' ? 'not-allowed' : 'crosshair',
            }}
          />

          {/* Top-left Mode Hint */}
          <div className="ne-overlay-hint">
            {tool === 'select' &&
              'Click to select · Drag junctions or bend points · Drag background or right-drag to pan'}
            {tool === 'junction' && 'Click anywhere on the grid to place a new junction'}
            {tool === 'road' &&
              (roadStartJunctionId
                ? `Drawing from '${roadStartJunctionId}' — click a second junction (Esc to cancel)`
                : 'Click a starting junction to draw a road')}
            {tool === 'shape_point' && 'Click on any road segment to insert a curve/bend point'}
            {tool === 'landmark' && 'Click anywhere on the map to place a rectangular landmark box'}
            {tool === 'delete' && 'Click any junction, road, bend point, or landmark to delete it'}
          </div>

          {/* Top-center Simulation Title Preview */}
          {project.title && (
            <div
              style={{
                pointerEvents: 'none',
                position: 'absolute',
                top: '12px',
                left: '50%',
                transform: 'translateX(-50%)',
                padding: '5px 16px',
                borderRadius: '9px',
                backgroundColor: 'rgba(15, 23, 42, 0.9)',
                border: '1px solid rgba(56, 189, 248, 0.4)',
                color: '#f8fafc',
                fontSize: '13px',
                fontWeight: 700,
                maxWidth: '50%',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {project.title}
            </div>
          )}

          {/* Bottom-left Scale Bar & Coordinates */}
          <div className="ne-scale-bar">
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <div
                className="ne-scale-line"
                style={{ width: `${Math.round(scaleBar.pixels)}px` }}
              />
              <span>{scaleBar.meters} m</span>
            </div>
            <span style={{ color: '#475569' }}>|</span>
            <span>
              x: {cursorWorld.x.toFixed(1)}m, y: {cursorWorld.y.toFixed(1)}m
            </span>
          </div>

          {/* Status Toast */}
          {statusMessage && <div className="ne-toast">{statusMessage}</div>}
        </div>

        {/* Right Property Inspector & Validation Drawer */}
        <aside className="ne-inspector">
          <div className="ne-inspector-body">
            {selectedJunction ? (
              <>
                <div className="ne-section-head">
                  <span className="ne-section-title">Junction · {selectedJunction.id}</span>
                  <button
                    onClick={() => deleteElement({ kind: 'junction', id: selectedJunction.id })}
                    className="ne-link-btn ne-link-rose"
                  >
                    <Trash2 size={13} />
                    Delete
                  </button>
                </div>

                <label className="ne-field">
                  <span className="ne-field-label">Label</span>
                  <input
                    type="text"
                    value={selectedJunction.label ?? ''}
                    onChange={(e) => {
                      const val = e.target.value;
                      commitProject((prev) => ({
                        ...prev,
                        junctions: prev.junctions.map((j) =>
                          j.id === selectedJunction.id ? { ...j, label: val || null } : j
                        ),
                      }));
                    }}
                    className="ne-input ne-input-full"
                  />
                </label>

                <label className="ne-field">
                  <span className="ne-field-label">Junction Type</span>
                  <select
                    value={selectedJunction.type}
                    onChange={(e) => {
                      const nextType = e.target.value as JunctionType;
                      setPreviewPhaseIdx(null);
                      commitProject((prev) => ({
                        ...prev,
                        junctions: prev.junctions.map((j) =>
                          j.id === selectedJunction.id ? { ...j, type: nextType } : j
                        ),
                        signals:
                          nextType === 'traffic_light'
                            ? prev.signals
                            : prev.signals.filter((s) => s.junction !== selectedJunction.id),
                      }));
                    }}
                    className="ne-select ne-select-full"
                  >
                    <option value="priority">Priority (Unsignalised)</option>
                    <option value="zipper">Zipper Merge (Fair Alternating)</option>
                    <option value="traffic_light">Traffic Light (Signalised)</option>
                    <option value="right_before_left">Right Before Left</option>
                    <option value="allway_stop">All-Way Stop</option>
                  </select>
                </label>

                <div className="ne-grid-2">
                  <label className="ne-field">
                    <span className="ne-field-label">X (m)</span>
                    <NumericInput
                      value={selectedJunction.x}
                      onCommit={(x) => {
                        commitProject((prev) => ({
                          ...prev,
                          junctions: prev.junctions.map((j) =>
                            j.id === selectedJunction.id ? { ...j, x } : j
                          ),
                        }));
                      }}
                      className="ne-input ne-input-full ne-mono"
                    />
                  </label>
                  <label className="ne-field">
                    <span className="ne-field-label">Y (m)</span>
                    <NumericInput
                      value={selectedJunction.y}
                      onCommit={(y) => {
                        commitProject((prev) => ({
                          ...prev,
                          junctions: prev.junctions.map((j) =>
                            j.id === selectedJunction.id ? { ...j, y } : j
                          ),
                        }));
                      }}
                      className="ne-input ne-input-full ne-mono"
                    />
                  </label>
                </div>

                {/* Traffic Signal Plan Configuration */}
                {selectedJunction.type === 'traffic_light' && (() => {
                  const incoming = getIncomingApproaches(
                    selectedJunction.id,
                    project.roads,
                    junctionsById
                  );
                  const controller: SignalControllerType = selectedSignalPlan
                    ? (selectedSignalPlan.controller ?? 'static')
                    : 'auto';
                  const isAdaptive = controller === 'actuated' || controller === 'delay_based';
                  const phases = selectedSignalPlan?.phases ?? [];
                  const amberS = selectedSignalPlan?.amber_s ?? 3;
                  const allRedS = selectedSignalPlan?.all_red_s ?? 2;
                  const offsetS = selectedSignalPlan?.offset_s ?? 0;
                  const maxGapS = selectedSignalPlan?.max_gap_s ?? 3;
                  const freeTurns = selectedSignalPlan?.free_turn_approaches ?? [];
                  const totalCycleS = phases.reduce(
                    (acc, p) => acc + p.green_s + amberS + allRedS,
                    0
                  );
                  const freeTurnLabel =
                    project.settings.drive_side === 'left'
                      ? 'Free Left (yield on red)'
                      : 'Free Right (yield on red)';

                  const ensureCustomPlan = (
                    nextCtrl: SignalControllerType,
                    prevPlan: SignalPlanDef | null
                  ): SignalPlanDef => {
                    const basePhases =
                      prevPlan && prevPlan.phases.length > 0
                        ? prevPlan.phases
                        : buildDefaultSignalPhases(
                            selectedJunction.id,
                            project.roads,
                            junctionsById
                          );
                    return {
                      junction: selectedJunction.id,
                      controller: nextCtrl,
                      amber_s: prevPlan?.amber_s ?? 3,
                      all_red_s: prevPlan?.all_red_s ?? 2,
                      offset_s: prevPlan?.offset_s ?? 0,
                      max_gap_s: prevPlan?.max_gap_s ?? 3,
                      free_turn_approaches: prevPlan?.free_turn_approaches ?? [],
                      phases: basePhases,
                    };
                  };

                  return (
                    <div className="ne-subtle-divider">
                      <div className="ne-section-head">
                        <span className="ne-field-label" style={{ color: '#fbbf24' }}>
                          Traffic Signal Plan
                        </span>
                        {controller !== 'auto' && incoming.length > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              const generated = buildDefaultSignalPhases(
                                selectedJunction.id,
                                project.roads,
                                junctionsById
                              );
                              upsertSignalPlan(selectedJunction.id, (prevPlan) => ({
                                ...ensureCustomPlan(controller, prevPlan),
                                phases: generated,
                              }));
                            }}
                            className="ne-link-btn ne-link-sky"
                            title="Auto-generate phases from connected roads"
                          >
                            <Sparkles size={11} />
                            Auto Phases
                          </button>
                        )}
                      </div>

                      <label className="ne-field">
                        <span className="ne-field-label">SUMO Controller Mode</span>
                        <select
                          value={controller}
                          onChange={(e) => {
                            const nextCtrl = e.target.value as SignalControllerType;
                            setPreviewPhaseIdx(null);
                            if (nextCtrl === 'auto') {
                              upsertSignalPlan(selectedJunction.id, () => null);
                            } else {
                              upsertSignalPlan(selectedJunction.id, (prevPlan) =>
                                ensureCustomPlan(nextCtrl, prevPlan)
                              );
                            }
                          }}
                          className="ne-select ne-select-full"
                        >
                          <option value="auto">Auto (SUMO Default)</option>
                          <option value="static">Fixed-Time (SUMO static)</option>
                          <option value="actuated">Actuated (SUMO gap-based)</option>
                          <option value="delay_based">Delay-Based (SUMO adaptive)</option>
                        </select>
                      </label>

                      {controller === 'auto' ? (
                        <div
                          style={{
                            padding: '8px',
                            borderRadius: '7px',
                            border: '1px solid #1e293b',
                            backgroundColor: '#0b1120',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '8px',
                          }}
                        >
                          <div style={{ fontSize: '11px', color: '#94a3b8', lineHeight: 1.4 }}>
                            SUMO automatically generates a safe multi-phase timing plan from this
                            junction&apos;s geometry.
                          </div>
                          {incoming.length >= 2 && (
                            <button
                              type="button"
                              onClick={() => {
                                upsertSignalPlan(selectedJunction.id, (prevPlan) =>
                                  ensureCustomPlan('static', prevPlan)
                                );
                              }}
                              className="ne-btn"
                              style={{ justifyContent: 'center' }}
                            >
                              <Sparkles size={12} />
                              Customize Phases
                            </button>
                          )}
                        </div>
                      ) : (
                        <>
                          {/* Global Timing Parameters */}
                          <div className="ne-grid-2">
                            <label className="ne-field">
                              <span className="ne-field-label">Amber (s)</span>
                              <NumericInput
                                min={0}
                                max={15}
                                fallback={3}
                                value={amberS}
                                onCommit={(amber_s) =>
                                  upsertSignalPlan(selectedJunction.id, (prevPlan) => ({
                                    ...ensureCustomPlan(controller, prevPlan),
                                    amber_s,
                                  }))
                                }
                                className="ne-input ne-input-full ne-mono"
                              />
                            </label>
                            <label className="ne-field">
                              <span className="ne-field-label">All-Red (s)</span>
                              <NumericInput
                                min={0}
                                max={15}
                                fallback={2}
                                value={allRedS}
                                onCommit={(all_red_s) =>
                                  upsertSignalPlan(selectedJunction.id, (prevPlan) => ({
                                    ...ensureCustomPlan(controller, prevPlan),
                                    all_red_s,
                                  }))
                                }
                                className="ne-input ne-input-full ne-mono"
                              />
                            </label>
                          </div>

                          <div className="ne-grid-2">
                            <label className="ne-field">
                              <span className="ne-field-label">Offset (s)</span>
                              <NumericInput
                                min={0}
                                max={600}
                                fallback={0}
                                value={offsetS}
                                onCommit={(offset_s) =>
                                  upsertSignalPlan(selectedJunction.id, (prevPlan) => ({
                                    ...ensureCustomPlan(controller, prevPlan),
                                    offset_s,
                                  }))
                                }
                                title="Cycle offset in seconds for green-wave coordination"
                                className="ne-input ne-input-full ne-mono"
                              />
                            </label>
                            {controller === 'actuated' && (
                              <label className="ne-field">
                                <span className="ne-field-label">Max Gap (s)</span>
                                <NumericInput
                                  min={0.5}
                                  max={30}
                                  step={0.5}
                                  fallback={3}
                                  value={maxGapS}
                                  onCommit={(max_gap_s) =>
                                    upsertSignalPlan(selectedJunction.id, (prevPlan) => ({
                                      ...ensureCustomPlan(controller, prevPlan),
                                      max_gap_s,
                                    }))
                                  }
                                  title="SUMO actuated max-gap threshold before ending green"
                                  className="ne-input ne-input-full ne-mono"
                                />
                              </label>
                            )}
                          </div>

                          {/* Visual Cycle Timeline Bar */}
                          {phases.length > 0 && totalCycleS > 0 && (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                              <div className="ne-section-head">
                                <span className="ne-field-label">Cycle Timeline</span>
                                <span
                                  className="ne-mono"
                                  style={{ fontSize: '10px', color: '#94a3b8' }}
                                >
                                  {Math.round(totalCycleS)}s total
                                  {isAdaptive ? ' (nominal)' : ''}
                                </span>
                              </div>
                              <div
                                style={{
                                  display: 'flex',
                                  height: '10px',
                                  borderRadius: '5px',
                                  overflow: 'hidden',
                                  backgroundColor: '#0b1120',
                                  border: '1px solid #1e293b',
                                }}
                              >
                                {phases.map((p, idx) => (
                                  <React.Fragment key={idx}>
                                    <div
                                      style={{
                                        width: `${(p.green_s / totalCycleS) * 100}%`,
                                        backgroundColor:
                                          previewPhaseIdx === idx ? '#34d399' : '#10b981',
                                      }}
                                      title={`Phase ${idx + 1} Green: ${p.green_s}s`}
                                    />
                                    {amberS > 0 && (
                                      <div
                                        style={{
                                          width: `${(amberS / totalCycleS) * 100}%`,
                                          backgroundColor: '#f59e0b',
                                        }}
                                        title={`Amber: ${amberS}s`}
                                      />
                                    )}
                                    {allRedS > 0 && (
                                      <div
                                        style={{
                                          width: `${(allRedS / totalCycleS) * 100}%`,
                                          backgroundColor: '#ef4444',
                                        }}
                                        title={`All-Red: ${allRedS}s`}
                                      />
                                    )}
                                  </React.Fragment>
                                ))}
                              </div>
                            </div>
                          )}

                          {/* Free-Turn Toggles */}
                          {incoming.length > 0 && (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                              <span className="ne-field-label">{freeTurnLabel}</span>
                              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                                {incoming.map((inc) => {
                                  const active = freeTurns.includes(inc.road.id);
                                  return (
                                    <button
                                      key={inc.road.id}
                                      type="button"
                                      onClick={() => {
                                        const nextFree = active
                                          ? freeTurns.filter((id) => id !== inc.road.id)
                                          : [...freeTurns, inc.road.id];
                                        upsertSignalPlan(selectedJunction.id, (prevPlan) => ({
                                          ...ensureCustomPlan(controller, prevPlan),
                                          free_turn_approaches: nextFree,
                                        }));
                                      }}
                                      style={{
                                        fontSize: '10px',
                                        padding: '3px 7px',
                                        borderRadius: '5px',
                                        border: active
                                          ? '1px solid #facc15'
                                          : '1px solid #334155',
                                        backgroundColor: active
                                          ? 'rgba(250, 204, 21, 0.16)'
                                          : '#0b1120',
                                        color: active ? '#fde047' : '#94a3b8',
                                        cursor: 'pointer',
                                      }}
                                      title={`Allow yield free turn from ${inc.label}`}
                                    >
                                      {inc.road.id} ({inc.otherJunctionId}→)
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          )}

                          {/* Phase Cards */}
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                            <div className="ne-section-head">
                              <span className="ne-field-label">
                                Phases ({phases.length}) · hover to preview
                              </span>
                              <button
                                type="button"
                                onClick={() => {
                                  const fallbackRoad = incoming[0]?.road.id;
                                  const newPhase: SignalPhaseDef = {
                                    approaches: fallbackRoad ? [fallbackRoad] : [],
                                    green_s: 25,
                                    name: `Phase ${phases.length + 1}`,
                                  };
                                  upsertSignalPlan(selectedJunction.id, (prevPlan) => {
                                    const base = ensureCustomPlan(controller, prevPlan);
                                    return { ...base, phases: [...base.phases, newPhase] };
                                  });
                                }}
                                className="ne-link-btn ne-link-sky"
                              >
                                <Plus size={12} />
                                Add Phase
                              </button>
                            </div>

                            {phases.map((phase, pIdx) => (
                              <div
                                key={pIdx}
                                onMouseEnter={() => setPreviewPhaseIdx(pIdx)}
                                onMouseLeave={() => setPreviewPhaseIdx(null)}
                                style={{
                                  padding: '8px',
                                  borderRadius: '7px',
                                  border:
                                    previewPhaseIdx === pIdx
                                      ? '1px solid #10b981'
                                      : '1px solid #1e293b',
                                  backgroundColor: '#0b1120',
                                  display: 'flex',
                                  flexDirection: 'column',
                                  gap: '6px',
                                }}
                              >
                                <div className="ne-section-head">
                                  <span
                                    style={{
                                      fontSize: '11px',
                                      fontWeight: 600,
                                      color: '#34d399',
                                    }}
                                  >
                                    Phase #{pIdx + 1}
                                  </span>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                                    <button
                                      type="button"
                                      disabled={pIdx === 0}
                                      onClick={() => {
                                        upsertSignalPlan(selectedJunction.id, (prevPlan) => {
                                          const base = ensureCustomPlan(controller, prevPlan);
                                          if (pIdx <= 0) return base;
                                          const next = [...base.phases];
                                          [next[pIdx - 1], next[pIdx]] = [
                                            next[pIdx],
                                            next[pIdx - 1],
                                          ];
                                          return { ...base, phases: next };
                                        });
                                      }}
                                      className="ne-link-btn"
                                      style={{ opacity: pIdx === 0 ? 0.3 : 1 }}
                                      title="Move phase up"
                                    >
                                      <ChevronUp size={12} />
                                    </button>
                                    <button
                                      type="button"
                                      disabled={pIdx === phases.length - 1}
                                      onClick={() => {
                                        upsertSignalPlan(selectedJunction.id, (prevPlan) => {
                                          const base = ensureCustomPlan(controller, prevPlan);
                                          if (pIdx >= base.phases.length - 1) return base;
                                          const next = [...base.phases];
                                          [next[pIdx + 1], next[pIdx]] = [
                                            next[pIdx],
                                            next[pIdx + 1],
                                          ];
                                          return { ...base, phases: next };
                                        });
                                      }}
                                      className="ne-link-btn"
                                      style={{ opacity: pIdx === phases.length - 1 ? 0.3 : 1 }}
                                      title="Move phase down"
                                    >
                                      <ChevronDown size={12} />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setPreviewPhaseIdx(null);
                                        upsertSignalPlan(selectedJunction.id, (prevPlan) => {
                                          const base = ensureCustomPlan(controller, prevPlan);
                                          return {
                                            ...base,
                                            phases: base.phases.filter((_, i) => i !== pIdx),
                                          };
                                        });
                                      }}
                                      className="ne-link-btn ne-link-rose"
                                      title="Delete phase"
                                    >
                                      <Trash2 size={12} />
                                    </button>
                                  </div>
                                </div>

                                <div className={isAdaptive ? 'ne-grid-2' : undefined}>
                                  <label className="ne-field">
                                    <span className="ne-field-label">Green (s)</span>
                                    <NumericInput
                                      min={1}
                                      max={300}
                                      fallback={25}
                                      value={phase.green_s}
                                      onCommit={(green_s) =>
                                        upsertSignalPlan(selectedJunction.id, (prevPlan) => {
                                          const base = ensureCustomPlan(controller, prevPlan);
                                          return {
                                            ...base,
                                            phases: base.phases.map((ph, i) =>
                                              i === pIdx ? { ...ph, green_s } : ph
                                            ),
                                          };
                                        })
                                      }
                                      className="ne-input ne-input-full ne-mono"
                                    />
                                  </label>
                                  {isAdaptive && (
                                    <div className="ne-grid-2">
                                      <label className="ne-field">
                                        <span className="ne-field-label">Min (s)</span>
                                        <NumericInput
                                          min={1}
                                          max={300}
                                          fallback={Math.max(5, Math.round(phase.green_s * 0.4))}
                                          value={
                                            phase.min_s ??
                                            Math.max(5, Math.round(phase.green_s * 0.4))
                                          }
                                          onCommit={(min_s) =>
                                            upsertSignalPlan(selectedJunction.id, (prevPlan) => {
                                              const base = ensureCustomPlan(controller, prevPlan);
                                              return {
                                                ...base,
                                                phases: base.phases.map((ph, i) =>
                                                  i === pIdx ? { ...ph, min_s } : ph
                                                ),
                                              };
                                            })
                                          }
                                          className="ne-input ne-input-full ne-mono"
                                        />
                                      </label>
                                      <label className="ne-field">
                                        <span className="ne-field-label">Max (s)</span>
                                        <NumericInput
                                          min={1}
                                          max={300}
                                          fallback={Math.round(phase.green_s * 1.8)}
                                          value={
                                            phase.max_s ?? Math.round(phase.green_s * 1.8)
                                          }
                                          onCommit={(max_s) =>
                                            upsertSignalPlan(selectedJunction.id, (prevPlan) => {
                                              const base = ensureCustomPlan(controller, prevPlan);
                                              return {
                                                ...base,
                                                phases: base.phases.map((ph, i) =>
                                                  i === pIdx ? { ...ph, max_s } : ph
                                                ),
                                              };
                                            })
                                          }
                                          className="ne-input ne-input-full ne-mono"
                                        />
                                      </label>
                                    </div>
                                  )}
                                </div>

                                <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                                  <span className="ne-field-label">Green Approaches</span>
                                  {incoming.length === 0 ? (
                                    <span style={{ fontSize: '10px', color: '#64748b' }}>
                                      Connect roads to this junction first.
                                    </span>
                                  ) : (
                                    incoming.map((inc) => {
                                      const checked = phase.approaches.includes(inc.road.id);
                                      return (
                                        <label
                                          key={inc.road.id}
                                          style={{
                                            display: 'flex',
                                            alignItems: 'center',
                                            gap: '6px',
                                            fontSize: '11px',
                                            color: checked ? '#6ee7b7' : '#94a3b8',
                                            cursor: 'pointer',
                                          }}
                                        >
                                          <input
                                            type="checkbox"
                                            checked={checked}
                                            onChange={() => {
                                              const nextApps = checked
                                                ? phase.approaches.filter(
                                                    (id) => id !== inc.road.id
                                                  )
                                                : [...phase.approaches, inc.road.id];
                                              upsertSignalPlan(selectedJunction.id, (prevPlan) => {
                                                const base = ensureCustomPlan(
                                                  controller,
                                                  prevPlan
                                                );
                                                return {
                                                  ...base,
                                                  phases: base.phases.map((ph, i) =>
                                                    i === pIdx
                                                      ? { ...ph, approaches: nextApps }
                                                      : ph
                                                  ),
                                                };
                                              });
                                            }}
                                          />
                                          <span>{inc.label}</span>
                                        </label>
                                      );
                                    })
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        </>
                      )}
                    </div>
                  );
                })()}
              </>
            ) : selectedRoad ? (
              <>
                <div className="ne-section-head">
                  <span className="ne-section-title">Road · {selectedRoad.id}</span>
                  <button
                    onClick={() => deleteElement({ kind: 'road', id: selectedRoad.id })}
                    className="ne-link-btn ne-link-rose"
                  >
                    <Trash2 size={13} />
                    Delete
                  </button>
                </div>

                <div className="ne-field-label ne-mono">
                  {selectedRoad.from} → {selectedRoad.to}
                </div>

                <label className="ne-field">
                  <span className="ne-field-label">Road Length (m)</span>
                  <NumericInput
                    min={10}
                    max={5000}
                    fallback={Math.max(
                      10,
                      Math.round(polylineLength(getRoadPolyline(selectedRoad, junctionsById)))
                    )}
                    value={Math.round(polylineLength(getRoadPolyline(selectedRoad, junctionsById)))}
                    onCommit={(len) => resizeRoadLength(selectedRoad, len)}
                    title="Resize this road to an exact real-world length in metres"
                    className="ne-input ne-input-full ne-mono"
                  />
                </label>

                <button
                  type="button"
                  onClick={() => splitRoadWithSignal(selectedRoad)}
                  className="ne-btn"
                  style={{
                    justifyContent: 'center',
                    borderColor: 'rgba(245, 158, 11, 0.45)',
                    color: '#fbbf24',
                  }}
                  title="Split this road at its midpoint with a new Traffic Light junction"
                >
                  <Zap size={13} />
                  Split Road with Traffic Signal
                </button>

                <label className="ne-field">
                  <span className="ne-field-label">Road Name</span>
                  <input
                    type="text"
                    value={selectedRoad.name ?? ''}
                    onChange={(e) => {
                      const val = e.target.value;
                      commitProject((prev) => ({
                        ...prev,
                        roads: prev.roads.map((r) =>
                          r.id === selectedRoad.id ? { ...r, name: val || null } : r
                        ),
                      }));
                    }}
                    className="ne-input ne-input-full"
                  />
                </label>

                <div className="ne-grid-2">
                  <label className="ne-field">
                    <span className="ne-field-label">
                      Lanes ({selectedRoad.from}→{selectedRoad.to})
                    </span>
                    <NumericInput
                      min={1}
                      max={8}
                      fallback={1}
                      value={selectedRoad.lanes}
                      onCommit={(lanes) => {
                        commitProject((prev) => ({
                          ...prev,
                          roads: prev.roads.map((r) =>
                            r.id === selectedRoad.id ? { ...r, lanes } : r
                          ),
                        }));
                      }}
                      className="ne-input ne-input-full ne-mono"
                    />
                  </label>

                  <label className="ne-field">
                    <span className="ne-field-label">Lanes Back (0=one-way)</span>
                    <NumericInput
                      min={0}
                      max={8}
                      fallback={0}
                      value={selectedRoad.lanes_back}
                      onCommit={(lanes_back) => {
                        commitProject((prev) => ({
                          ...prev,
                          roads: prev.roads.map((r) =>
                            r.id === selectedRoad.id ? { ...r, lanes_back } : r
                          ),
                        }));
                      }}
                      className="ne-input ne-input-full ne-mono"
                    />
                  </label>
                </div>

                <label className="ne-field">
                  <span className="ne-field-label">Speed Limit (km/h)</span>
                  <NumericInput
                    min={5}
                    max={150}
                    fallback={project.settings.default_speed_kmh}
                    value={selectedRoad.speed_kmh ?? project.settings.default_speed_kmh}
                    onCommit={(speed_kmh) => {
                      commitProject((prev) => ({
                        ...prev,
                        roads: prev.roads.map((r) =>
                          r.id === selectedRoad.id ? { ...r, speed_kmh } : r
                        ),
                      }));
                    }}
                    className="ne-input ne-input-full ne-mono"
                  />
                </label>

                {selectedRoad.lanes_back > 0 && (
                  <label className="ne-field">
                    <span className="ne-field-label">Median Divider Width (m)</span>
                    <NumericInput
                      min={0}
                      max={20}
                      step={0.5}
                      fallback={0}
                      value={selectedRoad.median_width_m ?? 0}
                      onCommit={(median_width_m) => {
                        commitProject((prev) => ({
                          ...prev,
                          roads: prev.roads.map((r) =>
                            r.id === selectedRoad.id ? { ...r, median_width_m } : r
                          ),
                        }));
                      }}
                      className="ne-input ne-input-full ne-mono"
                    />
                  </label>
                )}

                {/* Bend Points & Curve Radius Configuration */}
                <div className="ne-subtle-divider">
                  <div className="ne-section-head">
                    <span className="ne-field-label">
                      Bend Points ({selectedRoad.points.length})
                    </span>
                    {selectedRoad.points.length > 0 && (
                      <button
                        onClick={() => {
                          commitProject((prev) => ({
                            ...prev,
                            roads: prev.roads.map((r) =>
                              r.id === selectedRoad.id ? { ...r, points: [] } : r
                            ),
                          }));
                          setSelection({ kind: 'road', id: selectedRoad.id });
                        }}
                        className="ne-link-btn ne-link-amber"
                      >
                        Straighten road
                      </button>
                    )}
                  </div>

                  {selectedRoad.points.map((pt, idx) => {
                    const isPtSelected =
                      selection?.kind === 'shape_point' &&
                      selection.roadId === selectedRoad.id &&
                      selection.index === idx;
                    const radius = pt[2] ?? 0;
                    return (
                      <div
                        key={idx}
                        onClick={() =>
                          setSelection({ kind: 'shape_point', roadId: selectedRoad.id, index: idx })
                        }
                        style={{
                          padding: '8px',
                          borderRadius: '7px',
                          border: isPtSelected ? '1px solid #38bdf8' : '1px solid #1e293b',
                          backgroundColor: isPtSelected ? 'rgba(56, 189, 248, 0.08)' : '#0b1120',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '6px',
                          cursor: 'pointer',
                        }}
                      >
                        <div className="ne-section-head">
                          <span style={{ fontSize: '11px', fontWeight: 600, color: '#e2e8f0' }}>
                            Bend #{idx + 1} ({Math.round(pt[0])}, {Math.round(pt[1])})
                          </span>
                          <button
                            onClick={(ev) => {
                              ev.stopPropagation();
                              deleteElement({ kind: 'shape_point', roadId: selectedRoad.id, index: idx });
                            }}
                            className="ne-link-btn ne-link-rose"
                            title="Delete bend point"
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>

                        <label className="ne-field" onClick={(ev) => ev.stopPropagation()}>
                          <div className="ne-section-head">
                            <span className="ne-field-label">Curve Radius (m)</span>
                            <span className="ne-mono" style={{ fontSize: '11px', color: '#7dd3fc' }}>
                              {radius} m
                            </span>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                            <input
                              type="range"
                              min={0}
                              max={120}
                              step={1}
                              value={Math.min(120, radius)}
                              onChange={(e) => {
                                const nextRad = Math.max(0, Number(e.target.value) || 0);
                                commitProject((prev) => ({
                                  ...prev,
                                  roads: prev.roads.map((r) =>
                                    r.id === selectedRoad.id
                                      ? {
                                          ...r,
                                          points: r.points.map((p, i): BendPoint =>
                                            i === idx ? [p[0], p[1], nextRad] : p
                                          ),
                                        }
                                      : r
                                  ),
                                }));
                              }}
                              style={{ flex: 1 }}
                            />
                            <NumericInput
                              min={0}
                              max={500}
                              fallback={0}
                              value={radius}
                              onCommit={(nextRad) => {
                                commitProject((prev) => ({
                                  ...prev,
                                  roads: prev.roads.map((r) =>
                                    r.id === selectedRoad.id
                                      ? {
                                          ...r,
                                          points: r.points.map((p, i): BendPoint =>
                                            i === idx ? [p[0], p[1], nextRad] : p
                                          ),
                                        }
                                      : r
                                  ),
                                }));
                              }}
                              className="ne-input ne-mono"
                              style={{ width: '58px', padding: '3px 6px' }}
                            />
                          </div>
                        </label>
                      </div>
                    );
                  })}
                </div>

                {/* U-Turns Configuration (bi-directional roads only) */}
                {selectedRoad.lanes_back > 0 && (
                  <div className="ne-subtle-divider">
                    <div className="ne-section-head">
                      <span className="ne-field-label">
                        U-Turns ({(selectedRoad.uturns ?? []).length})
                      </span>
                      <button
                        onClick={() => {
                          const roadLen = polylineLength(getRoadPolyline(selectedRoad, junctionsById));
                          const existing = new Set((selectedRoad.uturns ?? []).map((u) => u.id));
                          const newUt: UTurnDef = {
                            id: nextUniqueId('ut_', existing),
                            direction: 'forward',
                            lanes: 1,
                            position_m: Math.round(roadLen / 2),
                          };
                          commitProject((prev) => ({
                            ...prev,
                            roads: prev.roads.map((r) =>
                              r.id === selectedRoad.id
                                ? { ...r, uturns: [...(r.uturns ?? []), newUt] }
                                : r
                            ),
                          }));
                        }}
                        className="ne-link-btn ne-link-sky"
                      >
                        <Plus size={12} />
                        Allow U-Turn
                      </button>
                    </div>

                    {(selectedRoad.uturns ?? []).map((ut) => {
                      const maxLanes = Math.min(selectedRoad.lanes, selectedRoad.lanes_back);
                      return (
                        <div
                          key={ut.id}
                          style={{
                            padding: '8px',
                            borderRadius: '7px',
                            border: '1px solid #1e293b',
                            backgroundColor: '#0b1120',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '6px',
                          }}
                        >
                          <div className="ne-section-head">
                            <span style={{ fontSize: '11px', fontWeight: 600, color: '#fbbf24' }}>
                              U-Turn · {ut.id}
                            </span>
                            <button
                              onClick={() =>
                                commitProject((prev) => ({
                                  ...prev,
                                  roads: prev.roads.map((r) =>
                                    r.id === selectedRoad.id
                                      ? { ...r, uturns: (r.uturns ?? []).filter((u) => u.id !== ut.id) }
                                      : r
                                  ),
                                }))
                              }
                              className="ne-link-btn ne-link-rose"
                              title="Remove U-turn"
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>

                          <label className="ne-field">
                            <span className="ne-field-label">Allowed Direction</span>
                            <select
                              value={ut.direction}
                              onChange={(e) => {
                                const direction = e.target.value as UTurnDirection;
                                commitProject((prev) => ({
                                  ...prev,
                                  roads: prev.roads.map((r) =>
                                    r.id === selectedRoad.id
                                      ? {
                                          ...r,
                                          uturns: (r.uturns ?? []).map((u) =>
                                            u.id === ut.id ? { ...u, direction } : u
                                          ),
                                        }
                                      : r
                                  ),
                                }));
                              }}
                              className="ne-select ne-select-full"
                            >
                              <option value="forward">
                                Forward ({selectedRoad.from}→{selectedRoad.to})
                              </option>
                              <option value="backward">
                                Backward ({selectedRoad.to}→{selectedRoad.from})
                              </option>
                              <option value="both">Both Directions</option>
                            </select>
                          </label>

                          <div className="ne-grid-2">
                            <label className="ne-field">
                              <span className="ne-field-label">U-Turn Lanes</span>
                              <NumericInput
                                min={1}
                                max={maxLanes}
                                fallback={1}
                                value={ut.lanes}
                                onCommit={(lanes) => {
                                  commitProject((prev) => ({
                                    ...prev,
                                    roads: prev.roads.map((r) =>
                                      r.id === selectedRoad.id
                                        ? {
                                            ...r,
                                            uturns: (r.uturns ?? []).map((u) =>
                                              u.id === ut.id ? { ...u, lanes } : u
                                            ),
                                          }
                                        : r
                                    ),
                                  }));
                                }}
                                className="ne-input ne-input-full ne-mono"
                              />
                            </label>
                            <label className="ne-field">
                              <span className="ne-field-label">Position (m)</span>
                              <NumericInput
                                min={5}
                                fallback={5}
                                value={ut.position_m ?? 5}
                                onCommit={(position_m) => {
                                  commitProject((prev) => ({
                                    ...prev,
                                    roads: prev.roads.map((r) =>
                                      r.id === selectedRoad.id
                                        ? {
                                            ...r,
                                            uturns: (r.uturns ?? []).map((u) =>
                                              u.id === ut.id ? { ...u, position_m } : u
                                            ),
                                          }
                                        : r
                                    ),
                                  }));
                                }}
                                className="ne-input ne-input-full ne-mono"
                              />
                            </label>
                          </div>
                        </div>
                      );
                    })}
                    {(selectedRoad.uturns ?? []).length > 0 && (
                      <div style={{ fontSize: '10px', color: '#94a3b8', lineHeight: 1.35 }}>
                        Configure U-turn volume (veh/h) under <strong>Network Properties → O-D Flows</strong> using a same-origin flow (e.g. {selectedRoad.from} → {selectedRoad.from}).
                      </div>
                    )}
                  </div>
                )}

                {/* Road Obstacles (Lane Blockage & Lane Closure) */}
                <div className="ne-subtle-divider">
                  {(() => {
                    const roadObstacles = project.obstacles.filter((o) => o.road === selectedRoad.id);
                    const roadLen = polylineLength(getRoadPolyline(selectedRoad, junctionsById));
                    return (
                      <>
                        <div className="ne-section-head">
                          <span className="ne-field-label">
                            Obstacles ({roadObstacles.length})
                          </span>
                          <button
                            onClick={() => {
                              const existing = new Set(project.obstacles.map((o) => o.id));
                              const newObs: ObstacleDef = {
                                id: nextUniqueId('obs_', existing),
                                kind: 'blockage',
                                road: selectedRoad.id,
                                direction: 'forward',
                                lane: 0,
                                position_m: Math.max(10, Math.round(roadLen / 2)),
                                length_m: 10,
                                label: 'Road Blockage',
                              };
                              commitProject((prev) => ({
                                ...prev,
                                obstacles: [...prev.obstacles, newObs],
                              }));
                            }}
                            className="ne-link-btn ne-link-sky"
                          >
                            <Plus size={12} />
                            Add Obstacle
                          </button>
                        </div>

                        {roadObstacles.map((obs) => {
                          const maxLaneIdx = Math.max(
                            0,
                            (obs.direction === 'forward'
                              ? selectedRoad.lanes
                              : selectedRoad.lanes_back) - 1
                          );
                          return (
                            <div
                              key={obs.id}
                              style={{
                                padding: '8px',
                                borderRadius: '7px',
                                border: '1px solid #1e293b',
                                backgroundColor: '#0b1120',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '6px',
                              }}
                            >
                              <div className="ne-section-head">
                                <span style={{ fontSize: '11px', fontWeight: 600, color: '#fb923c' }}>
                                  Obstacle · {obs.id}
                                </span>
                                <button
                                  onClick={() =>
                                    commitProject((prev) => ({
                                      ...prev,
                                      obstacles: prev.obstacles.filter((o) => o.id !== obs.id),
                                    }))
                                  }
                                  className="ne-link-btn ne-link-rose"
                                  title="Remove obstacle"
                                >
                                  <Trash2 size={12} />
                                </button>
                              </div>

                              <label className="ne-field">
                                <span className="ne-field-label">Type</span>
                                <select
                                  value={obs.kind}
                                  onChange={(e) => {
                                    const kind = e.target.value as ObstacleKind;
                                    commitProject((prev) => ({
                                      ...prev,
                                      obstacles: prev.obstacles.map((o) =>
                                        o.id === obs.id
                                          ? {
                                              ...o,
                                              kind,
                                              position_m:
                                                kind === 'blockage'
                                                  ? o.position_m ?? Math.max(10, Math.round(roadLen / 2))
                                                  : null,
                                              length_m: kind === 'blockage' ? o.length_m ?? 10 : null,
                                            }
                                          : o
                                      ),
                                    }));
                                  }}
                                  className="ne-select ne-select-full"
                                >
                                  <option value="blockage">Lane Blockage (traffic merges around)</option>
                                  <option value="lane_closure">Full Lane Closure</option>
                                </select>
                              </label>

                              <div className="ne-grid-2">
                                <label className="ne-field">
                                  <span className="ne-field-label">Direction</span>
                                  <select
                                    value={obs.direction}
                                    onChange={(e) => {
                                      const direction = e.target.value as RoadDirection;
                                      const newMax = Math.max(
                                        0,
                                        (direction === 'forward'
                                          ? selectedRoad.lanes
                                          : selectedRoad.lanes_back) - 1
                                      );
                                      commitProject((prev) => ({
                                        ...prev,
                                        obstacles: prev.obstacles.map((o) =>
                                          o.id === obs.id
                                            ? { ...o, direction, lane: Math.min(o.lane, newMax) }
                                            : o
                                        ),
                                      }));
                                    }}
                                    className="ne-select ne-select-full"
                                  >
                                    <option value="forward">
                                      Forward ({selectedRoad.from}→{selectedRoad.to})
                                    </option>
                                    {selectedRoad.lanes_back > 0 && (
                                      <option value="backward">
                                        Backward ({selectedRoad.to}→{selectedRoad.from})
                                      </option>
                                    )}
                                  </select>
                                </label>

                                <label className="ne-field">
                                  <span className="ne-field-label">Lane (0=kerb)</span>
                                  <NumericInput
                                    min={0}
                                    max={maxLaneIdx}
                                    fallback={0}
                                    value={obs.lane}
                                    onCommit={(lane) => {
                                      commitProject((prev) => ({
                                        ...prev,
                                        obstacles: prev.obstacles.map((o) =>
                                          o.id === obs.id ? { ...o, lane } : o
                                        ),
                                      }));
                                    }}
                                    className="ne-input ne-input-full ne-mono"
                                  />
                                </label>
                              </div>

                              {obs.kind === 'blockage' && (
                                <div className="ne-grid-2">
                                  <label className="ne-field">
                                    <span className="ne-field-label">Position (m)</span>
                                    <NumericInput
                                      min={0}
                                      max={Math.max(10, Math.round(roadLen - 5))}
                                      fallback={0}
                                      value={obs.position_m ?? 0}
                                      onCommit={(position_m) => {
                                        commitProject((prev) => ({
                                          ...prev,
                                          obstacles: prev.obstacles.map((o) =>
                                            o.id === obs.id ? { ...o, position_m } : o
                                          ),
                                        }));
                                      }}
                                      className="ne-input ne-input-full ne-mono"
                                    />
                                  </label>
                                  <label className="ne-field">
                                    <span className="ne-field-label">Length (m)</span>
                                    <NumericInput
                                      min={2}
                                      max={100}
                                      fallback={10}
                                      value={obs.length_m ?? 10}
                                      onCommit={(length_m) => {
                                        commitProject((prev) => ({
                                          ...prev,
                                          obstacles: prev.obstacles.map((o) =>
                                            o.id === obs.id ? { ...o, length_m } : o
                                          ),
                                        }));
                                      }}
                                      className="ne-input ne-input-full ne-mono"
                                    />
                                  </label>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </>
                    );
                  })()}
                </div>

                {/* BRTS Bus-Only Lanes Configuration */}
                <div className="ne-subtle-divider">
                  <span className="ne-field-label" style={{ color: '#fca5a5' }}>
                    BRTS Bus-Only Lanes
                  </span>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                      <span style={{ fontSize: '10px', color: '#94a3b8' }}>
                        Forward ({selectedRoad.from}→{selectedRoad.to})
                      </span>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                        {Array.from({ length: selectedRoad.lanes }, (_, lidx) => {
                          const cur = selectedRoad.bus_only_lanes_forward ?? [];
                          const active = cur.includes(lidx);
                          return (
                            <button
                              key={lidx}
                              type="button"
                              onClick={() => {
                                const next = active
                                  ? cur.filter((x) => x !== lidx)
                                  : [...cur, lidx].sort((a, b) => a - b);
                                commitProject((prev) => ({
                                  ...prev,
                                  roads: prev.roads.map((r) =>
                                    r.id === selectedRoad.id
                                      ? { ...r, bus_only_lanes_forward: next }
                                      : r
                                  ),
                                }));
                              }}
                              style={{
                                fontSize: '10px',
                                padding: '3px 7px',
                                borderRadius: '5px',
                                border: active ? '1px solid #ef4444' : '1px solid #334155',
                                backgroundColor: active ? 'rgba(220, 38, 38, 0.25)' : '#0b1120',
                                color: active ? '#fca5a5' : '#94a3b8',
                                cursor: 'pointer',
                              }}
                            >
                              Lane {lidx}
                              {lidx === 0 ? ' (kerb)' : ''}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {selectedRoad.lanes_back > 0 && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                        <span style={{ fontSize: '10px', color: '#94a3b8' }}>
                          Backward ({selectedRoad.to}→{selectedRoad.from})
                        </span>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                          {Array.from({ length: selectedRoad.lanes_back }, (_, lidx) => {
                            const cur = selectedRoad.bus_only_lanes_backward ?? [];
                            const active = cur.includes(lidx);
                            return (
                              <button
                                key={lidx}
                                type="button"
                                onClick={() => {
                                  const next = active
                                    ? cur.filter((x) => x !== lidx)
                                    : [...cur, lidx].sort((a, b) => a - b);
                                  commitProject((prev) => ({
                                    ...prev,
                                    roads: prev.roads.map((r) =>
                                      r.id === selectedRoad.id
                                        ? { ...r, bus_only_lanes_backward: next }
                                        : r
                                    ),
                                  }));
                                }}
                                style={{
                                  fontSize: '10px',
                                  padding: '3px 7px',
                                  borderRadius: '5px',
                                  border: active ? '1px solid #ef4444' : '1px solid #334155',
                                  backgroundColor: active ? 'rgba(220, 38, 38, 0.25)' : '#0b1120',
                                  color: active ? '#fca5a5' : '#94a3b8',
                                  cursor: 'pointer',
                                }}
                              >
                                Lane {lidx}
                                {lidx === 0 ? ' (kerb)' : ''}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                {/* Transit Stop Points (Bus / Auto-Rickshaw) */}
                <div className="ne-subtle-divider">
                  {(() => {
                    const roadStops = (project.stops ?? []).filter(
                      (st) => st.road === selectedRoad.id
                    );
                    const roadLen = polylineLength(getRoadPolyline(selectedRoad, junctionsById));
                    return (
                      <>
                        <div className="ne-section-head">
                          <span className="ne-field-label" style={{ color: '#6ee7b7' }}>
                            Bus / Auto Stops ({roadStops.length})
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              const existingIds = new Set((project.stops ?? []).map((s) => s.id));
                              const newId = nextUniqueId('stop_', existingIds);
                              const newStop: TransitStopDef = {
                                id: newId,
                                road: selectedRoad.id,
                                direction: 'forward',
                                lane: 0,
                                position_m: Math.max(5, Math.round(roadLen / 2)),
                                length_m: 14,
                                name: `Stop ${existingIds.size + 1}`,
                              };
                              commitProject((prev) => ({
                                ...prev,
                                stops: [...(prev.stops ?? []), newStop],
                              }));
                            }}
                            className="ne-link-btn ne-link-sky"
                          >
                            <Plus size={12} />
                            Add Stop
                          </button>
                        </div>

                        {roadStops.map((st) => {
                          const maxLaneIdx = Math.max(
                            0,
                            (st.direction === 'forward'
                              ? selectedRoad.lanes
                              : selectedRoad.lanes_back) - 1
                          );
                          return (
                            <div
                              key={st.id}
                              style={{
                                padding: '8px',
                                borderRadius: '7px',
                                border: '1px solid #1e293b',
                                backgroundColor: '#0b1120',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '6px',
                              }}
                            >
                              <div className="ne-section-head">
                                <span
                                  style={{ fontSize: '11px', fontWeight: 600, color: '#34d399' }}
                                >
                                  Stop · {st.id}
                                </span>
                                <button
                                  type="button"
                                  onClick={() =>
                                    commitProject((prev) => ({
                                      ...prev,
                                      stops: (prev.stops ?? []).filter((s) => s.id !== st.id),
                                    }))
                                  }
                                  className="ne-link-btn ne-link-rose"
                                  title="Remove stop"
                                >
                                  <Trash2 size={12} />
                                </button>
                              </div>

                              <label className="ne-field">
                                <span className="ne-field-label">Stop Name</span>
                                <input
                                  type="text"
                                  value={st.name ?? ''}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    commitProject((prev) => ({
                                      ...prev,
                                      stops: (prev.stops ?? []).map((s) =>
                                        s.id === st.id ? { ...s, name: val || null } : s
                                      ),
                                    }));
                                  }}
                                  className="ne-input ne-input-full"
                                />
                              </label>

                              <div className="ne-grid-2">
                                <label className="ne-field">
                                  <span className="ne-field-label">Direction</span>
                                  <select
                                    value={st.direction}
                                    onChange={(e) => {
                                      const direction = e.target.value as RoadDirection;
                                      const dirLanes =
                                        direction === 'forward'
                                          ? selectedRoad.lanes
                                          : selectedRoad.lanes_back;
                                      commitProject((prev) => ({
                                        ...prev,
                                        stops: (prev.stops ?? []).map((s) =>
                                          s.id === st.id
                                            ? {
                                                ...s,
                                                direction,
                                                lane: Math.min(s.lane, Math.max(0, dirLanes - 1)),
                                              }
                                            : s
                                        ),
                                      }));
                                    }}
                                    className="ne-select ne-select-full"
                                  >
                                    <option value="forward">
                                      Forward ({selectedRoad.from}→{selectedRoad.to})
                                    </option>
                                    {selectedRoad.lanes_back > 0 && (
                                      <option value="backward">
                                        Backward ({selectedRoad.to}→{selectedRoad.from})
                                      </option>
                                    )}
                                  </select>
                                </label>
                                <label className="ne-field">
                                  <span className="ne-field-label">Lane (0=leftmost)</span>
                                  <NumericInput
                                    min={0}
                                    max={maxLaneIdx}
                                    fallback={0}
                                    value={st.lane}
                                    onCommit={(lane) =>
                                      commitProject((prev) => ({
                                        ...prev,
                                        stops: (prev.stops ?? []).map((s) =>
                                          s.id === st.id ? { ...s, lane } : s
                                        ),
                                      }))
                                    }
                                    className="ne-input ne-input-full ne-mono"
                                  />
                                </label>
                              </div>

                              <div className="ne-grid-2">
                                <label className="ne-field">
                                  <span className="ne-field-label">Position (m)</span>
                                  <NumericInput
                                    min={0}
                                    max={Math.max(10, Math.round(roadLen - 5))}
                                    fallback={Math.round(roadLen / 2)}
                                    value={st.position_m}
                                    onCommit={(position_m) =>
                                      commitProject((prev) => ({
                                        ...prev,
                                        stops: (prev.stops ?? []).map((s) =>
                                          s.id === st.id ? { ...s, position_m } : s
                                        ),
                                      }))
                                    }
                                    className="ne-input ne-input-full ne-mono"
                                  />
                                </label>
                                <label className="ne-field">
                                  <span className="ne-field-label">Bay Length (m)</span>
                                  <NumericInput
                                    min={4}
                                    max={60}
                                    fallback={14}
                                    value={st.length_m}
                                    onCommit={(length_m) =>
                                      commitProject((prev) => ({
                                        ...prev,
                                        stops: (prev.stops ?? []).map((s) =>
                                          s.id === st.id ? { ...s, length_m } : s
                                        ),
                                      }))
                                    }
                                    className="ne-input ne-input-full ne-mono"
                                  />
                                </label>
                              </div>
                            </div>
                          );
                        })}
                      </>
                    );
                  })()}
                </div>

                {/* Mid-Block Pedestrian Zebra Crossings (with Traffic Lights) */}
                <div className="ne-subtle-divider">
                  {(() => {
                    const roadCrossings = selectedRoad.crossings ?? [];
                    const roadLen = polylineLength(getRoadPolyline(selectedRoad, junctionsById));
                    return (
                      <>
                        <div className="ne-section-head">
                          <span className="ne-field-label" style={{ color: '#e2e8f0' }}>
                            Pedestrian Crossings ({roadCrossings.length})
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              const existingIds = new Set(roadCrossings.map((c) => c.id));
                              const newCx: PedestrianCrossingDef = {
                                id: nextUniqueId('cx_', existingIds),
                                position_m: Math.max(10, Math.round(roadLen / 2)),
                                width_m: 4,
                                vehicle_green_s: 45,
                                ped_green_s: 15,
                                amber_s: 3,
                                offset_s: 0,
                                name: `Crossing ${existingIds.size + 1}`,
                              };
                              commitProject((prev) => ({
                                ...prev,
                                roads: prev.roads.map((r) =>
                                  r.id === selectedRoad.id
                                    ? { ...r, crossings: [...(r.crossings ?? []), newCx] }
                                    : r
                                ),
                              }));
                            }}
                            className="ne-link-btn ne-link-sky"
                          >
                            <Plus size={12} />
                            Add Zebra Crossing
                          </button>
                        </div>

                        {roadCrossings.map((cx) => (
                          <div
                            key={cx.id}
                            style={{
                              padding: '8px',
                              borderRadius: '7px',
                              border: '1px solid #1e293b',
                              backgroundColor: '#0b1120',
                              display: 'flex',
                              flexDirection: 'column',
                              gap: '6px',
                            }}
                          >
                            <div className="ne-section-head">
                              <span style={{ fontSize: '11px', fontWeight: 600, color: '#f8fafc' }}>
                                Zebra · {cx.id}
                              </span>
                              <button
                                type="button"
                                onClick={() =>
                                  commitProject((prev) => ({
                                    ...prev,
                                    roads: prev.roads.map((r) =>
                                      r.id === selectedRoad.id
                                        ? {
                                            ...r,
                                            crossings: (r.crossings ?? []).filter(
                                              (c) => c.id !== cx.id
                                            ),
                                          }
                                        : r
                                    ),
                                  }))
                                }
                                className="ne-link-btn ne-link-rose"
                                title="Remove crossing"
                              >
                                <Trash2 size={12} />
                              </button>
                            </div>

                            <div className="ne-grid-2">
                              <label className="ne-field">
                                <span className="ne-field-label">Position (m)</span>
                                <NumericInput
                                  min={5}
                                  max={Math.max(10, Math.round(roadLen - 5))}
                                  fallback={Math.max(5, Math.round(roadLen / 2))}
                                  value={cx.position_m}
                                  onCommit={(position_m) =>
                                    commitProject((prev) => ({
                                      ...prev,
                                      roads: prev.roads.map((r) =>
                                        r.id === selectedRoad.id
                                          ? {
                                              ...r,
                                              crossings: (r.crossings ?? []).map((c) =>
                                                c.id === cx.id ? { ...c, position_m } : c
                                              ),
                                            }
                                          : r
                                      ),
                                    }))
                                  }
                                  className="ne-input ne-input-full ne-mono"
                                />
                              </label>
                              <label className="ne-field">
                                <span className="ne-field-label">Zebra Width (m)</span>
                                <NumericInput
                                  min={2}
                                  max={12}
                                  fallback={4}
                                  value={cx.width_m}
                                  onCommit={(width_m) =>
                                    commitProject((prev) => ({
                                      ...prev,
                                      roads: prev.roads.map((r) =>
                                        r.id === selectedRoad.id
                                          ? {
                                              ...r,
                                              crossings: (r.crossings ?? []).map((c) =>
                                                c.id === cx.id ? { ...c, width_m } : c
                                              ),
                                            }
                                          : r
                                      ),
                                    }))
                                  }
                                  className="ne-input ne-input-full ne-mono"
                                />
                              </label>
                            </div>

                            <div className="ne-grid-2">
                              <label className="ne-field">
                                <span className="ne-field-label">Vehicle Green (s)</span>
                                <NumericInput
                                  min={5}
                                  max={300}
                                  fallback={45}
                                  value={cx.vehicle_green_s}
                                  onCommit={(vehicle_green_s) =>
                                    commitProject((prev) => ({
                                      ...prev,
                                      roads: prev.roads.map((r) =>
                                        r.id === selectedRoad.id
                                          ? {
                                              ...r,
                                              crossings: (r.crossings ?? []).map((c) =>
                                                c.id === cx.id ? { ...c, vehicle_green_s } : c
                                              ),
                                            }
                                          : r
                                      ),
                                    }))
                                  }
                                  className="ne-input ne-input-full ne-mono"
                                />
                              </label>
                              <label className="ne-field">
                                <span className="ne-field-label">Ped Green (s)</span>
                                <NumericInput
                                  min={3}
                                  max={120}
                                  fallback={15}
                                  value={cx.ped_green_s}
                                  onCommit={(ped_green_s) =>
                                    commitProject((prev) => ({
                                      ...prev,
                                      roads: prev.roads.map((r) =>
                                        r.id === selectedRoad.id
                                          ? {
                                              ...r,
                                              crossings: (r.crossings ?? []).map((c) =>
                                                c.id === cx.id ? { ...c, ped_green_s } : c
                                              ),
                                            }
                                          : r
                                      ),
                                    }))
                                  }
                                  className="ne-input ne-input-full ne-mono"
                                />
                              </label>
                            </div>

                            <div className="ne-grid-2">
                              <label className="ne-field">
                                <span className="ne-field-label">Amber (s)</span>
                                <NumericInput
                                  min={0}
                                  max={10}
                                  fallback={3}
                                  value={cx.amber_s}
                                  onCommit={(amber_s) =>
                                    commitProject((prev) => ({
                                      ...prev,
                                      roads: prev.roads.map((r) =>
                                        r.id === selectedRoad.id
                                          ? {
                                              ...r,
                                              crossings: (r.crossings ?? []).map((c) =>
                                                c.id === cx.id ? { ...c, amber_s } : c
                                              ),
                                            }
                                          : r
                                      ),
                                    }))
                                  }
                                  className="ne-input ne-input-full ne-mono"
                                />
                              </label>
                              <label className="ne-field">
                                <span className="ne-field-label">Offset (s)</span>
                                <NumericInput
                                  min={0}
                                  max={600}
                                  fallback={0}
                                  value={cx.offset_s}
                                  onCommit={(offset_s) =>
                                    commitProject((prev) => ({
                                      ...prev,
                                      roads: prev.roads.map((r) =>
                                        r.id === selectedRoad.id
                                          ? {
                                              ...r,
                                              crossings: (r.crossings ?? []).map((c) =>
                                                c.id === cx.id ? { ...c, offset_s } : c
                                              ),
                                            }
                                          : r
                                      ),
                                    }))
                                  }
                                  className="ne-input ne-input-full ne-mono"
                                />
                              </label>
                            </div>
                          </div>
                        ))}
                      </>
                    );
                  })()}
                </div>
              </>
            ) : selectedLandmark ? (
              <>
                <div className="ne-section-head">
                  <span className="ne-section-title">Landmark · {selectedLandmark.id}</span>
                  <button
                    onClick={() => deleteElement({ kind: 'landmark', id: selectedLandmark.id })}
                    className="ne-link-btn ne-link-rose"
                  >
                    <Trash2 size={13} />
                    Delete
                  </button>
                </div>

                <label className="ne-field">
                  <span className="ne-field-label">Landmark Text</span>
                  <input
                    type="text"
                    value={selectedLandmark.text}
                    onChange={(e) => {
                      const text = e.target.value;
                      commitProject((prev) => ({
                        ...prev,
                        landmarks: (prev.landmarks ?? []).map((lm) =>
                          lm.id === selectedLandmark.id ? { ...lm, text } : lm
                        ),
                      }));
                    }}
                    className="ne-input ne-input-full"
                  />
                </label>

                <div className="ne-grid-2">
                  <label className="ne-field">
                    <span className="ne-field-label">Width (m)</span>
                    <NumericInput
                      min={5}
                      max={500}
                      fallback={60}
                      value={selectedLandmark.width_m}
                      onCommit={(width_m) => {
                        commitProject((prev) => ({
                          ...prev,
                          landmarks: (prev.landmarks ?? []).map((lm) =>
                            lm.id === selectedLandmark.id ? { ...lm, width_m } : lm
                          ),
                        }));
                      }}
                      className="ne-input ne-input-full ne-mono"
                    />
                  </label>
                  <label className="ne-field">
                    <span className="ne-field-label">Height (m)</span>
                    <NumericInput
                      min={5}
                      max={500}
                      fallback={30}
                      value={selectedLandmark.height_m}
                      onCommit={(height_m) => {
                        commitProject((prev) => ({
                          ...prev,
                          landmarks: (prev.landmarks ?? []).map((lm) =>
                            lm.id === selectedLandmark.id ? { ...lm, height_m } : lm
                          ),
                        }));
                      }}
                      className="ne-input ne-input-full ne-mono"
                    />
                  </label>
                </div>

                <div className="ne-grid-2">
                  <label className="ne-field">
                    <span className="ne-field-label">X (m)</span>
                    <NumericInput
                      value={selectedLandmark.x}
                      onCommit={(x) => {
                        commitProject((prev) => ({
                          ...prev,
                          landmarks: (prev.landmarks ?? []).map((lm) =>
                            lm.id === selectedLandmark.id ? { ...lm, x } : lm
                          ),
                        }));
                      }}
                      className="ne-input ne-input-full ne-mono"
                    />
                  </label>
                  <label className="ne-field">
                    <span className="ne-field-label">Y (m)</span>
                    <NumericInput
                      value={selectedLandmark.y}
                      onCommit={(y) => {
                        commitProject((prev) => ({
                          ...prev,
                          landmarks: (prev.landmarks ?? []).map((lm) =>
                            lm.id === selectedLandmark.id ? { ...lm, y } : lm
                          ),
                        }));
                      }}
                      className="ne-input ne-input-full ne-mono"
                    />
                  </label>
                </div>

                <label className="ne-field">
                  <span className="ne-field-label">Box Color</span>
                  <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                    {['#334155', '#1e3a5f', '#14532d', '#4c1d95', '#7c2d12', '#713f12'].map((c) => (
                      <button
                        key={c}
                        type="button"
                        onClick={() =>
                          commitProject((prev) => ({
                            ...prev,
                            landmarks: (prev.landmarks ?? []).map((lm) =>
                              lm.id === selectedLandmark.id ? { ...lm, color: c } : lm
                            ),
                          }))
                        }
                        style={{
                          width: '24px',
                          height: '24px',
                          borderRadius: '6px',
                          backgroundColor: c,
                          border:
                            selectedLandmark.color === c
                              ? '2px solid #38bdf8'
                              : '1px solid #475569',
                          cursor: 'pointer',
                        }}
                        title={c}
                      />
                    ))}
                  </div>
                </label>
              </>
            ) : (
              <>
                <span className="ne-section-title">Network Properties</span>

                <label className="ne-field">
                  <span className="ne-field-label">Simulation Title (shown on map)</span>
                  <input
                    type="text"
                    value={project.title ?? ''}
                    placeholder="e.g. Morning Peak — U-Turn & Blockage Study"
                    onChange={(e) => {
                      const title = e.target.value;
                      commitProject((prev) => ({ ...prev, title }));
                    }}
                    className="ne-input ne-input-full"
                  />
                </label>

                <label className="ne-field">
                  <span className="ne-field-label">Network ID (alphanumeric + _)</span>
                  <input
                    type="text"
                    value={project.id}
                    onChange={(e) => {
                      const id = e.target.value.replace(/[^A-Za-z0-9_]/g, '');
                      commitProject((prev) => ({ ...prev, id }));
                    }}
                    className="ne-input ne-input-full ne-mono"
                  />
                </label>

                <label className="ne-field">
                  <span className="ne-field-label">Name</span>
                  <input
                    type="text"
                    value={project.name}
                    onChange={(e) => {
                      const name = e.target.value;
                      commitProject((prev) => ({ ...prev, name }));
                    }}
                    className="ne-input ne-input-full"
                  />
                </label>

                <div className="ne-grid-2">
                  <label className="ne-field">
                    <span className="ne-field-label">Drive Side</span>
                    <select
                      value={project.settings.drive_side}
                      onChange={(e) => {
                        const drive_side = e.target.value as 'left' | 'right';
                        commitProject((prev) => ({
                          ...prev,
                          settings: { ...prev.settings, drive_side },
                        }));
                      }}
                      className="ne-select ne-select-full"
                    >
                      <option value="left">Left (India / UK)</option>
                      <option value="right">Right (US / EU)</option>
                    </select>
                  </label>

                  <label className="ne-field">
                    <span className="ne-field-label">Default km/h</span>
                    <NumericInput
                      min={5}
                      max={150}
                      fallback={50}
                      value={project.settings.default_speed_kmh}
                      onCommit={(default_speed_kmh) => {
                        commitProject((prev) => ({
                          ...prev,
                          settings: { ...prev.settings, default_speed_kmh },
                        }));
                      }}
                      className="ne-input ne-input-full ne-mono"
                    />
                  </label>
                </div>

                {/* Global Transit Stop Settings (Bus & Auto-Rickshaw) */}
                <div className="ne-subtle-divider">
                  <span style={{ fontSize: '12px', fontWeight: 600, color: '#6ee7b7' }}>
                    Bus &amp; Auto Stop Settings
                  </span>
                  <div className="ne-grid-2">
                    <label className="ne-field">
                      <span className="ne-field-label">Bus Stop %</span>
                      <NumericInput
                        min={0}
                        max={100}
                        fallback={100}
                        value={project.settings.bus_stop_prob_pct ?? 100}
                        onCommit={(bus_stop_prob_pct) =>
                          commitProject((prev) => ({
                            ...prev,
                            settings: { ...prev.settings, bus_stop_prob_pct },
                          }))
                        }
                        className="ne-input ne-input-full ne-mono"
                      />
                    </label>
                    <label className="ne-field">
                      <span className="ne-field-label">Bus Dwell (s)</span>
                      <NumericInput
                        min={1}
                        max={120}
                        fallback={15}
                        value={project.settings.bus_stop_duration_s ?? 15}
                        onCommit={(bus_stop_duration_s) =>
                          commitProject((prev) => ({
                            ...prev,
                            settings: { ...prev.settings, bus_stop_duration_s },
                          }))
                        }
                        className="ne-input ne-input-full ne-mono"
                      />
                    </label>
                  </div>
                  <div className="ne-grid-2">
                    <label className="ne-field">
                      <span className="ne-field-label">Auto Stop %</span>
                      <NumericInput
                        min={0}
                        max={100}
                        fallback={10}
                        value={project.settings.auto_stop_prob_pct ?? 10}
                        onCommit={(auto_stop_prob_pct) =>
                          commitProject((prev) => ({
                            ...prev,
                            settings: { ...prev.settings, auto_stop_prob_pct },
                          }))
                        }
                        className="ne-input ne-input-full ne-mono"
                      />
                    </label>
                    <label className="ne-field">
                      <span className="ne-field-label">Auto Dwell (s)</span>
                      <NumericInput
                        min={1}
                        max={120}
                        fallback={8}
                        value={project.settings.auto_stop_duration_s ?? 8}
                        onCommit={(auto_stop_duration_s) =>
                          commitProject((prev) => ({
                            ...prev,
                            settings: { ...prev.settings, auto_stop_duration_s },
                          }))
                        }
                        className="ne-input ne-input-full ne-mono"
                      />
                    </label>
                  </div>
                </div>

                {/* Driving Behaviour Spectrum */}
                <div className="ne-subtle-divider">
                  {(() => {
                    const currentStyle: DrivingStyle = project.settings.driving_style ?? 'normal';
                    const styleIdx = Math.max(
                      0,
                      DRIVING_STYLES.findIndex((s) => s.id === currentStyle)
                    );
                    const meta = DRIVING_STYLES[styleIdx];
                    return (
                      <>
                        <div className="ne-section-head">
                          <span style={{ fontSize: '12px', fontWeight: 600, color: '#cbd5e1' }}>
                            Driving Behaviour
                          </span>
                          <span style={{ fontSize: '11px', fontWeight: 700, color: meta.color }}>
                            {meta.label}
                          </span>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={DRIVING_STYLES.length - 1}
                          step={1}
                          value={styleIdx}
                          onChange={(e) => {
                            const nextStyle = DRIVING_STYLES[Number(e.target.value)]?.id ?? 'normal';
                            commitProject((prev) => ({
                              ...prev,
                              settings: { ...prev.settings, driving_style: nextStyle },
                            }));
                          }}
                          style={{ width: '100%' }}
                        />
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            fontSize: '10px',
                            color: '#64748b',
                          }}
                        >
                          <span>Very Disciplined</span>
                          <span>Chaotic</span>
                        </div>
                        <div style={{ fontSize: '11px', color: '#94a3b8', lineHeight: 1.35 }}>
                          {meta.desc}
                        </div>
                      </>
                    );
                  })()}
                </div>

                {/* Vehicle Volumes (Absolute veh/h per vehicle type) */}
                <div className="ne-subtle-divider">
                  {(() => {
                    const fallbackBaseVph = project.demand.flows[0]?.vehs_per_hour || 400;
                    const effectiveCounts: Record<string, number> = {};
                    for (const vt of VEHICLE_TYPE_CATALOG) {
                      if (project.demand.vehicle_counts) {
                        effectiveCounts[vt.id] = Math.round(
                          project.demand.vehicle_counts[vt.id] ?? 0
                        );
                      } else {
                        effectiveCounts[vt.id] = Math.round(
                          (project.demand.vehicle_mix[vt.id] ?? 0) * fallbackBaseVph
                        );
                      }
                    }
                    const totalPerFlowVph = Object.values(effectiveCounts).reduce(
                      (acc, v) => acc + (v || 0),
                      0
                    );

                    const updateVehicleCount = (vid: string, vph: number) => {
                      const nextCounts: Record<string, number> = {
                        ...effectiveCounts,
                        [vid]: Math.max(0, vph),
                      };
                      const nextTotal = Object.values(nextCounts).reduce((a, b) => a + b, 0);
                      const nextMix =
                        nextTotal > 0
                          ? normalizeVehicleMix(nextCounts)
                          : project.demand.vehicle_mix;
                      commitProject((prev) => ({
                        ...prev,
                        demand: {
                          ...prev.demand,
                          vehicle_counts: nextCounts,
                          vehicle_mix: nextMix,
                          flows: prev.demand.flows.map((f) =>
                            f.vehicle_counts ? f : { ...f, vehs_per_hour: nextTotal }
                          ),
                        },
                      }));
                    };

                    return (
                      <>
                        <div className="ne-section-head">
                          <span style={{ fontSize: '12px', fontWeight: 600, color: '#cbd5e1' }}>
                            Vehicle Volumes (veh/h)
                          </span>
                          <span
                            className="ne-mono"
                            style={{
                              fontSize: '11px',
                              fontWeight: 700,
                              color: totalPerFlowVph > 0 ? '#6ee7b7' : '#fda4af',
                            }}
                            title="Cumulative vehicles/hr per default O-D flow"
                          >
                            {totalPerFlowVph.toLocaleString()} veh/h
                          </span>
                        </div>

                        <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                          {VEHICLE_TYPE_CATALOG.map((vt) => {
                            const count = effectiveCounts[vt.id] ?? 0;
                            const isActive = count > 0;
                            return (
                              <div
                                key={vt.id}
                                style={{
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: '7px',
                                  padding: '4px 7px',
                                  borderRadius: '7px',
                                  border: '1px solid #1e293b',
                                  backgroundColor: isActive ? '#0b1120' : 'rgba(11, 17, 32, 0.45)',
                                  opacity: isActive ? 1 : 0.72,
                                }}
                              >
                                <span
                                  style={{
                                    width: '8px',
                                    height: '8px',
                                    borderRadius: '50%',
                                    backgroundColor: vt.color,
                                    flexShrink: 0,
                                  }}
                                />
                                <span style={{ fontSize: '11px', color: '#e2e8f0', flex: 1 }}>
                                  {vt.label}
                                </span>
                                <NumericInput
                                  min={0}
                                  max={20000}
                                  step={10}
                                  fallback={0}
                                  value={count}
                                  onCommit={(v) => updateVehicleCount(vt.id, v)}
                                  className="ne-input ne-mono"
                                  style={{ width: '76px', padding: '3px 6px', textAlign: 'right' }}
                                  title={`${vt.label} vehicles per hour`}
                                />
                                <span style={{ fontSize: '10px', color: '#64748b', width: '32px' }}>
                                  veh/h
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </>
                    );
                  })()}
                </div>

                {/* Persons per Vehicle (Occupancy) */}
                <div className="ne-subtle-divider">
                  <span style={{ fontSize: '12px', fontWeight: 600, color: '#cbd5e1' }}>
                    Occupancy (Persons / Vehicle)
                  </span>
                  <div className="ne-grid-2">
                    {VEHICLE_TYPE_CATALOG.map((vt) => {
                      const occ =
                        project.settings.vehicle_occupancy?.[vt.id] ?? vt.defaultOccupancy;
                      return (
                        <label key={vt.id} className="ne-field" style={{ gap: '3px' }}>
                          <span
                            className="ne-field-label"
                            style={{ display: 'flex', alignItems: 'center', gap: '5px' }}
                          >
                            <span
                              style={{
                                width: '7px',
                                height: '7px',
                                borderRadius: '50%',
                                backgroundColor: vt.color,
                                flexShrink: 0,
                              }}
                            />
                            {vt.label}
                          </span>
                          <NumericInput
                            min={0}
                            max={200}
                            step={0.5}
                            fallback={vt.defaultOccupancy}
                            value={occ}
                            onCommit={(val) =>
                              commitProject((prev) => ({
                                ...prev,
                                settings: {
                                  ...prev.settings,
                                  vehicle_occupancy: {
                                    ...Object.fromEntries(
                                      VEHICLE_TYPE_CATALOG.map((c) => [c.id, c.defaultOccupancy])
                                    ),
                                    ...(prev.settings.vehicle_occupancy ?? {}),
                                    [vt.id]: val,
                                  },
                                },
                              }))
                            }
                            className="ne-input ne-input-full ne-mono"
                            title={`Average persons carried per ${vt.label}`}
                          />
                        </label>
                      );
                    })}
                  </div>
                </div>

                {/* Quick O-D Flows Section */}
                <div className="ne-subtle-divider">
                  {(() => {
                    const defaultCounts: Record<string, number> = {};
                    const fallbackBaseVph = project.demand.flows[0]?.vehs_per_hour || 400;
                    for (const vt of VEHICLE_TYPE_CATALOG) {
                      defaultCounts[vt.id] = project.demand.vehicle_counts
                        ? Math.round(project.demand.vehicle_counts[vt.id] ?? 0)
                        : Math.round((project.demand.vehicle_mix[vt.id] ?? 0) * fallbackBaseVph);
                    }
                    const defaultTotal = Object.values(defaultCounts).reduce((a, b) => a + b, 0);

                    const flowCumulativeVph = (f: FlowDef): number => {
                      if (f.vehicle_counts) {
                        return Math.round(
                          Object.values(f.vehicle_counts).reduce((a, b) => a + (b || 0), 0)
                        );
                      }
                      if (project.demand.vehicle_counts) {
                        return defaultTotal;
                      }
                      return Math.round(f.vehs_per_hour);
                    };

                    const grandTotalVph = project.demand.flows.reduce(
                      (acc, f) => acc + flowCumulativeVph(f),
                      0
                    );

                    return (
                      <>
                        <div className="ne-section-head">
                          <span style={{ fontSize: '12px', fontWeight: 600, color: '#cbd5e1' }}>
                            O-D Flows ({project.demand.flows.length}) ·{' '}
                            <span className="ne-mono" style={{ color: '#7dd3fc' }}>
                              {grandTotalVph.toLocaleString()} veh/h
                            </span>
                          </span>
                          {boundaryJunctions.length >= 2 && (
                            <button
                              onClick={() => {
                                const existing = new Set(project.demand.flows.map((f) => f.id));
                                const from = boundaryJunctions[0].id;
                                const to = boundaryJunctions[1].id;
                                const flow: FlowDef = {
                                  id: nextUniqueId('flow_', existing),
                                  from,
                                  to,
                                  vehs_per_hour: defaultTotal || 300,
                                };
                                commitProject((prev) => ({
                                  ...prev,
                                  demand: { ...prev.demand, flows: [...prev.demand.flows, flow] },
                                }));
                              }}
                              className="ne-link-btn ne-link-sky"
                            >
                              <Plus size={12} />
                              Add Flow
                            </button>
                          )}
                        </div>

                        <div className="ne-flow-list">
                          {project.demand.flows.map((flow) => {
                            const isCustom = Boolean(flow.vehicle_counts);
                            const isExpanded = expandedFlowId === flow.id;
                            const cumVph = flowCumulativeVph(flow);
                            const activeCounts: Record<string, number> = flow.vehicle_counts ?? {
                              ...defaultCounts,
                            };

                            const setFlowVehicleCount = (vid: string, vph: number) => {
                              const nextCounts: Record<string, number> = {
                                ...activeCounts,
                                [vid]: Math.max(0, vph),
                              };
                              const nextSum = Object.values(nextCounts).reduce(
                                (a, b) => a + (b || 0),
                                0
                              );
                              commitProject((prev) => ({
                                ...prev,
                                demand: {
                                  ...prev.demand,
                                  flows: prev.demand.flows.map((f) =>
                                    f.id === flow.id
                                      ? {
                                          ...f,
                                          vehicle_counts: nextCounts,
                                          vehs_per_hour: nextSum,
                                        }
                                      : f
                                  ),
                                },
                              }));
                            };

                            return (
                              <div
                                key={flow.id}
                                style={{
                                  display: 'flex',
                                  flexDirection: 'column',
                                  gap: '5px',
                                  padding: '6px',
                                  borderRadius: '7px',
                                  border: isCustom
                                    ? '1px solid rgba(56, 189, 248, 0.4)'
                                    : '1px solid #1e293b',
                                  backgroundColor: '#0b1120',
                                }}
                              >
                                <div
                                  className="ne-flow-row"
                                  style={{ padding: 0, border: 'none', background: 'transparent' }}
                                >
                                  <select
                                    value={flow.from}
                                    onChange={(e) => {
                                      const val = e.target.value;
                                      commitProject((prev) => ({
                                        ...prev,
                                        demand: {
                                          ...prev.demand,
                                          flows: prev.demand.flows.map((f) =>
                                            f.id === flow.id ? { ...f, from: val } : f
                                          ),
                                        },
                                      }));
                                    }}
                                  >
                                    {boundaryJunctions.map((j) => (
                                      <option key={j.id} value={j.id}>
                                        {j.id}
                                      </option>
                                    ))}
                                  </select>
                                  <span style={{ color: '#64748b' }}>→</span>
                                  <select
                                    value={flow.to}
                                    onChange={(e) => {
                                      const val = e.target.value;
                                      commitProject((prev) => ({
                                        ...prev,
                                        demand: {
                                          ...prev.demand,
                                          flows: prev.demand.flows.map((f) =>
                                            f.id === flow.id ? { ...f, to: val } : f
                                          ),
                                        },
                                      }));
                                    }}
                                  >
                                    {boundaryJunctions.map((j) => (
                                      <option key={j.id} value={j.id}>
                                        {j.id}
                                      </option>
                                    ))}
                                  </select>
                                  <span
                                    className="ne-mono"
                                    style={{
                                      fontSize: '11px',
                                      fontWeight: 700,
                                      color: '#6ee7b7',
                                      marginLeft: 'auto',
                                    }}
                                    title="Cumulative vehicles/hr for this O-D flow"
                                  >
                                    {cumVph.toLocaleString()}
                                  </span>
                                  {flow.from === flow.to && (
                                    <span
                                      style={{
                                        fontSize: '9px',
                                        fontWeight: 700,
                                        color: '#fbbf24',
                                        backgroundColor: 'rgba(245, 158, 11, 0.16)',
                                        border: '1px solid rgba(245, 158, 11, 0.4)',
                                        borderRadius: '4px',
                                        padding: '1px 4px',
                                      }}
                                      title="Same-origin U-turn flow"
                                    >
                                      U
                                    </span>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExpandedFlowId(isExpanded ? null : flow.id)
                                    }
                                    className="ne-link-btn ne-link-sky"
                                    style={{ fontSize: '10px', padding: '2px 5px' }}
                                    title="Edit per-vehicle-type veh/h for this O-D flow"
                                  >
                                    {isExpanded ? 'Hide' : isCustom ? 'Custom' : 'Edit'}
                                  </button>
                                  <button
                                    onClick={() =>
                                      commitProject((prev) => ({
                                        ...prev,
                                        demand: {
                                          ...prev.demand,
                                          flows: prev.demand.flows.filter((f) => f.id !== flow.id),
                                        },
                                      }))
                                    }
                                    className="ne-link-btn ne-link-rose"
                                    title="Remove flow"
                                  >
                                    <Trash2 size={12} />
                                  </button>
                                </div>

                                {isExpanded && (
                                  <div
                                    style={{
                                      borderTop: '1px solid #1e293b',
                                      paddingTop: '6px',
                                      display: 'flex',
                                      flexDirection: 'column',
                                      gap: '4px',
                                    }}
                                  >
                                    <div className="ne-section-head">
                                      <span style={{ fontSize: '10px', color: '#94a3b8' }}>
                                        {isCustom
                                          ? 'Custom veh/h for this flow'
                                          : 'Using network volumes (edit to customize)'}
                                      </span>
                                      {isCustom && (
                                        <button
                                          type="button"
                                          onClick={() =>
                                            commitProject((prev) => ({
                                              ...prev,
                                              demand: {
                                                ...prev.demand,
                                                flows: prev.demand.flows.map((f) =>
                                                  f.id === flow.id
                                                    ? {
                                                        ...f,
                                                        vehicle_counts: null,
                                                        vehs_per_hour: defaultTotal,
                                                      }
                                                    : f
                                                ),
                                              },
                                            }))
                                          }
                                          className="ne-link-btn ne-link-amber"
                                          style={{ fontSize: '10px' }}
                                        >
                                          Reset to Default
                                        </button>
                                      )}
                                    </div>
                                    <div className="ne-grid-2">
                                      {VEHICLE_TYPE_CATALOG.map((vt) => (
                                        <label
                                          key={vt.id}
                                          className="ne-field"
                                          style={{ gap: '2px' }}
                                        >
                                          <span
                                            style={{
                                              fontSize: '10px',
                                              color: '#cbd5e1',
                                              display: 'flex',
                                              alignItems: 'center',
                                              gap: '4px',
                                            }}
                                          >
                                            <span
                                              style={{
                                                width: '6px',
                                                height: '6px',
                                                borderRadius: '50%',
                                                backgroundColor: vt.color,
                                              }}
                                            />
                                            {vt.label}
                                          </span>
                                          <NumericInput
                                            min={0}
                                            max={20000}
                                            step={10}
                                            fallback={0}
                                            value={Math.round(activeCounts[vt.id] ?? 0)}
                                            onCommit={(v) => setFlowVehicleCount(vt.id, v)}
                                            className="ne-input ne-input-full ne-mono"
                                            style={{ padding: '2px 5px', fontSize: '11px' }}
                                          />
                                        </label>
                                      ))}
                                    </div>
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </>
                    );
                  })()}
                </div>

                {activeRecord && !activeRecord.read_only && (
                  <div className="ne-subtle-divider">
                    <button onClick={handleDeleteCurrentNetwork} className="ne-btn ne-btn-danger">
                      Delete Saved Network
                    </button>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Bottom Validation & Warnings Panel */}
          {(issues.length > 0 || warnings.length > 0) && (
            <div className="ne-validation-panel">
              {issues.map((iss, idx) => (
                <button
                  key={`${iss.code}-${idx}`}
                  onClick={() => focusIssue(iss)}
                  className="ne-issue-btn"
                >
                  <AlertCircle size={14} color="#fb7185" style={{ flexShrink: 0, marginTop: '1px' }} />
                  <span>{iss.message}</span>
                </button>
              ))}
              {warnings.map((w, idx) => (
                <div key={idx} className="ne-warning-item">
                  <AlertTriangle size={14} color="#fbbf24" style={{ flexShrink: 0, marginTop: '1px' }} />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
};
