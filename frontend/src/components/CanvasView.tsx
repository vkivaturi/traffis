import React, { useRef, useEffect, useState } from 'react';
import type { Vehicle, CameraState, TrafficLightData, ScenarioMetadata, NetworkInfo } from '../types/simulation';
import { ZoomIn, ZoomOut, Maximize2, Crosshair } from 'lucide-react';
import { renderGeometryNetwork, type LabelHitRect } from '../utils/geometryRenderer';

interface CanvasViewProps {
  vehicles: Vehicle[];
  camera: CameraState;
  setCamera: React.Dispatch<React.SetStateAction<CameraState>>;
  selectedVehicleId: string | null;
  onSelectVehicle: (id: string | null) => void;
  trafficLight?: TrafficLightData;
  scenario?: ScenarioMetadata | null;
  scenarioId?: string | null;
  networkInfo?: NetworkInfo | null;
}

interface InterpolatedVehicle {
  currentX: number;
  currentY: number;
  targetX: number;
  targetY: number;
  speed: number;
  speed_kmh: number;
  acceleration: number;
  angle: number;
  currentAngle: number;
  direction?: string;
  type: string;
  color: string;
  length: number;
  width: number;
  lane_index: number;
  leader_id?: string | null;
  leader_dist?: number | null;
}

// ----------------------------------------------------
// SCENARIO 1: STRAIGHT HIGHWAY RENDERER
// ----------------------------------------------------
const renderStraightHighway = (
  ctx: CanvasRenderingContext2D,
  worldToScreenX: (x: number) => number,
  worldToScreenY: (y: number) => number,
  zoom: number,
  width: number,
  trafficLight?: TrafficLightData
) => {
  const roadScreenX1 = worldToScreenX(0);
  const roadScreenX2 = worldToScreenX(1000);
  const roadScreenYTop = worldToScreenY(6.4); // Westbound outer edge (+Y)
  const roadScreenYBottom = worldToScreenY(-6.4); // Eastbound outer edge (-Y)
  const roadScreenHeight = roadScreenYBottom - roadScreenYTop;
  const roadScreenWidth = roadScreenX2 - roadScreenX1;

  // Embankment / Shoulders
  const shoulderH = 4 * zoom;
  ctx.fillStyle = '#cfc7ba';
  ctx.fillRect(roadScreenX1 - 20 * zoom, roadScreenYTop - shoulderH, roadScreenWidth + 40 * zoom, shoulderH);
  ctx.fillRect(roadScreenX1 - 20 * zoom, roadScreenYBottom, roadScreenWidth + 40 * zoom, shoulderH);

  // Asphalt base
  const roadGrad = ctx.createLinearGradient(0, roadScreenYTop, 0, roadScreenYBottom);
  roadGrad.addColorStop(0, '#1c2230');
  roadGrad.addColorStop(0.5, '#1e2535');
  roadGrad.addColorStop(1, '#1a202c');
  ctx.fillStyle = roadGrad;
  ctx.fillRect(roadScreenX1, roadScreenYTop, roadScreenWidth, roadScreenHeight);

  // Lane dividers & Highway Median
  const wbDivY = worldToScreenY(3.2);
  const medianY = worldToScreenY(0.0);
  const ebDivY = worldToScreenY(-3.2);

  // Draw dashed lane dividers
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.7)';
  ctx.lineWidth = Math.max(1, 0.2 * zoom);
  ctx.setLineDash([0.8 * zoom, 1.2 * zoom]);

  ctx.beginPath();
  ctx.moveTo(roadScreenX1, wbDivY);
  ctx.lineTo(roadScreenX2, wbDivY);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(roadScreenX1, ebDivY);
  ctx.lineTo(roadScreenX2, ebDivY);
  ctx.stroke();

  ctx.setLineDash([]);

  // Center Median: Double Solid Yellow Lines
  const medianOffsetPx = Math.max(1.5, 0.2 * zoom);
  ctx.strokeStyle = '#f59e0b';
  ctx.lineWidth = Math.max(1.5, 0.25 * zoom);

  ctx.beginPath();
  ctx.moveTo(roadScreenX1, medianY - medianOffsetPx);
  ctx.lineTo(roadScreenX2, medianY - medianOffsetPx);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(roadScreenX1, medianY + medianOffsetPx);
  ctx.lineTo(roadScreenX2, medianY + medianOffsetPx);
  ctx.stroke();

  // Road outer edge lines (Solid White)
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = Math.max(1.5, 0.25 * zoom);

  ctx.beginPath();
  ctx.moveTo(roadScreenX1, roadScreenYTop);
  ctx.lineTo(roadScreenX2, roadScreenYTop);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(roadScreenX1, roadScreenYBottom);
  ctx.lineTo(roadScreenX2, roadScreenYBottom);
  ctx.stroke();

  // Lane direction markings
  const laneH = roadScreenHeight / 4;
  if (zoom > 4) {
    ctx.fillStyle = 'rgba(255, 255, 255, 0.16)';
    ctx.font = `700 ${Math.max(10, Math.min(15, 1.1 * zoom))}px Inter, sans-serif`;
    ctx.textAlign = 'left';

    for (let mx = 60; mx <= 940; mx += 160) {
      const sx = worldToScreenX(mx);
      if (sx > -100 && sx < width + 100) {
        ctx.fillText('EB L0 (Slow) →', sx, roadScreenYTop + laneH * 0.65);
        ctx.fillText('EB L1 (Fast) →', sx, roadScreenYTop + laneH * 1.65);
        ctx.fillText('← WB L1 (Fast)', sx, roadScreenYTop + laneH * 2.65);
        ctx.fillText('← WB L0 (Slow)', sx, roadScreenYTop + laneH * 3.65);
      }
    }
  }

  // Distance markers
  for (let m = 0; m <= 1000; m += 50) {
    const mx = worldToScreenX(m);
    if (mx < -50 || mx > width + 50) continue;

    const isMajor = m % 100 === 0;
    ctx.strokeStyle = isMajor ? 'rgba(74, 44, 17, 0.45)' : 'rgba(120, 95, 65, 0.2)';
    ctx.lineWidth = isMajor ? 2 : 1;

    ctx.beginPath();
    ctx.moveTo(mx, roadScreenYTop - 6);
    ctx.lineTo(mx, roadScreenYBottom + 6);
    ctx.stroke();

    ctx.fillStyle = isMajor ? '#4a2c11' : '#5c5243';
    ctx.font = `700 ${isMajor ? 11 : 9}px JetBrains Mono, monospace`;
    ctx.textAlign = 'center';
    ctx.fillText(`${m}m`, mx, roadScreenYBottom + 20);
  }

  // 0m & 1000m Terminus Gates (Left-Hand Traffic: EB Top [+Y], WB Bottom [-Y])
  if (roadScreenX1 > -200 && roadScreenX1 < width + 200) {
    const ebHeight = medianY - roadScreenYTop;
    const wbHeight = roadScreenYBottom - medianY;

    // EB Start (Top half, Green)
    ctx.fillStyle = 'rgba(16, 185, 129, 0.2)';
    ctx.fillRect(roadScreenX1 - 4, roadScreenYTop, 8, ebHeight);
    ctx.strokeStyle = '#10b981';
    ctx.lineWidth = 3;
    ctx.strokeRect(roadScreenX1 - 4, roadScreenYTop, 8, ebHeight);

    // WB Arrival (Bottom half, Rose)
    ctx.fillStyle = 'rgba(244, 63, 94, 0.2)';
    ctx.fillRect(roadScreenX1 - 4, medianY, 8, wbHeight);
    ctx.strokeStyle = '#f43f5e';
    ctx.lineWidth = 3;
    ctx.strokeRect(roadScreenX1 - 4, medianY, 8, wbHeight);

    ctx.fillStyle = '#10b981';
    ctx.font = '800 11px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('EB START [0m] →', roadScreenX1, roadScreenYTop - 14);

    ctx.fillStyle = '#f43f5e';
    ctx.fillText('← WB ARRIVAL [0m]', roadScreenX1, roadScreenYBottom + 20);
  }

  if (roadScreenX2 > -200 && roadScreenX2 < width + 200) {
    const ebHeight = medianY - roadScreenYTop;
    const wbHeight = roadScreenYBottom - medianY;

    // EB Arrival (Top half, Rose)
    ctx.fillStyle = 'rgba(244, 63, 94, 0.2)';
    ctx.fillRect(roadScreenX2 - 4, roadScreenYTop, 8, ebHeight);
    ctx.strokeStyle = '#f43f5e';
    ctx.lineWidth = 3;
    ctx.strokeRect(roadScreenX2 - 4, roadScreenYTop, 8, ebHeight);

    // WB Start (Bottom half, Green)
    ctx.fillStyle = 'rgba(16, 185, 129, 0.2)';
    ctx.fillRect(roadScreenX2 - 4, medianY, 8, wbHeight);
    ctx.strokeStyle = '#10b981';
    ctx.lineWidth = 3;
    ctx.strokeRect(roadScreenX2 - 4, medianY, 8, wbHeight);

    ctx.fillStyle = '#f43f5e';
    ctx.font = '800 11px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('EB ARRIVAL [1000m] →', roadScreenX2, roadScreenYTop - 14);

    ctx.fillStyle = '#10b981';
    ctx.fillText('← WB START [1000m]', roadScreenX2, roadScreenYBottom + 20);
  }

  // Traffic Signal Gantry at 500m
  const tlX = trafficLight?.x ?? 500.0;
  const tlScreenX = worldToScreenX(tlX);
  const tlState = trafficLight?.state ?? 'green';
  const tlColorHex = tlState === 'green' ? '#10b981' : tlState === 'yellow' ? '#f59e0b' : '#ef4444';

  if (tlScreenX > -250 && tlScreenX < width + 250) {
    // Glow
    if (zoom > 2) {
      const glowGrad = ctx.createRadialGradient(tlScreenX, medianY, 5, tlScreenX, medianY, Math.max(30, 20 * zoom));
      glowGrad.addColorStop(0, tlState === 'green' ? 'rgba(16, 185, 129, 0.26)' : tlState === 'yellow' ? 'rgba(245, 158, 11, 0.32)' : 'rgba(239, 68, 68, 0.38)');
      glowGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = glowGrad;
      ctx.fillRect(tlScreenX - 30 * zoom, roadScreenYTop - 4, 60 * zoom, roadScreenHeight + 8);
    }

    // Stop lines (EB in top half roadScreenYTop to medianY; WB in bottom half medianY to roadScreenYBottom)
    const ebStopLineScreenX = worldToScreenX(tlX - 2.5);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(ebStopLineScreenX - Math.max(2, 0.3 * zoom), roadScreenYTop, Math.max(3.5, 0.6 * zoom), medianY - roadScreenYTop);

    const wbStopLineScreenX = worldToScreenX(tlX + 2.5);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(wbStopLineScreenX - Math.max(2, 0.3 * zoom), medianY, Math.max(3.5, 0.6 * zoom), roadScreenYBottom - medianY);

    // Overhead Gantry Structure
    const gantryTop = roadScreenYTop - 28;
    const gantryBottom = roadScreenYBottom + 12;
    const gantryBeamW = Math.max(5, 0.7 * zoom);

    ctx.fillStyle = '#1e293b';
    ctx.fillRect(tlScreenX - gantryBeamW / 2, gantryTop, gantryBeamW, gantryBottom - gantryTop);
    ctx.strokeStyle = '#475569';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(tlScreenX - gantryBeamW / 2, gantryTop, gantryBeamW, gantryBottom - gantryTop);

    // Signal Lamps
    const laneCentersY = [
      roadScreenYTop + laneH * 0.5,
      roadScreenYTop + laneH * 1.5,
      roadScreenYTop + laneH * 2.5,
      roadScreenYTop + laneH * 3.5,
    ];

    laneCentersY.forEach((sy) => {
      const headW = 12;
      const headH = 26;
      ctx.fillStyle = '#0f172a';
      ctx.strokeStyle = '#334155';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(tlScreenX - headW / 2, sy - headH / 2, headW, headH, 3);
      ctx.fill();
      ctx.stroke();

      const lampRadius = 3;
      // Red
      ctx.fillStyle = tlState === 'red' ? '#ef4444' : '#450a0a';
      ctx.beginPath();
      ctx.arc(tlScreenX, sy - 7, lampRadius, 0, Math.PI * 2);
      ctx.fill();

      // Yellow
      ctx.fillStyle = tlState === 'yellow' ? '#f59e0b' : '#451a03';
      ctx.beginPath();
      ctx.arc(tlScreenX, sy, lampRadius, 0, Math.PI * 2);
      ctx.fill();

      // Green
      ctx.fillStyle = tlState === 'green' ? '#10b981' : '#064e3b';
      ctx.beginPath();
      ctx.arc(tlScreenX, sy + 7, lampRadius, 0, Math.PI * 2);
      ctx.fill();
    });

    // Status tag
    const tagY = gantryTop - 18;
    const tagText = `SIGNAL: ${tlState.toUpperCase()} [${trafficLight?.phase_remaining.toFixed(1) ?? '0'}s]`;
    ctx.font = '800 11px JetBrains Mono, monospace';
    const tagMetrics = ctx.measureText(tagText);
    const tagW = tagMetrics.width + 16;
    const tagH = 22;

    ctx.fillStyle = 'rgba(11, 15, 25, 0.85)';
    ctx.strokeStyle = tlColorHex;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(tlScreenX - tagW / 2, tagY - tagH / 2, tagW, tagH, 6);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = tlColorHex;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(tagText, tlScreenX, tagY);
    ctx.textBaseline = 'alphabetic';
  }
};

