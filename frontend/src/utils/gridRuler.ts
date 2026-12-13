export interface GridRulerOptions {
  width: number;
  height: number;
  camX: number;
  camY: number;
  zoom: number;
  theme: 'dark' | 'light';
  topOffsetPx?: number;
  leftOffsetPx?: number;
}

const MAJOR_CANDIDATES_M = [10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000];

export function chooseGridStep(zoom: number): { minor: number; major: number } {
  const safeZoom = Math.max(0.05, zoom);
  let major = MAJOR_CANDIDATES_M[MAJOR_CANDIDATES_M.length - 1];
  for (const m of MAJOR_CANDIDATES_M) {
    if (m * safeZoom >= 78) {
      major = m;
      break;
    }
  }
  let minor = major;
  if (major % 5 === 0 && (major / 5) * safeZoom >= 14) {
    minor = major / 5;
  } else if (major % 2 === 0 && (major / 2) * safeZoom >= 14) {
    minor = major / 2;
  }
  return { minor, major };
}

export function formatDistanceMeters(m: number): string {
  const rounded = Math.round(m);
  if (Math.abs(rounded) >= 1000) {
    if (rounded % 1000 === 0) return `${rounded / 1000}km`;
    if (rounded % 100 === 0) return `${(rounded / 1000).toFixed(1)}km`;
  }
  return `${rounded}m`;
}

export function drawDistanceGrid(ctx: CanvasRenderingContext2D, opts: GridRulerOptions): void {
  const { width, height, camX, camY, zoom, theme } = opts;
  if (width <= 0 || height <= 0 || zoom <= 0) return;

  const topOffset = opts.topOffsetPx ?? 6;
  const leftOffset = opts.leftOffsetPx ?? 6;
  const sx = (wx: number) => (wx - camX) * zoom + width / 2;
  const sy = (wy: number) => -(wy - camY) * zoom + height / 2;

  const minX = camX - width / (2 * zoom);
  const maxX = camX + width / (2 * zoom);
  const minY = camY - height / (2 * zoom);
  const maxY = camY + height / (2 * zoom);

  const { minor, major } = chooseGridStep(zoom);
  const startX = Math.floor(minX / minor) * minor;
  const startY = Math.floor(minY / minor) * minor;

  const isDark = theme === 'dark';
  const minorColor = isDark ? 'rgba(148, 163, 184, 0.06)' : 'rgba(120, 95, 65, 0.055)';
  const majorColor = isDark ? 'rgba(148, 163, 184, 0.16)' : 'rgba(120, 95, 65, 0.13)';
  const axisColor = isDark ? 'rgba(56, 189, 248, 0.28)' : 'rgba(120, 95, 65, 0.24)';
  const labelBg = isDark ? 'rgba(15, 23, 42, 0.78)' : 'rgba(232, 224, 210, 0.82)';
  const labelText = isDark ? '#94a3b8' : '#6b573c';
  const axisLabelText = isDark ? '#38bdf8' : '#4a3a26';

  ctx.save();

  // Vertical lines
  for (let x = startX; x <= maxX + minor * 0.5; x += minor) {
    const snapped = Math.round(x * 1000) / 1000;
    const isAxis = Math.abs(snapped) < 1e-6;
    const isMajor = Math.abs(snapped % major) < 1e-6;
    const px = sx(snapped);
    ctx.strokeStyle = isAxis ? axisColor : isMajor ? majorColor : minorColor;
    ctx.lineWidth = isAxis ? 1.25 : isMajor ? 1 : 0.75;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, height);
    ctx.stroke();
  }

  // Horizontal lines
  for (let y = startY; y <= maxY + minor * 0.5; y += minor) {
    const snapped = Math.round(y * 1000) / 1000;
    const isAxis = Math.abs(snapped) < 1e-6;
    const isMajor = Math.abs(snapped % major) < 1e-6;
    const py = sy(snapped);
    ctx.strokeStyle = isAxis ? axisColor : isMajor ? majorColor : minorColor;
    ctx.lineWidth = isAxis ? 1.25 : isMajor ? 1 : 0.75;
    ctx.beginPath();
    ctx.moveTo(0, py);
    ctx.lineTo(width, py);
    ctx.stroke();
  }

  // Distance labels on major grid lines
  ctx.font = '600 10px JetBrains Mono, ui-monospace, monospace';

  // X-axis distance labels along top margin
  const firstMajorX = Math.ceil(minX / major) * major;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (let x = firstMajorX; x <= maxX; x += major) {
    const px = sx(x);
    if (px < leftOffset + 48 || px > width - 28) continue;
    const text = formatDistanceMeters(x);
    const tw = ctx.measureText(text).width + 6;
    ctx.fillStyle = labelBg;
    ctx.fillRect(px - tw / 2, topOffset, tw, 14);
    ctx.fillStyle = Math.abs(x) < 1e-6 ? axisLabelText : labelText;
    ctx.fillText(text, px, topOffset + 2);
  }

  // Y-axis distance labels along left margin
  const firstMajorY = Math.ceil(minY / major) * major;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (let y = firstMajorY; y <= maxY; y += major) {
    const py = sy(y);
    if (py < topOffset + 22 || py > height - 24) continue;
    const text = formatDistanceMeters(y);
    const tw = ctx.measureText(text).width + 6;
    ctx.fillStyle = labelBg;
    ctx.fillRect(leftOffset, py - 7, tw, 14);
    ctx.fillStyle = Math.abs(y) < 1e-6 ? axisLabelText : labelText;
    ctx.fillText(text, leftOffset + 3, py);
  }

  ctx.restore();
}
