// Raster + profile-finish pocketing.
//
// Caller supplies the tool-centerline polygon — already inset from the
// material wall by bit radius. We do NOT inset further here. Algorithm:
//
//   For each depth pass:
//     1. Horizontal scan-line raster across the polygon at stepover spacing.
//        Adjacent line ends are linked at depth when the connector stays
//        inside the polygon, otherwise we lift to safeZ.
//     2. One profile finish pass tracing the centerline boundary, cleaning
//        up the strip the raster bookends (stepover/2 margins) leave behind.
//
// Boundary is `[{x, y}]` (not `[x, y]`).

import { generateDepths } from './pocket-gen.js';
import { pointInRing } from './polygon-utils.js';

export function generateRasterProfilePocket(boundary, tool, totalDepth, depthPerPass, stepoverPct, safeZ) {
  const moves = [];
  if (!boundary || boundary.length < 3) return { moves, contours: [] };

  const stepover = (tool.diameter * stepoverPct) / 100;
  if (stepover <= 0) return { moves, contours: [] };

  const depths = generateDepths(totalDepth, depthPerPass);

  let minY = Infinity, maxY = -Infinity;
  for (const p of boundary) {
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }

  // First/last raster line bookended at stepover/2 from the bbox top/bottom;
  // the per-pass profile finish cleans the strip those bookends miss.
  const yStart = minY + stepover / 2;
  const yEnd = maxY - stepover / 2;
  const lines = [];
  if (yEnd >= yStart) {
    for (let y = yStart; y <= yEnd + 1e-9; y += stepover) {
      const xs = scanLineCrossings(boundary, y);
      const segs = [];
      for (let k = 0; k + 1 < xs.length; k += 2) {
        segs.push({ x1: xs[k], x2: xs[k + 1] });
      }
      if (segs.length > 0) lines.push({ y, segs });
    }
  }
  // Polygons too thin for a full stepover still get one centered scan line
  // so they don't end up cleared by profile-only motion.
  if (lines.length === 0 && maxY > minY) {
    const y = (minY + maxY) / 2;
    const xs = scanLineCrossings(boundary, y);
    const segs = [];
    for (let k = 0; k + 1 < xs.length; k += 2) {
      segs.push({ x1: xs[k], x2: xs[k + 1] });
    }
    if (segs.length > 0) lines.push({ y, segs });
  }

  for (const depth of depths) {
    const z = -depth;
    moves.push({ type: 'comment', text: `Raster depth pass z=${z.toFixed(4)}` });

    let forward = true;
    let lastX = null, lastY = null;
    let firstAtDepth = true;

    for (const line of lines) {
      const ordered = forward
        ? line.segs.map(s => ({ start: s.x1, end: s.x2 }))
        : line.segs.slice().reverse().map(s => ({ start: s.x2, end: s.x1 }));

      for (const seg of ordered) {
        const sx = seg.start, sy = line.y;
        if (firstAtDepth) {
          moves.push({ type: 'rapid', z: safeZ });
          moves.push({ type: 'rapid', x: sx, y: sy });
          moves.push({ type: 'linear', z, feedRate: tool.plungeRate });
          firstAtDepth = false;
        } else if (segmentInside(boundary, lastX, lastY, sx, sy)) {
          moves.push({ type: 'linear', x: sx, y: sy, z, feedRate: tool.feedRate });
        } else {
          moves.push({ type: 'rapid', z: safeZ });
          moves.push({ type: 'rapid', x: sx, y: sy });
          moves.push({ type: 'linear', z, feedRate: tool.plungeRate });
        }
        moves.push({ type: 'linear', x: seg.end, y: sy, z, feedRate: tool.feedRate });
        lastX = seg.end; lastY = sy;
      }
      forward = !forward;
    }

    // Profile finish at this depth.
    moves.push({ type: 'comment', text: 'Profile finish' });
    const startIdx = (lastX !== null) ? closestVertexIdx(boundary, lastX, lastY) : 0;
    const startV = boundary[startIdx];

    if (lastX === null || !segmentInside(boundary, lastX, lastY, startV.x, startV.y)) {
      moves.push({ type: 'rapid', z: safeZ });
      moves.push({ type: 'rapid', x: startV.x, y: startV.y });
      moves.push({ type: 'linear', z, feedRate: tool.plungeRate });
    } else {
      moves.push({ type: 'linear', x: startV.x, y: startV.y, z, feedRate: tool.feedRate });
    }
    for (let i = 1; i <= boundary.length; i++) {
      const v = boundary[(startIdx + i) % boundary.length];
      moves.push({ type: 'linear', x: v.x, y: v.y, z, feedRate: tool.feedRate });
    }
    lastX = startV.x; lastY = startV.y;
  }

  moves.push({ type: 'rapid', z: safeZ });
  return { moves, contours: [] };
}

function scanLineCrossings(ring, y) {
  const xs = [];
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const a = ring[i], b = ring[(i + 1) % n];
    if ((a.y <= y && b.y > y) || (b.y <= y && a.y > y)) {
      const t = (y - a.y) / (b.y - a.y);
      xs.push(a.x + t * (b.x - a.x));
    }
  }
  xs.sort((p, q) => p - q);
  return xs;
}

// True iff segment AB is fully inside `ring` (no proper crossings, midpoint inside).
function segmentInside(ring, ax, ay, bx, by) {
  if (ax === bx && ay === by) return true;
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const c = ring[i], d = ring[(i + 1) % n];
    if (segSegProper(ax, ay, bx, by, c.x, c.y, d.x, d.y)) return false;
  }
  return pointInRing((ax + bx) / 2, (ay + by) / 2, ring);
}

// Proper segment intersection — strict inequality, ignores endpoint touches.
function segSegProper(x1, y1, x2, y2, x3, y3, x4, y4) {
  const d1 = (x4 - x3) * (y1 - y3) - (y4 - y3) * (x1 - x3);
  const d2 = (x4 - x3) * (y2 - y3) - (y4 - y3) * (x2 - x3);
  const d3 = (x2 - x1) * (y3 - y1) - (y2 - y1) * (x3 - x1);
  const d4 = (x2 - x1) * (y4 - y1) - (y2 - y1) * (x4 - x1);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) &&
         ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

function closestVertexIdx(ring, x, y) {
  let best = 0, bestD = Infinity;
  for (let i = 0; i < ring.length; i++) {
    const dx = ring[i].x - x, dy = ring[i].y - y;
    const d = dx * dx + dy * dy;
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}