// ----------------------------------------------------
// SCENARIO 2: 3-WAY T-INTERSECTION RENDERER
// ----------------------------------------------------
const renderThreeWayIntersection = (
  ctx: CanvasRenderingContext2D,
  worldToScreenX: (x: number) => number,
  worldToScreenY: (y: number) => number,
  zoom: number,
  trafficLight?: TrafficLightData
) => {
  const sxWestEnd = worldToScreenX(-250);
  const sxEastEnd = worldToScreenX(250);
  const sxCenter = worldToScreenX(0);
  const sxNorthLeft = worldToScreenX(-6.4);
  const sxNorthRight = worldToScreenX(6.4);

  const syCenter = worldToScreenY(0);
  const syNorthEnd = worldToScreenY(250);
  const syRoadTop = worldToScreenY(6.4);
  const syRoadBottom = worldToScreenY(-6.4);

  // 1. Embankment Shoulders
  const shoulderPx = Math.max(3, 4 * zoom);
  ctx.fillStyle = '#cfc7ba';
  ctx.fillRect(sxWestEnd, syRoadTop - shoulderPx, sxNorthLeft - sxWestEnd, shoulderPx);
  ctx.fillRect(sxNorthRight, syRoadTop - shoulderPx, sxEastEnd - sxNorthRight, shoulderPx);
  ctx.fillRect(sxWestEnd, syRoadBottom, sxEastEnd - sxWestEnd, shoulderPx);
  ctx.fillRect(sxNorthLeft - shoulderPx, syNorthEnd, shoulderPx, syRoadTop - syNorthEnd);
  ctx.fillRect(sxNorthRight, syNorthEnd, shoulderPx, syRoadTop - syNorthEnd);

  // 2. Asphalt Base
  const horizGrad = ctx.createLinearGradient(0, syRoadTop, 0, syRoadBottom);
  horizGrad.addColorStop(0, '#1c2230');
  horizGrad.addColorStop(0.5, '#1e2535');
  horizGrad.addColorStop(1, '#1a202c');
  ctx.fillStyle = horizGrad;
  ctx.fillRect(sxWestEnd, syRoadTop, sxEastEnd - sxWestEnd, syRoadBottom - syRoadTop);

  ctx.fillStyle = '#1e2535';
  ctx.fillRect(sxNorthLeft, syNorthEnd, sxNorthRight - sxNorthLeft, syRoadTop - syNorthEnd);

  // 3. Lane dashed dividers
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.7)';
  ctx.lineWidth = Math.max(1, 0.2 * zoom);
  ctx.setLineDash([0.8 * zoom, 1.2 * zoom]);

  const sxWestStop = worldToScreenX(-10.4);
  const syWbDiv = worldToScreenY(3.2);
  const syEbDiv = worldToScreenY(-3.2);

  ctx.beginPath();
  ctx.moveTo(sxWestEnd, syWbDiv);
  ctx.lineTo(sxWestStop, syWbDiv);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxWestEnd, syEbDiv);
  ctx.lineTo(sxWestStop, syEbDiv);
  ctx.stroke();

  const sxEastStop = worldToScreenX(10.4);
  ctx.beginPath();
  ctx.moveTo(sxEastStop, syWbDiv);
  ctx.lineTo(sxEastEnd, syWbDiv);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxEastStop, syEbDiv);
  ctx.lineTo(sxEastEnd, syEbDiv);
  ctx.stroke();

  const syNorthStop = worldToScreenY(10.4);
  const sxNorthDivLeft = worldToScreenX(-3.2);
  const sxNorthDivRight = worldToScreenX(3.2);

  ctx.beginPath();
  ctx.moveTo(sxNorthDivLeft, syNorthEnd);
  ctx.lineTo(sxNorthDivLeft, syNorthStop);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxNorthDivRight, syNorthEnd);
  ctx.lineTo(sxNorthDivRight, syNorthStop);
  ctx.stroke();

  ctx.setLineDash([]);

  // 4. Center Medians (Double Solid Yellow Lines)
  const medPx = Math.max(1.5, 0.2 * zoom);
  ctx.strokeStyle = '#f59e0b';
  ctx.lineWidth = Math.max(1.5, 0.25 * zoom);

  ctx.beginPath();
  ctx.moveTo(sxWestEnd, syCenter - medPx);
  ctx.lineTo(sxWestStop, syCenter - medPx);
  ctx.moveTo(sxWestEnd, syCenter + medPx);
  ctx.lineTo(sxWestStop, syCenter + medPx);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxEastStop, syCenter - medPx);
  ctx.lineTo(sxEastEnd, syCenter - medPx);
  ctx.moveTo(sxEastStop, syCenter + medPx);
  ctx.lineTo(sxEastEnd, syCenter + medPx);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxCenter - medPx, syNorthEnd);
  ctx.lineTo(sxCenter - medPx, syNorthStop);
  ctx.moveTo(sxCenter + medPx, syNorthEnd);
  ctx.lineTo(sxCenter + medPx, syNorthStop);
  ctx.stroke();

  // 5. Outer Curbs / Borders (Solid White)
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = Math.max(1.5, 0.25 * zoom);

  ctx.beginPath();
  ctx.moveTo(sxWestEnd, syRoadBottom);
  ctx.lineTo(sxEastEnd, syRoadBottom);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxWestEnd, syRoadTop);
  ctx.lineTo(sxWestStop, syRoadTop);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxEastStop, syRoadTop);
  ctx.lineTo(sxEastEnd, syRoadTop);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxNorthLeft, syNorthEnd);
  ctx.lineTo(sxNorthLeft, syNorthStop);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxNorthRight, syNorthEnd);
  ctx.lineTo(sxNorthRight, syNorthStop);
  ctx.stroke();

  // Corner Curb Curves
  ctx.beginPath();
  ctx.moveTo(sxWestStop, syRoadTop);
  ctx.quadraticCurveTo(sxNorthLeft, syRoadTop, sxNorthLeft, syNorthStop);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxEastStop, syRoadTop);
  ctx.quadraticCurveTo(sxNorthRight, syRoadTop, sxNorthRight, syNorthStop);
  ctx.stroke();

  // 6. Stop Lines & Crosswalks (Indian Left-Hand Traffic)
  ctx.fillStyle = '#ffffff';
  // West Inbound stop line (Top carriageway: syRoadTop to syCenter)
  ctx.fillRect(sxWestStop - 2, syRoadTop, 4, syCenter - syRoadTop);
  // East Inbound stop line (Bottom carriageway: syCenter to syRoadBottom)
  ctx.fillRect(sxEastStop - 2, syCenter, 4, syRoadBottom - syCenter);
  // North Inbound stop line (Right carriageway: sxCenter to sxNorthRight)
  ctx.fillRect(sxCenter, syNorthStop - 2, sxNorthRight - sxCenter, 4);

  // Zebra crosswalks
  if (zoom > 3) {
    ctx.fillStyle = 'rgba(255, 255, 255, 0.35)';
    const barCount = 4;
    for (let i = 0; i < barCount; i++) {
      const by = syRoadTop + (i + 0.2) * ((syCenter - syRoadTop) / barCount);
      ctx.fillRect(sxWestStop - 8 * (zoom / 4), by, 6 * (zoom / 4), ((syCenter - syRoadTop) / barCount) * 0.6);
    }
    for (let i = 0; i < barCount; i++) {
      const by = syCenter + (i + 0.2) * ((syRoadBottom - syCenter) / barCount);
      ctx.fillRect(sxEastStop + 2 * (zoom / 4), by, 6 * (zoom / 4), ((syRoadBottom - syCenter) / barCount) * 0.6);
    }
    for (let i = 0; i < barCount; i++) {
      const bx = sxCenter + (i + 0.2) * ((sxNorthRight - sxCenter) / barCount);
      ctx.fillRect(bx, syNorthStop + 2 * (zoom / 4), ((sxNorthRight - sxCenter) / barCount) * 0.6, 6 * (zoom / 4));
    }
  }

  // 7. Distance markers along arms
  const drawDistBadge = (sx: number, sy: number, label: string) => {
    ctx.fillStyle = '#38bdf8';
    ctx.font = '700 9px JetBrains Mono, monospace';
    ctx.textAlign = 'center';
    ctx.fillText(label, sx, sy);
  };

  for (let d = -250; d <= -50; d += 50) {
    const mx = worldToScreenX(d);
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.4)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(mx, syRoadTop - 4);
    ctx.lineTo(mx, syRoadBottom + 4);
    ctx.stroke();
    drawDistBadge(mx, syRoadBottom + 16, `${d}m`);
  }

  for (let d = 50; d <= 250; d += 50) {
    const mx = worldToScreenX(d);
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.4)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(mx, syRoadTop - 4);
    ctx.lineTo(mx, syRoadBottom + 4);
    ctx.stroke();
    drawDistBadge(mx, syRoadBottom + 16, `+${d}m`);
  }

  for (let d = 50; d <= 250; d += 50) {
    const my = worldToScreenY(d);
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.4)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(sxNorthLeft - 4, my);
    ctx.lineTo(sxNorthRight + 4, my);
    ctx.stroke();
    drawDistBadge(sxNorthRight + 22, my + 3, `N+${d}m`);
  }

  // Terminus Gates (LHT: West Inbound Top, East Inbound Bottom, North Inbound Right)
  ctx.fillStyle = '#10b981';
  ctx.font = '800 10px Inter, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('WEST INBOUND [-250m] →', sxWestEnd + 70, syRoadTop - 12);
  ctx.fillText('← EAST INBOUND [+250m]', sxEastEnd - 70, syRoadBottom + 26);
  ctx.fillText('↓ NORTH INBOUND [+250m]', sxNorthRight + 40, syNorthEnd - 12);

  // 8. Traffic Signal Lights at Intersection
  const tlState = trafficLight?.state ?? 'green';
  const phaseIdx = trafficLight?.phase_index ?? 0;

  const raw = trafficLight?.raw_state ?? '';

  // 3-way link indices:
  // [0: EB->WB s, 1: EB->WB s, 2: EB->NB r (Right Turn), 3: NB->EB l, 4: NB->EB l, 5: NB->WB r, 6: WB->NB l, 7: WB->EB s, 8: WB->EB s]
  const isWestGreen = raw ? (raw[7] === 'G' || raw[7] === 'g') : (phaseIdx === 0);
  const isWestYellow = raw ? (raw[7] === 'y' || raw[7] === 'Y') : (phaseIdx === 1);

  const isEastThruGreen = raw ? (raw[0] === 'G' || raw[0] === 'g') : (phaseIdx === 0 || phaseIdx === 2);
  const isEastThruYellow = raw ? (raw[0] === 'y' || raw[0] === 'Y') : (phaseIdx === 1 || phaseIdx === 3);

  const isEastRightGreen = raw ? (raw[2] === 'G' || raw[2] === 'g') : (phaseIdx === 2);
  const isEastRightYellow = raw ? (raw[2] === 'y' || raw[2] === 'Y') : (phaseIdx === 3);

  const isNorthGreen = raw ? (raw[3] === 'G' || raw[3] === 'g') : (phaseIdx === 4);
  const isNorthYellow = raw ? (raw[3] === 'y' || raw[3] === 'Y') : (phaseIdx === 5);

  const renderSignalHead = (x: number, y: number, r: boolean, yl: boolean, g: boolean, label: string) => {
    const sw = 14;
    const sh = 30;
    ctx.fillStyle = '#0f172a';
    ctx.strokeStyle = '#334155';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(x - sw / 2, y - sh / 2, sw, sh, 4);
    ctx.fill();
    ctx.stroke();

    const lr = 3.2;
    ctx.fillStyle = r ? '#ef4444' : '#450a0a';
    if (r) {
      ctx.shadowColor = '#ef4444';
      ctx.shadowBlur = 8;
    }
    ctx.beginPath();
    ctx.arc(x, y - 8, lr, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;

    ctx.fillStyle = yl ? '#f59e0b' : '#451a03';
    if (yl) {
      ctx.shadowColor = '#f59e0b';
      ctx.shadowBlur = 8;
    }
    ctx.beginPath();
    ctx.arc(x, y, lr, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;

    ctx.fillStyle = g ? '#10b981' : '#064e3b';
    if (g) {
      ctx.shadowColor = '#10b981';
      ctx.shadowBlur = 8;
    }
    ctx.beginPath();
    ctx.arc(x, y + 8, lr, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;

    if (zoom > 3) {
      ctx.fillStyle = g ? '#38bdf8' : '#94a3b8';
      ctx.font = '700 8px Inter, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(label, x, y + sh / 2 + 10);
    }
  };

  // West Inbound Signal
  renderSignalHead(
    sxWestStop - 14,
    syRoadTop + 14,
    !isWestGreen && !isWestYellow,
    isWestYellow,
    isWestGreen,
    'WEST'
  );

  // East Inbound Straight (Thru) Signal (outer lane)
  renderSignalHead(
    sxEastStop + 14,
    syRoadBottom - 10,
    !isEastThruGreen && !isEastThruYellow,
    isEastThruYellow,
    isEastThruGreen,
    'EAST THRU'
  );

  // East Inbound Dedicated Right Turn Signal (median lane, turning North)
  renderSignalHead(
    sxEastStop + 14,
    syCenter + 16,
    !isEastRightGreen && !isEastRightYellow,
    isEastRightYellow,
    isEastRightGreen,
    'EAST ↱'
  );

  // North Inbound Signal
  renderSignalHead(
    sxNorthRight + 14,
    syNorthStop + 14,
    !isNorthGreen && !isNorthYellow,
    isNorthYellow,
    isNorthGreen,
    'NORTH'
  );

  // Intersection Center Glow
  const activeColor =
    isWestGreen || isEastThruGreen || isEastRightGreen || isNorthGreen
      ? '#10b981'
      : isWestYellow || isEastThruYellow || isEastRightYellow || isNorthYellow
      ? '#f59e0b'
      : '#ef4444';
  if (zoom > 2) {
    const juncGlow = ctx.createRadialGradient(sxCenter, syCenter, 5, sxCenter, syCenter, 40 * zoom);
    juncGlow.addColorStop(0, `${activeColor}33`);
    juncGlow.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = juncGlow;
    ctx.fillRect(sxCenter - 40 * zoom, syCenter - 40 * zoom, 80 * zoom, 80 * zoom);
  }

  // Floating Signal Status Tag
  const tagText = trafficLight?.phase_name
    ? `${trafficLight.phase_name.toUpperCase()} [${trafficLight.phase_remaining.toFixed(1)}s]`
    : `SIGNAL: ${tlState.toUpperCase()} [${trafficLight?.phase_remaining.toFixed(1) ?? '0'}s]`;

  ctx.font = '800 11px JetBrains Mono, monospace';
  const tagMetrics = ctx.measureText(tagText);
  const tagW = tagMetrics.width + 16;
  const tagH = 22;
  const tagY = syNorthStop - 24;

  ctx.fillStyle = 'rgba(11, 15, 25, 0.85)';
  ctx.strokeStyle = activeColor;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.roundRect(sxCenter - tagW / 2, tagY - tagH / 2, tagW, tagH, 6);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = activeColor;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(tagText, sxCenter, tagY);
  ctx.textBaseline = 'alphabetic';
};

// ----------------------------------------------------
// SCENARIO 3: 4-WAY CROSSROADS INTERSECTION RENDERER
// ----------------------------------------------------
const renderFourWayIntersection = (
  ctx: CanvasRenderingContext2D,
  worldToScreenX: (x: number) => number,
  worldToScreenY: (y: number) => number,
  zoom: number,
  trafficLight?: TrafficLightData
) => {
  const sxWestEnd = worldToScreenX(-250);
  const sxEastEnd = worldToScreenX(250);
  const sxCenter = worldToScreenX(0);
  const sxNorthLeft = worldToScreenX(-6.4);
  const sxNorthRight = worldToScreenX(6.4);
  const sxSouthLeft = worldToScreenX(-6.4);
  const sxSouthRight = worldToScreenX(6.4);

  const syCenter = worldToScreenY(0);
  const syNorthEnd = worldToScreenY(250);
  const sySouthEnd = worldToScreenY(-250);
  const syRoadTop = worldToScreenY(6.4);
  const syRoadBottom = worldToScreenY(-6.4);

  // 1. Embankment Shoulders
  const shoulderPx = Math.max(3, 4 * zoom);
  ctx.fillStyle = '#cfc7ba';
  // Horizontal arms shoulders
  ctx.fillRect(sxWestEnd, syRoadTop - shoulderPx, sxNorthLeft - sxWestEnd, shoulderPx);
  ctx.fillRect(sxNorthRight, syRoadTop - shoulderPx, sxEastEnd - sxNorthRight, shoulderPx);
  ctx.fillRect(sxWestEnd, syRoadBottom, sxSouthLeft - sxWestEnd, shoulderPx);
  ctx.fillRect(sxSouthRight, syRoadBottom, sxEastEnd - sxSouthRight, shoulderPx);
  // North arm shoulders
  ctx.fillRect(sxNorthLeft - shoulderPx, syNorthEnd, shoulderPx, syRoadTop - syNorthEnd);
  ctx.fillRect(sxNorthRight, syNorthEnd, shoulderPx, syRoadTop - syNorthEnd);
  // South arm shoulders
  ctx.fillRect(sxSouthLeft - shoulderPx, syRoadBottom, shoulderPx, sySouthEnd - syRoadBottom);
  ctx.fillRect(sxSouthRight, syRoadBottom, shoulderPx, sySouthEnd - syRoadBottom);

  // 2. Asphalt Base
  const horizGrad = ctx.createLinearGradient(0, syRoadTop, 0, syRoadBottom);
  horizGrad.addColorStop(0, '#1c2230');
  horizGrad.addColorStop(0.5, '#1e2535');
  horizGrad.addColorStop(1, '#1a202c');
  ctx.fillStyle = horizGrad;
  ctx.fillRect(sxWestEnd, syRoadTop, sxEastEnd - sxWestEnd, syRoadBottom - syRoadTop);

  ctx.fillStyle = '#1e2535';
  ctx.fillRect(sxNorthLeft, syNorthEnd, sxNorthRight - sxNorthLeft, syRoadTop - syNorthEnd);
  ctx.fillRect(sxSouthLeft, syRoadBottom, sxSouthRight - sxSouthLeft, sySouthEnd - syRoadBottom);

  // 3. Lane dashed dividers
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.7)';
  ctx.lineWidth = Math.max(1, 0.2 * zoom);
  ctx.setLineDash([0.8 * zoom, 1.2 * zoom]);

  const sxWestStop = worldToScreenX(-10.4);
  const syWbDiv = worldToScreenY(3.2);
  const syEbDiv = worldToScreenY(-3.2);

  ctx.beginPath();
  ctx.moveTo(sxWestEnd, syWbDiv);
  ctx.lineTo(sxWestStop, syWbDiv);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxWestEnd, syEbDiv);
  ctx.lineTo(sxWestStop, syEbDiv);
  ctx.stroke();

  const sxEastStop = worldToScreenX(10.4);
  ctx.beginPath();
  ctx.moveTo(sxEastStop, syWbDiv);
  ctx.lineTo(sxEastEnd, syWbDiv);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxEastStop, syEbDiv);
  ctx.lineTo(sxEastEnd, syEbDiv);
  ctx.stroke();

  const syNorthStop = worldToScreenY(10.4);
  const sxNorthDivLeft = worldToScreenX(-3.2);
  const sxNorthDivRight = worldToScreenX(3.2);

  ctx.beginPath();
  ctx.moveTo(sxNorthDivLeft, syNorthEnd);
  ctx.lineTo(sxNorthDivLeft, syNorthStop);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxNorthDivRight, syNorthEnd);
  ctx.lineTo(sxNorthDivRight, syNorthStop);
  ctx.stroke();

  const sySouthStop = worldToScreenY(-10.4);
  const sxSouthDivLeft = worldToScreenX(-3.2);
  const sxSouthDivRight = worldToScreenX(3.2);

  ctx.beginPath();
  ctx.moveTo(sxSouthDivLeft, sySouthStop);
  ctx.lineTo(sxSouthDivLeft, sySouthEnd);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxSouthDivRight, sySouthStop);
  ctx.lineTo(sxSouthDivRight, sySouthEnd);
  ctx.stroke();

  ctx.setLineDash([]);

  // 4. Center Medians (Double Solid Yellow Lines)
  const medPx = Math.max(1.5, 0.2 * zoom);
  ctx.strokeStyle = '#f59e0b';
  ctx.lineWidth = Math.max(1.5, 0.25 * zoom);

  ctx.beginPath();
  ctx.moveTo(sxWestEnd, syCenter - medPx);
  ctx.lineTo(sxWestStop, syCenter - medPx);
  ctx.moveTo(sxWestEnd, syCenter + medPx);
  ctx.lineTo(sxWestStop, syCenter + medPx);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxEastStop, syCenter - medPx);
  ctx.lineTo(sxEastEnd, syCenter - medPx);
  ctx.moveTo(sxEastStop, syCenter + medPx);
  ctx.lineTo(sxEastEnd, syCenter + medPx);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxCenter - medPx, syNorthEnd);
  ctx.lineTo(sxCenter - medPx, syNorthStop);
  ctx.moveTo(sxCenter + medPx, syNorthEnd);
  ctx.lineTo(sxCenter + medPx, syNorthStop);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxCenter - medPx, sySouthStop);
  ctx.lineTo(sxCenter - medPx, sySouthEnd);
  ctx.moveTo(sxCenter + medPx, sySouthStop);
  ctx.lineTo(sxCenter + medPx, sySouthEnd);
  ctx.stroke();

  // 5. Outer Curbs / Borders (Solid White)
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = Math.max(1.5, 0.25 * zoom);

  // West Arm
  ctx.beginPath();
  ctx.moveTo(sxWestEnd, syRoadTop);
  ctx.lineTo(sxWestStop, syRoadTop);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxWestEnd, syRoadBottom);
  ctx.lineTo(sxWestStop, syRoadBottom);
  ctx.stroke();

  // East Arm
  ctx.beginPath();
  ctx.moveTo(sxEastStop, syRoadTop);
  ctx.lineTo(sxEastEnd, syRoadTop);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxEastStop, syRoadBottom);
  ctx.lineTo(sxEastEnd, syRoadBottom);
  ctx.stroke();

  // North Arm
  ctx.beginPath();
  ctx.moveTo(sxNorthLeft, syNorthEnd);
  ctx.lineTo(sxNorthLeft, syNorthStop);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxNorthRight, syNorthEnd);
  ctx.lineTo(sxNorthRight, syNorthStop);
  ctx.stroke();

  // South Arm
  ctx.beginPath();
  ctx.moveTo(sxSouthLeft, sySouthStop);
  ctx.lineTo(sxSouthLeft, sySouthEnd);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxSouthRight, sySouthStop);
  ctx.lineTo(sxSouthRight, sySouthEnd);
  ctx.stroke();

  // 4 Corner Curb Curves
  ctx.beginPath();
  ctx.moveTo(sxWestStop, syRoadTop);
  ctx.quadraticCurveTo(sxNorthLeft, syRoadTop, sxNorthLeft, syNorthStop);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxEastStop, syRoadTop);
  ctx.quadraticCurveTo(sxNorthRight, syRoadTop, sxNorthRight, syNorthStop);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxWestStop, syRoadBottom);
  ctx.quadraticCurveTo(sxSouthLeft, syRoadBottom, sxSouthLeft, sySouthStop);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(sxEastStop, syRoadBottom);
  ctx.quadraticCurveTo(sxSouthRight, syRoadBottom, sxSouthRight, sySouthStop);
  ctx.stroke();

  // 6. Stop Lines & Crosswalks (Indian Left-Hand Traffic)
  ctx.fillStyle = '#ffffff';
  // West Inbound stop line (Top carriageway: syRoadTop to syCenter)
  ctx.fillRect(sxWestStop - 2, syRoadTop, 4, syCenter - syRoadTop);
  // East Inbound stop line (Bottom carriageway: syCenter to syRoadBottom)
  ctx.fillRect(sxEastStop - 2, syCenter, 4, syRoadBottom - syCenter);
  // North Inbound stop line (Right carriageway: sxCenter to sxNorthRight)
  ctx.fillRect(sxCenter, syNorthStop - 2, sxNorthRight - sxCenter, 4);
  // South Inbound stop line (Left carriageway: sxSouthLeft to sxCenter)
  ctx.fillRect(sxSouthLeft, sySouthStop - 2, sxCenter - sxSouthLeft, 4);

  // Zebra crosswalks
  if (zoom > 3) {
    ctx.fillStyle = 'rgba(255, 255, 255, 0.35)';
    const barCount = 4;
    for (let i = 0; i < barCount; i++) {
      const by = syRoadTop + (i + 0.2) * ((syCenter - syRoadTop) / barCount);
      ctx.fillRect(sxWestStop - 8 * (zoom / 4), by, 6 * (zoom / 4), ((syCenter - syRoadTop) / barCount) * 0.6);
    }
    for (let i = 0; i < barCount; i++) {
      const by = syCenter + (i + 0.2) * ((syRoadBottom - syCenter) / barCount);
      ctx.fillRect(sxEastStop + 2 * (zoom / 4), by, 6 * (zoom / 4), ((syRoadBottom - syCenter) / barCount) * 0.6);
    }
    for (let i = 0; i < barCount; i++) {
      const bx = sxCenter + (i + 0.2) * ((sxNorthRight - sxCenter) / barCount);
      ctx.fillRect(bx, syNorthStop + 2 * (zoom / 4), ((sxNorthRight - sxCenter) / barCount) * 0.6, 6 * (zoom / 4));
    }
    for (let i = 0; i < barCount; i++) {
      const bx = sxSouthLeft + (i + 0.2) * ((sxCenter - sxSouthLeft) / barCount);
      ctx.fillRect(bx, sySouthStop - 8 * (zoom / 4), ((sxCenter - sxSouthLeft) / barCount) * 0.6, 6 * (zoom / 4));
    }
  }

  // 7. Distance markers along arms
  const drawDistBadge = (sx: number, sy: number, label: string) => {
    ctx.fillStyle = '#38bdf8';
    ctx.font = '700 9px JetBrains Mono, monospace';
    ctx.textAlign = 'center';
    ctx.fillText(label, sx, sy);
  };

  for (let d = -250; d <= -50; d += 50) {
    const mx = worldToScreenX(d);
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.4)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(mx, syRoadTop - 4);
    ctx.lineTo(mx, syRoadBottom + 4);
    ctx.stroke();
    drawDistBadge(mx, syRoadBottom + 16, `${d}m`);
  }

  for (let d = 50; d <= 250; d += 50) {
    const mx = worldToScreenX(d);
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.4)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(mx, syRoadTop - 4);
    ctx.lineTo(mx, syRoadBottom + 4);
    ctx.stroke();
    drawDistBadge(mx, syRoadBottom + 16, `+${d}m`);
  }

  for (let d = 50; d <= 250; d += 50) {
    const my = worldToScreenY(d);
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.4)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(sxNorthLeft - 4, my);
    ctx.lineTo(sxNorthRight + 4, my);
    ctx.stroke();
    drawDistBadge(sxNorthRight + 22, my + 3, `N+${d}m`);
  }

  for (let d = -250; d <= -50; d += 50) {
    const my = worldToScreenY(d);
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.4)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(sxSouthLeft - 4, my);
    ctx.lineTo(sxSouthRight + 4, my);
    ctx.stroke();
    drawDistBadge(sxSouthLeft - 22, my + 3, `S${d}m`);
  }

  // Terminus Gates
  ctx.fillStyle = '#10b981';
  ctx.font = '800 10px Inter, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('WEST INBOUND [-250m] →', sxWestEnd + 70, syRoadTop - 12);
  ctx.fillText('← EAST INBOUND [+250m]', sxEastEnd - 70, syRoadBottom + 26);
  ctx.fillText('↓ NORTH INBOUND [+250m]', sxNorthRight + 40, syNorthEnd - 12);
  ctx.fillText('↑ SOUTH INBOUND [-250m]', sxSouthLeft - 40, sySouthEnd + 20);

  // 8. Traffic Signal Lights at Intersection
  const tlState = trafficLight?.state ?? 'green';
  const phaseIdx = trafficLight?.phase_index ?? 0;

  // 4-way phases:
  // 0: EW Green (Straight & Protected Right), 1: EW Yellow
  // 2: NS Green (Straight & Protected Right), 3: NS Yellow
  const isEwGreen = phaseIdx === 0;
  const isEwYellow = phaseIdx === 1;
  const isNsGreen = phaseIdx === 2;
  const isNsYellow = phaseIdx === 3;

  const renderSignalHead = (x: number, y: number, r: boolean, yl: boolean, g: boolean, label: string) => {
    const sw = 14;
    const sh = 30;
    ctx.fillStyle = '#0f172a';
    ctx.strokeStyle = '#334155';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(x - sw / 2, y - sh / 2, sw, sh, 4);
    ctx.fill();
    ctx.stroke();

    const lr = 3.2;
    ctx.fillStyle = r ? '#ef4444' : '#450a0a';
    if (r) {
      ctx.shadowColor = '#ef4444';
      ctx.shadowBlur = 8;
    }
    ctx.beginPath();
    ctx.arc(x, y - 8, lr, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;

    ctx.fillStyle = yl ? '#f59e0b' : '#451a03';
    if (yl) {
      ctx.shadowColor = '#f59e0b';
      ctx.shadowBlur = 8;
    }
    ctx.beginPath();
    ctx.arc(x, y, lr, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;

    ctx.fillStyle = g ? '#10b981' : '#064e3b';
    if (g) {
      ctx.shadowColor = '#10b981';
      ctx.shadowBlur = 8;
    }
    ctx.beginPath();
    ctx.arc(x, y + 8, lr, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;

    if (zoom > 3) {
      ctx.fillStyle = g ? '#38bdf8' : '#94a3b8';
      ctx.font = '700 8px Inter, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(label, x, y + sh / 2 + 10);
    }
  };

  renderSignalHead(
    sxWestStop - 14,
    syRoadTop + 14,
    !isEwGreen && !isEwYellow,
    isEwYellow,
    isEwGreen,
    'WEST'
  );

  renderSignalHead(
    sxEastStop + 14,
    syRoadBottom - 14,
    !isEwGreen && !isEwYellow,
    isEwYellow,
    isEwGreen,
    'EAST'
  );

  renderSignalHead(
    sxNorthRight + 14,
    syNorthStop + 14,
    !isNsGreen && !isNsYellow,
    isNsYellow,
    isNsGreen,
    'NORTH'
  );

  renderSignalHead(
    sxSouthLeft - 14,
    sySouthStop - 14,
    !isNsGreen && !isNsYellow,
    isNsYellow,
    isNsGreen,
    'SOUTH'
  );

  // Intersection Center Glow
  const activeColor =
    isEwGreen || isNsGreen ? '#10b981' : isEwYellow || isNsYellow ? '#f59e0b' : '#ef4444';
  if (zoom > 2) {
    const juncGlow = ctx.createRadialGradient(sxCenter, syCenter, 5, sxCenter, syCenter, 40 * zoom);
    juncGlow.addColorStop(0, `${activeColor}33`);
    juncGlow.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = juncGlow;
    ctx.fillRect(sxCenter - 40 * zoom, syCenter - 40 * zoom, 80 * zoom, 80 * zoom);
  }

  // Floating Signal Status Tag
  const tagText = trafficLight?.phase_name
    ? `${trafficLight.phase_name.toUpperCase()} [${trafficLight.phase_remaining.toFixed(1)}s]`
    : `SIGNAL: ${tlState.toUpperCase()} [${trafficLight?.phase_remaining.toFixed(1) ?? '0'}s]`;

  ctx.font = '800 11px JetBrains Mono, monospace';
  const tagMetrics = ctx.measureText(tagText);
  const tagW = tagMetrics.width + 16;
  const tagH = 22;
  const tagY = syNorthStop - 24;

  ctx.fillStyle = 'rgba(11, 15, 25, 0.85)';
  ctx.strokeStyle = activeColor;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.roundRect(sxCenter - tagW / 2, tagY - tagH / 2, tagW, tagH, 6);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = activeColor;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(tagText, sxCenter, tagY);
  ctx.textBaseline = 'alphabetic';
};

// Fit the full curved network, leaving room for the junction metrics panel on the left
const GEOMETRY_LEFT_INSET_PX = 330;
const fitGeometryCamera = (w: number, h: number, b: { min_x: number; max_x: number; min_y: number; max_y: number }) => {
  const usableW = Math.max(200, w - GEOMETRY_LEFT_INSET_PX - 40);
  const zoom = Math.max(0.5, Math.min(usableW / (b.max_x - b.min_x), (h - 120) / (b.max_y - b.min_y)));
  return {
    x: (b.min_x + b.max_x) / 2 - GEOMETRY_LEFT_INSET_PX / 2 / zoom,
    y: (b.min_y + b.max_y) / 2,
    zoom,
    followingId: null,
  };
};

// ----------------------------------------------------
// INDIAN MIXED-TRAFFIC VEHICLE SHAPES (local frame: +X = forward, centred)
// ----------------------------------------------------
const drawMotorcycle = (ctx: CanvasRenderingContext2D, L: number, W: number, color: string, detailed: boolean) => {
  // Wheels
  ctx.fillStyle = '#0b0f17';
  ctx.beginPath();
  ctx.roundRect(L * 0.22, -W * 0.14, L * 0.28, W * 0.28, W * 0.12);
  ctx.roundRect(-L * 0.5, -W * 0.14, L * 0.28, W * 0.28, W * 0.12);
  ctx.fill();
  // Body / tank
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.roundRect(-L * 0.3, -W * 0.3, L * 0.62, W * 0.6, W * 0.25);
  ctx.fill();
  // Handlebar
  ctx.strokeStyle = '#cbd5e1';
  ctx.lineWidth = Math.max(1, W * 0.08);
  ctx.beginPath();
  ctx.moveTo(L * 0.2, -W * 0.5);
  ctx.lineTo(L * 0.2, W * 0.5);
  ctx.stroke();
  // Rider helmet
  ctx.fillStyle = '#1f2937';
  ctx.beginPath();
  ctx.arc(-L * 0.04, 0, W * 0.38, 0, Math.PI * 2);
  ctx.fill();
  if (detailed) {
    ctx.fillStyle = 'rgba(255,255,255,0.35)';
    ctx.beginPath();
    ctx.arc(L * 0.02, -W * 0.1, W * 0.12, 0, Math.PI * 2);
    ctx.fill();
  }
};

const drawAutoRickshaw = (ctx: CanvasRenderingContext2D, L: number, W: number, color: string, _detailed: boolean) => {
  // Body with rounded nose (single front wheel)
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(-L / 2, -W / 2);
  ctx.lineTo(L * 0.12, -W / 2);
  ctx.quadraticCurveTo(L / 2, -W * 0.4, L / 2, 0);
  ctx.quadraticCurveTo(L / 2, W * 0.4, L * 0.12, W / 2);
  ctx.lineTo(-L / 2, W / 2);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.3)';
  ctx.lineWidth = 1;
  ctx.stroke();
  // Black canopy over cabin
  ctx.fillStyle = '#111827';
  ctx.beginPath();
  ctx.roundRect(-L * 0.46, -W * 0.44, L * 0.66, W * 0.88, W * 0.18);
  ctx.fill();
  // Green trim stripe (classic Hyderabad auto)
  ctx.fillStyle = '#16a34a';
  ctx.fillRect(-L * 0.46, -W * 0.06, L * 0.66, W * 0.12);
};

export const CanvasView: React.FC<CanvasViewProps> = ({
  vehicles,
  camera,
  setCamera,
  selectedVehicleId,
  onSelectVehicle,
  trafficLight,
  scenario,
  scenarioId,
  networkInfo,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const effectiveScenario = scenario || networkInfo?.scenario;
  const effectiveScenarioId = scenarioId || effectiveScenario?.id || networkInfo?.scenario?.id;
  const isIntersection =
    effectiveScenario?.type === 'intersection' || effectiveScenarioId === 'three_way_intersection';
  // Curved-geometry scenarios (e.g. GNT Circle, Nallagandla Junction) render lane polylines from network info
  const geometry =
    networkInfo?.geometry && (!effectiveScenarioId || networkInfo.scenario?.id === effectiveScenarioId)
      ? networkInfo.geometry
      : null;
  const isGeometry = !!geometry;
  const isRoundabout = effectiveScenarioId === 'gnt_circle' || effectiveScenarioId === 'gnt_circle_with_traffic_lights' || !!geometry?.roundabout;

  const labelRectsRef = useRef<LabelHitRect[]>([]);
  const [hoveredLabel, setHoveredLabel] = useState<{ id: string; x: number; y: number; alignRight: boolean } | null>(null);

  const [isDragging, setIsDragging] = useState(false);
  const dragStartRef = useRef<{ mouseX: number; mouseY: number; camX: number; camY: number }>({
    mouseX: 0,
    mouseY: 0,
    camX: 0,
    camY: 0,
  });

  const interpVehiclesRef = useRef<Map<string, InterpolatedVehicle>>(new Map());

  // Sync incoming vehicle data into interpolation map
  useEffect(() => {
    const currentMap = interpVehiclesRef.current;
    const incomingIds = new Set<string>();

    for (const v of vehicles) {
      incomingIds.add(v.id);
      const existing = currentMap.get(v.id);
      const dir = v.direction || (v.angle > 225 && v.angle < 315 ? 'west' : v.angle > 135 && v.angle <= 225 ? 'south' : 'east');

      if (existing) {
        existing.targetX = v.x;
        existing.targetY = v.y;
        existing.speed = v.speed;
        existing.speed_kmh = v.speed_kmh;
        existing.acceleration = v.acceleration;
        existing.angle = v.angle;
        existing.direction = dir;
        existing.type = v.type;
        existing.length = v.length;
        existing.width = v.width;
        existing.color = v.color;
        existing.lane_index = v.lane_index;
        existing.leader_id = v.leader_id;
        existing.leader_dist = v.leader_dist;
      } else {
        currentMap.set(v.id, {
          currentX: v.x,
          currentY: v.y,
          targetX: v.x,
          targetY: v.y,
          speed: v.speed,
          speed_kmh: v.speed_kmh,
          acceleration: v.acceleration,
          angle: v.angle,
          currentAngle: v.angle,
          direction: dir,
          type: v.type,
          color: v.color,
          length: v.length,
          width: v.width,
          lane_index: v.lane_index,
          leader_id: v.leader_id,
          leader_dist: v.leader_dist,
        });
      }
    }

    // Remove arrived vehicles
    for (const id of currentMap.keys()) {
      if (!incomingIds.has(id)) {
        currentMap.delete(id);
      }
    }
  }, [vehicles]);

  // Auto-fit the whole network when a curved-geometry scenario loads
  useEffect(() => {
    const container = containerRef.current;
    if (!geometry || !container) return;
    setCamera(fitGeometryCamera(container.clientWidth, container.clientHeight, geometry.bounds));
  }, [geometry, setCamera]);

  // Handle follow mode
  useEffect(() => {
    if (camera.followingId) {
      const followed = interpVehiclesRef.current.get(camera.followingId);
      if (followed) {
        setCamera((prev) => ({
          ...prev,
          x: followed.currentX,
          y: followed.currentY,
        }));
      }
    }
  }, [camera.followingId, vehicles, setCamera]);

  // Handle resize
  useEffect(() => {
    const updateSize = () => {
      const canvas = canvasRef.current;
      const container = containerRef.current;
      if (!canvas || !container) return;

      const dpr = window.devicePixelRatio || 1;
      const rect = container.getBoundingClientRect();
      canvas.width = rect.width * dpr;
      canvas.height = rect.height * dpr;
    };

    updateSize();
    window.addEventListener('resize', updateSize);
    return () => window.removeEventListener('resize', updateSize);
  }, []);

  // Main 60FPS render loop
  useEffect(() => {
    let animId: number;
    let lastTime = performance.now();

    const render = (time: number) => {
      const dt = Math.min(0.1, (time - lastTime) / 1000);
      lastTime = time;

      const canvas = canvasRef.current;
      if (!canvas) {
        animId = requestAnimationFrame(render);
        return;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        animId = requestAnimationFrame(render);
        return;
      }

      const dpr = window.devicePixelRatio || 1;
      const width = canvas.width / dpr;
      const height = canvas.height / dpr;

      ctx.save();
      ctx.scale(dpr, dpr);

      // Coordinate transforms: world meters -> screen pixels
      const cx = width / 2;
      const cy = height / 2;
      const zoom = camera.zoom;
      const camX = camera.x;
      const camY = camera.y;

      const worldToScreenX = (wx: number) => cx + (wx - camX) * zoom;
      const worldToScreenY = (wy: number) => cy - (wy - camY) * zoom;

      // 1. Draw Background (Warm brownish/sandy architectural terrain with subtle grid)
      ctx.fillStyle = '#e8e0d2';
      ctx.fillRect(0, 0, width, height);

      // Terrain grid lines
      ctx.strokeStyle = 'rgba(120, 95, 65, 0.07)';
      ctx.lineWidth = 1;
      const gridSpacingPx = 50 * zoom;
      if (gridSpacingPx > 10) {
        const startGridX = worldToScreenX(Math.floor((camX - width / (2 * zoom)) / 50) * 50);
        for (let gx = startGridX; gx < width + 100; gx += gridSpacingPx) {
          ctx.beginPath();
          ctx.moveTo(gx, 0);
          ctx.lineTo(gx, height);
          ctx.stroke();
        }
        const startGridY = worldToScreenY(Math.floor((camY + height / (2 * zoom)) / 50) * 50);
        for (let gy = startGridY; gy < height + 100; gy += gridSpacingPx) {
          ctx.beginPath();
          ctx.moveTo(0, gy);
          ctx.lineTo(width, gy);
          ctx.stroke();
        }
      }

      // 2. Render Road Network according to active scenario
      if (geometry) {
        labelRectsRef.current = renderGeometryNetwork(
          ctx, worldToScreenX, worldToScreenY, zoom, geometry, hoveredLabel?.id ?? null, trafficLight
        );
      } else if (effectiveScenarioId === 'four_way_intersection') {
        renderFourWayIntersection(ctx, worldToScreenX, worldToScreenY, zoom, trafficLight);
      } else if (isIntersection || effectiveScenarioId === 'three_way_intersection') {
        renderThreeWayIntersection(ctx, worldToScreenX, worldToScreenY, zoom, trafficLight);
      } else {
        renderStraightHighway(ctx, worldToScreenX, worldToScreenY, zoom, width, trafficLight);
      }

      // Selection ring + telemetry badge (drawn unrotated, at the vehicle origin)
      const drawOverlay = (vid: string, vWidPx: number, vLenPx: number, speedKmh: number) => {
        if (vid === selectedVehicleId) {
          ctx.strokeStyle = '#38bdf8';
          ctx.lineWidth = 2;
          ctx.setLineDash([4, 3]);
          ctx.beginPath();
          ctx.arc(0, 0, Math.max(vLenPx, vWidPx) * 0.75 + 4, 0, Math.PI * 2);
          ctx.stroke();
          ctx.setLineDash([]);
        }

        // Speed tag above vehicle image (disabled in all GNT Circle variants, roundabouts, and signalised corridor geometry)
        const isSpeedTagDisabled =
          effectiveScenarioId === 'gnt_circle' ||
          effectiveScenarioId === 'gnt_circle_with_traffic_lights' ||
          effectiveScenarioId === 'nallagandla_junction' ||
          Boolean(effectiveScenarioId?.startsWith('gnt')) ||
          isRoundabout ||
          isGeometry;
        if (!isSpeedTagDisabled && (zoom > 4 || vid === selectedVehicleId)) {
          const badgeY = -vWidPx - 10;
          ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
          ctx.beginPath();
          ctx.roundRect(-30, badgeY - 14, 60, 16, 4);
          ctx.fill();
          ctx.strokeStyle = vid === selectedVehicleId ? '#38bdf8' : 'rgba(255,255,255,0.15)';
          ctx.lineWidth = 1;
          ctx.stroke();

          ctx.fillStyle = '#ffffff';
          ctx.font = '700 9px JetBrains Mono, monospace';
          ctx.textAlign = 'center';
          ctx.fillText(`${speedKmh.toFixed(0)} km/h`, 0, badgeY - 3);
        }
      };

      // 3. Render Vehicles with smooth 60 FPS lerping & rich styling
      const interpMap = interpVehiclesRef.current;
      interpMap.forEach((v, vid) => {
        const lerpFactor = Math.min(1.0, dt * 15);
        v.currentX += (v.targetX - v.currentX) * lerpFactor;
        v.currentY += (v.targetY - v.currentY) * lerpFactor;
        // Shortest-arc heading interpolation (smooth turning on the ring / curves)
        const dAng = ((((v.angle - v.currentAngle) % 360) + 540) % 360) - 180;
        v.currentAngle += dAng * lerpFactor;

        const vx = worldToScreenX(v.currentX);
        const vy = worldToScreenY(v.currentY);

        if (vx < -120 || vx > width + 120 || vy < -120 || vy > height + 120) return;

        // True-scale on the geometry view so motorcycles vs cars read correctly when zoomed out
        const vLenPx = Math.max(isGeometry ? 3 : 12, v.length * zoom);
        const vWidPx = Math.max(isGeometry ? 1.5 : 6, v.width * zoom);
        const headingRad = (v.currentAngle - 90) * (Math.PI / 180);

        ctx.save();
        ctx.translate(vx, vy);

        ctx.save();
        ctx.rotate(headingRad);

        // Leader beam
        if (vid === selectedVehicleId && v.leader_dist && v.leader_dist < 100) {
          const leaderDistPx = v.leader_dist * zoom;
          ctx.strokeStyle = v.leader_dist < 15 ? 'rgba(244, 63, 94, 0.6)' : 'rgba(56, 189, 248, 0.4)';
          ctx.lineWidth = 1.5;
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.moveTo(vLenPx / 2, 0);
          ctx.lineTo(vLenPx / 2 + leaderDistPx, 0);
          ctx.stroke();
          ctx.setLineDash([]);
        }

        // Drop shadow
        ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
        ctx.beginPath();
        ctx.roundRect(-vLenPx / 2 + 2, -vWidPx / 2 + 3, vLenPx, vWidPx, Math.min(4, vWidPx / 2));
        ctx.fill();

        // Road obstacle / lane blockage barrier (orange-and-white hazard stripes + safety cones)
        if (vid.startsWith('obs_')) {
          ctx.save();
          ctx.beginPath();
          ctx.roundRect(-vLenPx / 2, -vWidPx / 2, vLenPx, vWidPx, 2);
          ctx.fillStyle = '#f97316';
          ctx.fill();
          ctx.clip();

          // Diagonal white hazard stripes
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
          ctx.lineWidth = Math.max(2, vWidPx * 0.28);
          const step = Math.max(6, vWidPx * 0.85);
          for (let sxOff = -vLenPx; sxOff <= vLenPx; sxOff += step) {
            ctx.beginPath();
            ctx.moveTo(sxOff, -vWidPx);
            ctx.lineTo(sxOff + vWidPx, vWidPx);
            ctx.stroke();
          }
          ctx.restore();

          // Dark border around barrier
          ctx.strokeStyle = '#7c2d12';
          ctx.lineWidth = 1.25;
          ctx.beginPath();
          ctx.roundRect(-vLenPx / 2, -vWidPx / 2, vLenPx, vWidPx, 2);
          ctx.stroke();

          // Four corner safety cones
          if (zoom > 1.5) {
            const coneR = Math.max(1.8, Math.min(3.5, vWidPx * 0.22));
            const cxOff = vLenPx / 2 - coneR * 0.5;
            const cyOff = vWidPx / 2 - coneR * 0.5;
            for (const [kx, ky] of [
              [-cxOff, -cyOff],
              [cxOff, -cyOff],
              [-cxOff, cyOff],
              [cxOff, cyOff],
            ]) {
              ctx.fillStyle = '#fb923c';
              ctx.strokeStyle = '#ffffff';
              ctx.lineWidth = 0.8;
              ctx.beginPath();
              ctx.arc(kx, ky, coneR, 0, Math.PI * 2);
              ctx.fill();
              ctx.stroke();
            }
          }

          ctx.restore();
          ctx.restore();
          return;
        }

        if (v.type === 'motorcycle' || v.type === 'auto_rickshaw') {
          const draw = v.type === 'motorcycle' ? drawMotorcycle : drawAutoRickshaw;
          draw(ctx, vLenPx, vWidPx, v.color || '#38bdf8', zoom > 3);
          if (v.acceleration < -0.5 && zoom > 3) {
            ctx.fillStyle = '#ff1a1a';
            ctx.fillRect(-vLenPx / 2, -vWidPx * 0.3, 2, vWidPx * 0.6);
          }
          ctx.restore();
          drawOverlay(vid, vWidPx, vLenPx, v.speed_kmh);
          ctx.restore();
          return;
        }

        // Vehicle Body
        ctx.fillStyle = v.color || '#38bdf8';
        ctx.beginPath();
        const cornerRadius = v.type === 'truck' ? 2 : 4;
        ctx.roundRect(-vLenPx / 2, -vWidPx / 2, vLenPx, vWidPx, cornerRadius);
        ctx.fill();

        // Border
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.3)';
        ctx.lineWidth = 1;
        ctx.stroke();

        // Windows and lights
        if (zoom > 3) {
          ctx.fillStyle = 'rgba(15, 23, 42, 0.75)';
          const wsW = vLenPx * 0.22;
          const wsH = vWidPx * 0.75;
          ctx.beginPath();
          ctx.roundRect(vLenPx * 0.1, -wsH / 2, wsW, wsH, 2);
          ctx.fill();

          ctx.fillStyle = 'rgba(15, 23, 42, 0.75)';
          const rwW = vLenPx * 0.16;
          const rwH = vWidPx * 0.7;
          ctx.beginPath();
          ctx.roundRect(-vLenPx * 0.38, -rwH / 2, rwW, rwH, 2);
          ctx.fill();

          // Brake lights
          const isBraking = v.acceleration < -0.5;
          ctx.fillStyle = isBraking ? '#ff0033' : '#991b1b';
          ctx.fillRect(-vLenPx / 2, -vWidPx * 0.45, 2, vWidPx * 0.22);
          ctx.fillRect(-vLenPx / 2, vWidPx * 0.23, 2, vWidPx * 0.22);

          if (isBraking) {
            ctx.shadowColor = '#ff0033';
            ctx.shadowBlur = 10;
            ctx.fillStyle = '#ff1a1a';
            ctx.fillRect(-vLenPx / 2 - 1, -vWidPx * 0.45, 2, vWidPx * 0.22);
            ctx.fillRect(-vLenPx / 2 - 1, vWidPx * 0.23, 2, vWidPx * 0.22);
            ctx.shadowBlur = 0;
          }
        }

        ctx.restore();
        drawOverlay(vid, vWidPx, vLenPx, v.speed_kmh);
        ctx.restore();
      });

      ctx.restore();
      animId = requestAnimationFrame(render);
    };

    animId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(animId);
  }, [camera, selectedVehicleId, trafficLight, isIntersection, effectiveScenarioId, scenario, geometry, isGeometry, isRoundabout, hoveredLabel]);

  // Mouse pan/zoom handlers
  const handleMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    setIsDragging(true);
    dragStartRef.current = {
      mouseX: e.clientX,
      mouseY: e.clientY,
      camX: camera.x,
      camY: camera.y,
    };
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (!isDragging) {
      if (!isGeometry) return;
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect) return;
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const hit = labelRectsRef.current.find((r) => mx >= r.x && mx <= r.x + r.w && my >= r.y && my <= r.y + r.h);
      if ((hit?.id ?? null) !== (hoveredLabel?.id ?? null)) {
        setHoveredLabel(
          hit
            ? { id: hit.id, x: hit.x + hit.w / 2, y: hit.y + hit.h, alignRight: hit.x + hit.w / 2 > rect.width - 150 }
            : null
        );
      }
      return;
    }
    const dx = e.clientX - dragStartRef.current.mouseX;
    const dy = e.clientY - dragStartRef.current.mouseY;

    setCamera((prev) => ({
      ...prev,
      x: dragStartRef.current.camX - dx / prev.zoom,
      y: dragStartRef.current.camY + dy / prev.zoom,
      followingId: null,
    }));
  };

  const handleMouseUp = () => {
    setIsDragging(false);
  };

  const handleMouseLeave = () => {
    setIsDragging(false);
    setHoveredLabel(null);
  };

  const handleWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 0.85;
    setCamera((prev) => ({
      ...prev,
      zoom: Math.max(0.5, Math.min(50, prev.zoom * factor)),
    }));
  };

  const handleClick = (e: React.MouseEvent) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;

    const cx = rect.width / 2;
    const cy = rect.height / 2;
    const worldX = camera.x + (mouseX - cx) / camera.zoom;
    const worldY = camera.y - (mouseY - cy) / camera.zoom;

    let clickedId: string | null = null;
    interpVehiclesRef.current.forEach((v, vid) => {
      // Hit-test in the vehicle's own frame (SUMO angle: 0 = north, clockwise)
      const a = (v.currentAngle * Math.PI) / 180;
      const dx = worldX - v.currentX;
      const dy = worldY - v.currentY;
      const lon = dx * Math.sin(a) + dy * Math.cos(a);
      const lat = dx * Math.cos(a) - dy * Math.sin(a);
      const pad = 2;
      if (Math.abs(lon) <= v.length / 2 + pad && Math.abs(lat) <= v.width / 2 + pad) {
        clickedId = vid;
      }
    });

    onSelectVehicle(clickedId);
  };

  // Quick preset jump actions
  const jumpTo = (x: number, y: number = 0, zoom: number = 10) => {
    setCamera({
      x,
      y,
      zoom,
      followingId: null,
    });
  };

  const fitFullRoad = () => {
    const container = containerRef.current;
    if (!container) return;
    const w = container.clientWidth;
    const h = container.clientHeight;

    if (geometry) {
      setCamera(fitGeometryCamera(w, h, geometry.bounds));
    } else if (effectiveScenarioId === 'four_way_intersection') {
      const fitZoom = Math.max(1.0, Math.min((w - 80) / 520, (h - 80) / 520));
      setCamera({
        x: 0,
        y: 0,
        zoom: fitZoom,
        followingId: null,
      });
    } else if (isIntersection) {
      const fitZoom = Math.max(1.0, Math.min((w - 80) / 520, (h - 80) / 280));
      setCamera({
        x: 0,
        y: 70,
        zoom: fitZoom,
        followingId: null,
      });
    } else {
      const fitZoom = Math.max(0.8, (w - 80) / 1000);
      setCamera({
        x: 500,
        y: 0,
        zoom: fitZoom,
        followingId: null,
      });
    }
  };

  return (
    <div
      ref={containerRef}
      id="simulation-canvas-container"
      style={{
        position: 'relative',
        flex: 1,
        width: '100%',
        height: '100%',
        overflow: 'hidden',
        cursor: isDragging ? 'grabbing' : 'grab',
        backgroundColor: '#e8e0d2',
      }}
      onMouseDown={handleMouseDown}
      onMouseMove={handleMouseMove}
      onMouseUp={handleMouseUp}
      onMouseLeave={handleMouseLeave}
      onWheel={handleWheel}
      onClick={handleClick}
    >
      <canvas
        ref={canvasRef}
        id="traffic-canvas"
        style={{
          display: 'block',
          width: '100%',
          height: '100%',
        }}
      />

      {/* Floating Viewport / Camera Controls */}
      <div
        className="glass-panel"
        style={{
          position: 'absolute',
          bottom: '20px',
          right: '20px',
          padding: '6px',
          display: 'flex',
          gap: '6px',
          zIndex: 10,
        }}
      >
        <button
          className="btn-icon"
          onClick={() => setCamera((c) => ({ ...c, zoom: Math.min(50, c.zoom * 1.25) }))}
          title="Zoom In [+]"
        >
          <ZoomIn size={16} />
        </button>

        <button
          className="btn-icon"
          onClick={() => setCamera((c) => ({ ...c, zoom: Math.max(0.5, c.zoom * 0.8) }))}
          title="Zoom Out [-]"
        >
          <ZoomOut size={16} />
        </button>

        <button
          className="btn-icon"
          onClick={fitFullRoad}
          title="Fit Full Road View"
        >
          <Maximize2 size={16} />
        </button>

        <button
          className="btn-icon"
          onClick={() => jumpTo(isIntersection || isGeometry ? 0 : 500, 0, isIntersection ? 10 : isGeometry ? 12 : 14)}
          title={isGeometry ? 'Focus on GNT Circle' : 'Focus on Traffic Signal'}
        >
          <Crosshair size={16} />
        </button>

        {camera.followingId && (
          <button
            className="btn-secondary active"
            onClick={() => setCamera((c) => ({ ...c, followingId: null }))}
            style={{ fontSize: '0.72rem', padding: '4px 8px' }}
            title="Cancel Follow Mode"
          >
            Unfollow
          </button>
        )}
      </div>

      {hoveredLabel && geometry && (() => {
        const lb = geometry.labels.find((l) => l.id === hoveredLabel.id);
        if (!lb) return null;
        return (
          <div
            className="glass-panel"
            style={{
              position: 'absolute',
              left: hoveredLabel.x,
              top: hoveredLabel.y + 6,
              transform: `translateX(${hoveredLabel.alignRight ? '-100%' : '-50%'})`,
              padding: '6px 10px',
              fontSize: '0.72rem',
              width: 'max-content',
              maxWidth: '260px',
              pointerEvents: 'none',
              zIndex: 15,
            }}
          >
            <div style={{ fontWeight: 800, color: '#f9a8d4' }}>
              {lb.name} ({lb.id})
            </div>
            {lb.description && <div style={{ color: '#94a3b8', marginTop: '2px' }}>{lb.description}</div>}
          </div>
        );
      })()}

      {/* Quick View Presets */}
      {isGeometry ? (
        <div
          className="glass-panel"
          style={{
            position: 'absolute',
            top: '16px',
            left: '16px',
            padding: '4px 8px',
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            zIndex: 10,
          }}
        >
          <span style={{ fontSize: '0.72rem', color: '#64748b', fontWeight: 600 }}>VIEW:</span>
          <button
            className="btn-secondary"
            style={{ padding: '3px 8px', fontSize: '0.72rem' }}
            onClick={fitFullRoad}
          >
            Overview
          </button>
          <button
            className="btn-secondary"
            style={{ padding: '3px 8px', fontSize: '0.72rem' }}
            onClick={() => jumpTo(0, 0, 12)}
          >
            {isRoundabout ? 'GNT Circle' : 'Junction'}
          </button>
          <button
            className="btn-secondary"
            style={{ padding: '3px 8px', fontSize: '0.72rem' }}
            onClick={() => jumpTo(0, -60, 5)}
          >
            Stem
          </button>
          <button
            className="btn-secondary"
            style={{ padding: '3px 8px', fontSize: '0.72rem' }}
            onClick={() => jumpTo(15, -30, 7)}
          >
            Free Left
          </button>
          {isRoundabout && (
            <button
              className="btn-secondary"
              style={{ padding: '3px 8px', fontSize: '0.72rem' }}
              onClick={() => jumpTo(-110, -110, 7)}
            >
              U-Turn
            </button>
          )}
        </div>
      ) : isIntersection ? (
        <div
          className="glass-panel"
          style={{
            position: 'absolute',
            top: '16px',
            left: '16px',
            padding: '4px 8px',
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            zIndex: 10,
          }}
        >
          <span style={{ fontSize: '0.72rem', color: '#64748b', fontWeight: 600 }}>VIEW:</span>
          <button
            className="btn-secondary"
            style={{ padding: '3px 8px', fontSize: '0.72rem' }}
            onClick={fitFullRoad}
          >
            Overview
          </button>
          <button
            className="btn-secondary"
            style={{ padding: '3px 8px', fontSize: '0.72rem' }}
            onClick={() => jumpTo(0, 0, 12)}
          >
            Junction
          </button>
          <button
            className="btn-secondary"
            style={{ padding: '3px 8px', fontSize: '0.72rem' }}
            onClick={() => jumpTo(-120, 0, 8)}
          >
            West Arm
          </button>
          <button
            className="btn-secondary"
            style={{ padding: '3px 8px', fontSize: '0.72rem' }}
            onClick={() => jumpTo(120, 0, 8)}
          >
            East Arm
          </button>
          <button
            className="btn-secondary"
            style={{ padding: '3px 8px', fontSize: '0.72rem' }}
            onClick={() => jumpTo(0, 120, 8)}
          >
            North Arm
          </button>
        </div>
      ) : (
        <div
          className="glass-panel"
          style={{
            position: 'absolute',
            top: '16px',
            left: '16px',
            padding: '4px 8px',
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            zIndex: 10,
          }}
        >
          <span style={{ fontSize: '0.72rem', color: '#64748b', fontWeight: 600 }}>VIEW:</span>
          <button
            className="btn-secondary"
            style={{ padding: '3px 8px', fontSize: '0.72rem' }}
            onClick={fitFullRoad}
          >
            Full Road (1000m)
          </button>
          <button
            className="btn-secondary"
            style={{ padding: '3px 8px', fontSize: '0.72rem' }}
            onClick={() => jumpTo(100, 0, 12)}
          >
            West (0m)
          </button>
          <button
            className="btn-secondary"
            style={{ padding: '3px 8px', fontSize: '0.72rem' }}
            onClick={() => jumpTo(500, 0, 14)}
          >
            Signal (500m)
          </button>
          <button
            className="btn-secondary"
            style={{ padding: '3px 8px', fontSize: '0.72rem' }}
            onClick={() => jumpTo(900, 0, 12)}
          >
            East (1000m)
          </button>
        </div>
      )}

      {/* Configurable Simulation Title Banner */}
      {networkInfo?.geometry?.title && (
        <div
          style={{
            position: 'absolute',
            top: '16px',
            left: '50%',
            transform: 'translateX(-50%)',
            padding: '6px 18px',
            borderRadius: '10px',
            backgroundColor: 'rgba(15, 23, 42, 0.88)',
            border: '1px solid rgba(148, 163, 184, 0.35)',
            color: '#f8fafc',
            fontSize: '0.92rem',
            fontWeight: 700,
            letterSpacing: '0.01em',
            boxShadow: '0 4px 14px rgba(0, 0, 0, 0.25)',
            pointerEvents: 'none',
            zIndex: 12,
            maxWidth: '60%',
            textAlign: 'center',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {networkInfo.geometry.title}
        </div>
      )}
    </div>
  );
};
