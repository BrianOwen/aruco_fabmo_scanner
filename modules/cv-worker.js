// Classic Web Worker — runs the entire OpenCV.js pipeline off the main thread.
// Loading and WASM-compiling OpenCV.js on the main thread freezes the UI on
// many devices (Chrome on Windows reproduced this); doing it here keeps the
// page responsive throughout.
//
// Pipeline is the same JS port of aruco-frame.py used previously, just moved
// into the worker so cv is only ever touched here.

// Tell Emscripten where the companion .wasm lives. Without this it tries to
// fetch opencv_js.wasm relative to the worker's own URL (our origin), which
// 404s when opencv.js itself was importScripts'd from a CDN.
const OPENCV_BASE = 'https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.10.0-release.1/dist/';
self.Module = {
  locateFile: (filename) => OPENCV_BASE + filename,
};

self.importScripts(OPENCV_BASE + 'opencv.js');

// clipper-lib provides polygon offsetting for the toolpath generator.
// Pure JS (~70 KB), no WASM, exposes the global ClipperLib.
self.importScripts('https://cdn.jsdelivr.net/npm/clipper-lib@6.4.2/clipper.js');

const cvReady = new Promise((resolve, reject) => {
  const start = Date.now();
  const check = () => {
    if (typeof cv !== 'undefined' && cv.Mat) return resolve();
    if (Date.now() - start > 90000) return reject(new Error('OpenCV.js init timeout'));
    setTimeout(check, 50);
  };
  if (typeof cv !== 'undefined' && 'onRuntimeInitialized' in cv) {
    const prior = cv.onRuntimeInitialized;
    cv.onRuntimeInitialized = () => { try { prior?.(); } catch (e) {} check(); };
  }
  check();
});

// --- Pipeline helpers (port of aruco-frame.py) ---------------------------

function detectArucoMarkers(grayMat) {
  const dict = cv.getPredefinedDictionary(cv.DICT_4X4_50);
  const params = new cv.aruco_DetectorParameters();
  try { params.adaptiveThreshWinSizeMax = 40; } catch (e) {}
  try { params.useAruco3Detection = true; } catch (e) {}

  // techstark's binding requires the 3-arg form (dict, params, refineParams).
  const refineParams = new cv.aruco_RefineParameters(10, 3, true);
  const detector = new cv.aruco_ArucoDetector(dict, params, refineParams);
  const corners = new cv.MatVector();
  const ids = new cv.Mat();
  const rejected = new cv.MatVector();
  detector.detectMarkers(grayMat, corners, ids, rejected);

  const byId = new Map();
  for (let i = 0; i < ids.rows; i++) {
    const id = ids.data32S[i];
    const m = corners.get(i);
    const pts = [];
    for (let k = 0; k < 4; k++) pts.push([m.data32F[2 * k], m.data32F[2 * k + 1]]);
    byId.set(id, pts);
  }

  const rejectedCount = rejected.size();

  detector.delete();
  dict.delete();
  params.delete();
  refineParams.delete();
  corners.delete();
  ids.delete();
  rejected.delete();
  return { byId, rejectedCount };
}

function identifyFrame(byId, configs, requested) {
  if (requested && requested !== 'auto' && configs[requested]) {
    const cfg = configs[requested];
    return cfg.aruco_id.every(id => byId.has(id)) ? requested : null;
  }
  for (const [name, cfg] of Object.entries(configs)) {
    if (cfg.aruco_id.every(id => byId.has(id))) return name;
  }
  return null;
}

function pointsToMat(pts) {
  const flat = new Float32Array(pts.length * 2);
  for (let i = 0; i < pts.length; i++) {
    flat[2 * i] = pts[i][0];
    flat[2 * i + 1] = pts[i][1];
  }
  return cv.matFromArray(pts.length, 1, cv.CV_32FC2, flat);
}

function matToPoints(mat) {
  const out = [];
  for (let i = 0; i < mat.rows; i++) {
    out.push([mat.data32F[2 * i], mat.data32F[2 * i + 1]]);
  }
  return out;
}

function applyHomography(H, xy) {
  const h = H.data64F;
  const out = new Array(xy.length);
  for (let i = 0; i < xy.length; i++) {
    const x = xy[i][0], y = xy[i][1];
    const w = h[6] * x + h[7] * y + h[8];
    out[i] = [
      (h[0] * x + h[1] * y + h[2]) / w,
      (h[3] * x + h[4] * y + h[5]) / w,
    ];
  }
  return out;
}

function dotsPerMm(xy, uv) {
  let maxRatio = 0;
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    const dxy = Math.hypot(xy[j][0] - xy[i][0], xy[j][1] - xy[i][1]);
    const duv = Math.hypot(uv[j][0] - uv[i][0], uv[j][1] - uv[i][1]);
    if (dxy > 0) maxRatio = Math.max(maxRatio, duv / dxy);
  }
  return maxRatio;
}

function refineCorners(grayMat, H, frameCfg) {
  const xyAll = [];
  for (const edge of frameCfg.corner_pos) for (const p of edge) xyAll.push(p);
  const uvApprox = applyHomography(H, xyAll);

  const searchMm = 0.7 * frameCfg.corner_size / 2;
  const crossXy = [];
  for (const xy of xyAll) {
    crossXy.push([xy[0] - searchMm, xy[1]]);
    crossXy.push([xy[0] + searchMm, xy[1]]);
    crossXy.push([xy[0], xy[1] - searchMm]);
    crossXy.push([xy[0], xy[1] + searchMm]);
  }
  const crossUv = applyHomography(H, crossXy);
  let sumX = 0, sumY = 0;
  for (let i = 0; i < xyAll.length; i++) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let k = 0; k < 4; k++) {
      const [u, v] = crossUv[4 * i + k];
      if (u < minX) minX = u;
      if (u > maxX) maxX = u;
      if (v < minY) minY = v;
      if (v > maxY) maxY = v;
    }
    sumX += (maxX - minX) / 2;
    sumY += (maxY - minY) / 2;
  }
  const winX = Math.max(3, Math.round(sumX / xyAll.length));
  const winY = Math.max(3, Math.round(sumY / xyAll.length));

  const uvRefined = cornerSubPixJS(grayMat, uvApprox, winX, winY, 40, 0.001);
  return { xy: xyAll, uv: uvRefined };
}

// Pure-JS port of OpenCV's cornerSubPix. techstark/opencv-js@4.10 doesn't
// expose it, and ArUco-only homography leaves ~0.5 mm residual error vs
// ~0.1 mm refined (worse on steep-angle photos).
//
// Algorithm: at each refinement point, iteratively solve for the offset δ
// such that Σ G(q)·(q − δ) = 0 over a Gaussian-weighted window — i.e., the
// point where local image gradients are orthogonal to (q − δ). Each
// iteration: bilinearly sample gray pixels, accumulate gx², gx·gy, gy² and
// the gradient-weighted offsets, solve the 2×2 system for δ, step. Stop on
// small δ or max iters. Discard refinements that drift more than half-window
// from the seed (the standard "this point ran off into another feature"
// safeguard).
function cornerSubPixJS(grayMat, points, winX, winY, maxIters, epsilon) {
  const cols = grayMat.cols;
  const rows = grayMat.rows;
  const data = grayMat.data; // CV_8UC1 → Uint8Array, length = rows*cols
  const winW = 2 * winX + 1;
  const winH = 2 * winY + 1;

  // Gaussian mask: exp(−((jx/winX)² + (iy/winY)²)). Matches OpenCV's
  // unnormalized form — any constant scaling cancels in the linear solve.
  const mask = new Float64Array(winW * winH);
  for (let iy = 0; iy < winH; iy++) {
    const ny = (iy - winY) / winY;
    const vy = Math.exp(-ny * ny);
    for (let jx = 0; jx < winW; jx++) {
      const nx = (jx - winX) / winX;
      mask[iy * winW + jx] = vy * Math.exp(-nx * nx);
    }
  }

  function sample(x, y) {
    if (x < 0) x = 0; else if (x > cols - 1) x = cols - 1;
    if (y < 0) y = 0; else if (y > rows - 1) y = rows - 1;
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const fx = x - ix;
    const fy = y - iy;
    const ix1 = ix + 1 < cols ? ix + 1 : ix;
    const iy1 = iy + 1 < rows ? iy + 1 : iy;
    const p00 = data[iy * cols + ix];
    const p10 = data[iy * cols + ix1];
    const p01 = data[iy1 * cols + ix];
    const p11 = data[iy1 * cols + ix1];
    return (1 - fx) * (1 - fy) * p00 + fx * (1 - fy) * p10
         + (1 - fx) * fy * p01 + fx * fy * p11;
  }

  const epsSq = epsilon * epsilon;
  const out = new Array(points.length);
  for (let p = 0; p < points.length; p++) {
    const seedX = points[p][0], seedY = points[p][1];
    let cx = seedX, cy = seedY;
    for (let iter = 0; iter < maxIters; iter++) {
      let a = 0, bSym = 0, c = 0, bb1 = 0, bb2 = 0;
      for (let iy = -winY; iy <= winY; iy++) {
        const rowBase = (iy + winY) * winW;
        for (let jx = -winX; jx <= winX; jx++) {
          const m = mask[rowBase + (jx + winX)];
          const gx = sample(cx + jx + 1, cy + iy)
                   - sample(cx + jx - 1, cy + iy);
          const gy = sample(cx + jx, cy + iy + 1)
                   - sample(cx + jx, cy + iy - 1);
          const gxx = gx * gx * m;
          const gxy = gx * gy * m;
          const gyy = gy * gy * m;
          a += gxx; bSym += gxy; c += gyy;
          bb1 += gxx * jx + gxy * iy;
          bb2 += gxy * jx + gyy * iy;
        }
      }
      const det = a * c - bSym * bSym;
      if (Math.abs(det) < 1e-12) break;
      const inv = 1 / det;
      const dx = (c * bb1 - bSym * bb2) * inv;
      const dy = (a * bb2 - bSym * bb1) * inv;
      cx += dx; cy += dy;
      if (cx < 0 || cy < 0 || cx >= cols || cy >= rows) {
        cx = seedX; cy = seedY;
        break;
      }
      if (dx * dx + dy * dy < epsSq) break;
    }
    if (Math.abs(cx - seedX) > winX || Math.abs(cy - seedY) > winY) {
      cx = seedX; cy = seedY;
    }
    out[p] = [cx, cy];
  }
  return out;
}

function buildRemap(H, frameCfg, dotsPerMmOut) {
  const m = frameCfg.margins.inner_content;
  const xmin = m, xmax = frameCfg.width - m;
  const ymin = m, ymax = frameCfg.height - m;
  const wOut = Math.max(1, Math.round(dotsPerMmOut * (xmax - xmin)));
  const hOut = Math.max(1, Math.round(dotsPerMmOut * (ymax - ymin)));

  const map1 = new cv.Mat(hOut, wOut, cv.CV_32FC1);
  const map2 = new cv.Mat(hOut, wOut, cv.CV_32FC1);
  const h = H.data64F;

  for (let j = 0; j < hOut; j++) {
    const yWorld = hOut === 1 ? ymax : ymax - (ymax - ymin) * j / (hOut - 1);
    for (let i = 0; i < wOut; i++) {
      const xWorld = wOut === 1 ? xmin : xmin + (xmax - xmin) * i / (wOut - 1);
      const w = h[6] * xWorld + h[7] * yWorld + h[8];
      const u = (h[0] * xWorld + h[1] * yWorld + h[2]) / w;
      const v = (h[3] * xWorld + h[4] * yWorld + h[5]) / w;
      const idx = j * wOut + i;
      map1.data32F[idx] = u;
      map2.data32F[idx] = v;
    }
  }
  return { map1, map2, wOut, hOut };
}

function rectify(srcMat, configs, options) {
  const { requestedFrame = 'auto', refine = true, manualDpi = null } = options;

  const gray = new cv.Mat();
  if (srcMat.channels() === 1) srcMat.copyTo(gray);
  else if (srcMat.channels() === 4) cv.cvtColor(srcMat, gray, cv.COLOR_RGBA2GRAY);
  else cv.cvtColor(srcMat, gray, cv.COLOR_BGR2GRAY);

  let H = null, projFine = null, map1 = null, map2 = null;
  const out = new cv.Mat();

  try {
    const detection = detectArucoMarkers(gray);
    const byId = detection.byId;
    if (byId.size === 0) {
      const rj = detection.rejectedCount;
      const dim = `${srcMat.cols}×${srcMat.rows}`;
      let msg = `No ArUco markers detected (${dim} image)`;
      if (rj > 0) {
        msg += `. Found ${rj} marker-shaped region${rj > 1 ? 's' : ''} but couldn't decode any` +
               ` — likely the image is mirrored, blurry, or markers are too small (need ≥60 px per side).`;
      } else {
        msg += `. No marker-shaped regions found at all — check that all 4 markers are in frame, well-lit, and not glaring.`;
      }
      throw new Error(msg);
    }

    const frameName = identifyFrame(byId, configs, requestedFrame);
    if (!frameName) {
      const found = [...byId.keys()].sort((a, b) => a - b);
      const wanted = Object.entries(configs)
        .map(([n, c]) => `${n}=[${c.aruco_id.join(',')}]`).join(' ');
      throw new Error(
        `Detected marker IDs [${found.join(',')}] but they don't form a complete frame. Frames need: ${wanted}.`
      );
    }
    const frameCfg = configs[frameName];

    const xy_a = [], uv_a = [];
    for (let i = 0; i < 4; i++) {
      const id = frameCfg.aruco_id[i];
      const corners = byId.get(id);
      const cx = (corners[0][0] + corners[1][0] + corners[2][0] + corners[3][0]) / 4;
      const cy = (corners[0][1] + corners[1][1] + corners[2][1] + corners[3][1]) / 4;
      xy_a.push(frameCfg.aruco_pos[i]);
      uv_a.push([cx, cy]);
    }

    const xyMat = pointsToMat(xy_a);
    const uvMat = pointsToMat(uv_a);
    H = cv.findHomography(xyMat, uvMat, 0);
    xyMat.delete();
    uvMat.delete();
    if (H.empty()) {
      H.delete();
      H = null;
      throw new Error('Initial homography solve failed.');
    }
    projFine = H;

    const dpi = manualDpi != null ? manualDpi : Math.round(dotsPerMm(xy_a, uv_a) * 25.4);
    const dotsPerMmOut = dpi / 25.4;

    let xy_c = null, uv_c = null;
    if (refine) {
      const refined = refineCorners(gray, H, frameCfg);
      xy_c = refined.xy;
      uv_c = refined.uv;
      const xyCMat = pointsToMat(xy_c);
      const uvCMat = pointsToMat(uv_c);
      const HFine = cv.findHomography(xyCMat, uvCMat, 0);
      xyCMat.delete();
      uvCMat.delete();
      if (!HFine.empty()) {
        H.delete();
        projFine = HFine;
      } else {
        HFine.delete();
      }
    }

    const maps = buildRemap(projFine, frameCfg, dotsPerMmOut);
    map1 = maps.map1;
    map2 = maps.map2;
    cv.remap(srcMat, out, map1, map2, cv.INTER_CUBIC);

    if (uv_a[0][1] < uv_a[2][1]) cv.rotate(out, out, cv.ROTATE_180);

    return {
      mat: out,
      dpi,
      frameName,
      detection: { arucoUV: uv_a, cornerUV: uv_c },
    };
  } finally {
    gray.delete();
    if (projFine) projFine.delete();
    if (map1) map1.delete();
    if (map2) map2.delete();
  }
}

// --- Persistent state for downstream ops --------------------------------
// We keep the rectified Mat in worker scope so trace re-runs (which only
// re-threshold the same image) don't have to re-do detection or re-transfer
// pixels across the worker boundary.

let lastRectified = null; // { mat: cv.Mat (RGBA), dpi, frameName, mmPerPx }
let lastTrace = null;     // last extractContours result; cached for toolpath gen

function disposeLastRectified() {
  if (lastRectified) {
    lastRectified.mat.delete();
    lastRectified = null;
  }
}

// --- Worker message protocol --------------------------------------------

async function handleRectify({ imageBitmap, configs, options }) {
  const { width, height } = imageBitmap;
  const off = new OffscreenCanvas(width, height);
  const ctx = off.getContext('2d');
  ctx.drawImage(imageBitmap, 0, 0);
  const srcImageData = ctx.getImageData(0, 0, width, height);
  imageBitmap.close?.();

  const srcMat = cv.matFromImageData(srcImageData);

  try {
    const result = rectify(srcMat, configs, options);
    let rgba = result.mat;
    if (rgba.channels() !== 4) {
      const conv = new cv.Mat();
      cv.cvtColor(rgba, conv, rgba.channels() === 1 ? cv.COLOR_GRAY2RGBA : cv.COLOR_RGB2RGBA);
      rgba.delete();
      rgba = conv;
    }

    // Take ownership of the rectified mat for subsequent trace calls.
    disposeLastRectified();
    lastRectified = {
      mat: rgba,
      dpi: result.dpi,
      frameName: result.frameName,
      mmPerPx: 25.4 / result.dpi,
    };

    // ImageData copy — its buffer is transferred to main, but lastRectified.mat
    // keeps an independent copy of the pixels.
    const data = new Uint8ClampedArray(rgba.data);
    const imageData = new ImageData(data, rgba.cols, rgba.rows);

    return {
      imageData,
      dpi: result.dpi,
      frameName: result.frameName,
      detection: result.detection,
    };
  } finally {
    srcMat.delete();
  }
}

// --- Trace (threshold + contour extraction) -----------------------------

function extractContours(params) {
  if (!lastRectified) throw new Error('No rectified image — run Detect & Rectify first.');

  const {
    blurPx, thresholdOffset, morphClosePx,
    minAreaMm2, simplifyMm, minFeatureMm = 0,
    outlineMode = 'polygon',
  } = params;
  const { mat: srcRgba, mmPerPx } = lastRectified;
  const widthMm = srcRgba.cols * mmPerPx;
  const heightMm = srcRgba.rows * mmPerPx;

  const gray = new cv.Mat();
  const blurred = new cv.Mat();
  const otsuTmp = new cv.Mat();
  const binary = new cv.Mat();
  let cleaned = null;
  const contours = new cv.MatVector();
  const hierarchy = new cv.Mat();

  try {
    cv.cvtColor(srcRgba, gray, cv.COLOR_RGBA2GRAY);

    if (blurPx > 0) {
      const k = Math.round(blurPx) * 2 + 1;
      cv.GaussianBlur(gray, blurred, new cv.Size(k, k), 0, 0);
    } else {
      gray.copyTo(blurred);
    }

    // Find Otsu's threshold once, then re-threshold (inverted) with the
    // user's offset so the slider is centered on Otsu's pick.
    const otsuValue = cv.threshold(blurred, otsuTmp, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU);
    const finalThresh = Math.max(0, Math.min(255, otsuValue + thresholdOffset));
    cv.threshold(blurred, binary, finalThresh, 255, cv.THRESH_BINARY_INV);

    cleaned = binary;
    if (morphClosePx > 0) {
      const k = Math.round(morphClosePx) * 2 + 1;
      const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(k, k));
      const out = new cv.Mat();
      cv.morphologyEx(binary, out, cv.MORPH_CLOSE, kernel);
      kernel.delete();
      cleaned = out; // we'll delete `out` below; `binary` is freed in the outer finally
    }

    cv.findContours(cleaned, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);

    const minAreaPx2 = minAreaMm2 / (mmPerPx * mmPerPx);
    const epsilonPx = Math.max(0.001, simplifyMm / mmPerPx);
    const out = [];

    for (let i = 0; i < contours.size(); i++) {
      const contour = contours.get(i);
      const areaPx2 = cv.contourArea(contour);
      if (areaPx2 < minAreaPx2) {
        contour.delete();
        continue;
      }

      const simplified = new cv.Mat();
      cv.approxPolyDP(contour, simplified, epsilonPx, true);

      // Convert to mm-space points, then collapse edges < minFeatureMm
      // by extending neighbors to their intersection.
      let points = new Array(simplified.rows);
      for (let j = 0; j < simplified.rows; j++) {
        points[j] = [
          simplified.data32S[2 * j] * mmPerPx,
          simplified.data32S[2 * j + 1] * mmPerPx,
        ];
      }
      if (minFeatureMm > 0) points = collapseShortEdges(points, minFeatureMm);

      let sx = 0, sy = 0;
      for (const p of points) { sx += p[0]; sy += p[1]; }
      const cx = points.length ? sx / points.length : 0;
      const cy = points.length ? sy / points.length : 0;

      out.push({
        points,
        areaMm2: areaPx2 * mmPerPx * mmPerPx,
        centroidMm: [cx, cy],
      });

      simplified.delete();
      contour.delete();
    }

    // Sort largest-first so labels are consistently ordered.
    out.sort((a, b) => b.areaMm2 - a.areaMm2);

    // Rectilinear outline mode: refine each contour into its own
    // axis-aligned polygon. Filtering of which to actually keep happens
    // on the main thread via click-to-toggle.
    let rectilinearIters = 0;
    if (outlineMode === 'rectilinear' && out.length > 0) {
      const minSeg = minFeatureMm > 0 ? minFeatureMm : 6.35;
      for (const c of out) {
        const { poly: rect, iters } = rectilinearOutline(c.points, minSeg);
        c.points = rect;
        let area = 0;
        for (let i = 0; i < rect.length; i++) {
          const p = rect[i], q = rect[(i + 1) % rect.length];
          area += p[0] * q[1] - q[0] * p[1];
        }
        c.areaMm2 = Math.abs(area) / 2;
        let sx = 0, sy = 0;
        for (const p of rect) { sx += p[0]; sy += p[1]; }
        c.centroidMm = rect.length ? [sx / rect.length, sy / rect.length] : [0, 0];
        rectilinearIters += iters;
      }
    }

    return {
      contours: out,
      widthMm,
      heightMm,
      otsuValue,
      appliedThresh: finalThresh,
      outlineMode,
      rectilinearIters,
    };
  } finally {
    gray.delete();
    blurred.delete();
    otsuTmp.delete();
    if (cleaned && cleaned !== binary) cleaned.delete();
    binary.delete();
    contours.delete();
    hierarchy.delete();
  }
}

async function handleExtractContours(payload) {
  const result = extractContours(payload);
  lastTrace = result;
  return result;
}

// --- Rectilinear outline ------------------------------------------------
//
// Iteratively refine an axis-aligned bounding rectangle into a rectilinear
// polygon that approaches the silhouette from outside. Each iteration:
//   1. For every edge of the current polygon, compute the perpendicular
//      "gap" function inward to the silhouette via ray casting.
//   2. Find the edge & range that admit the largest rectangular carve
//      (max width × min depth) subject to the min-segment rule:
//         - notch width  ≥ minSegmentMm
//         - notch depth  ≥ minSegmentMm
//         - leading remnant of the edge: 0 OR ≥ minSegmentMm
//         - trailing remnant of the edge: 0 OR ≥ minSegmentMm
//   3. Apply the carve (replaces the edge with up to 4 new vertices).
// Stop when no edge can fit a valid carve. Output is always strictly
// outside the silhouette (oversize-friendly, per the foam-pocket rule).

function bboxArea(pts) {
  let xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
  for (const [x, y] of pts) {
    if (x < xmin) xmin = x;
    if (x > xmax) xmax = x;
    if (y < ymin) ymin = y;
    if (y > ymax) ymax = y;
  }
  return (xmax - xmin) * (ymax - ymin);
}

// First positive t where ray (rx,ry)+t·(rdx,rdy) hits any silhouette edge,
// or maxT if none. Bounded by maxT so a missing-silhouette ray returns a
// large but finite distance.
function rayDistToSilhouette(rx, ry, rdx, rdy, silh, maxT) {
  let minT = maxT;
  const N = silh.length;
  for (let i = 0; i < N; i++) {
    const p1 = silh[i];
    const p2 = silh[(i + 1) % N];
    const ex = p2[0] - p1[0];
    const ey = p2[1] - p1[1];
    const det = ex * rdy - rdx * ey;
    if (Math.abs(det) < 1e-9) continue;
    const px = p1[0] - rx;
    const py = p1[1] - ry;
    const t = (ex * py - px * ey) / det;
    const u = (rdx * py - rdy * px) / det;
    if (t >= 0 && t < minT && u >= 0 && u <= 1) {
      minT = t;
    }
  }
  return minT;
}

function computeBestCarveForEdge(a, b, silh, minSegMm, sampleStep, safetyMm) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const length = Math.abs(dx) + Math.abs(dy);
  if (length < 2 * minSegMm + sampleStep) return null;

  // Edge direction (sdx,sdy) and inward normal (idx_,idy_) for a CW polygon
  // in image coords. Inward = rotate edge direction 90° CCW in image coords
  // = (-dir.y, dir.x).
  let sdx, sdy, idx_, idy_;
  if (dx > 0 && dy === 0) { sdx = 1;  sdy = 0;  idx_ = 0;  idy_ = 1;  }
  else if (dx === 0 && dy > 0) { sdx = 0;  sdy = 1;  idx_ = -1; idy_ = 0; }
  else if (dx < 0 && dy === 0) { sdx = -1; sdy = 0;  idx_ = 0;  idy_ = -1; }
  else if (dx === 0 && dy < 0) { sdx = 0;  sdy = -1; idx_ = 1;  idy_ = 0;  }
  else return null;

  const numSamples = Math.floor(length / sampleStep) + 1;
  const gaps = new Array(numSamples);
  const maxRayT = length * 4 + 100; // generous bound
  for (let s = 0; s < numSamples; s++) {
    const dist = Math.min(s * sampleStep, length);
    const sx = a[0] + sdx * dist;
    const sy = a[1] + sdy * dist;
    gaps[s] = rayDistToSilhouette(sx, sy, idx_, idy_, silh, maxRayT);
  }

  const minSegSamples = Math.max(2, Math.ceil(minSegMm / sampleStep));
  const lastIdx = numSamples - 1;

  // Valid endpoint indices: 0/lastIdx (snap) or anywhere ≥minSegSamples from each end.
  const aCands = [0];
  for (let s = minSegSamples; s <= lastIdx - minSegSamples; s++) aCands.push(s);
  const bCands = new Set([lastIdx]);
  for (let s = minSegSamples; s <= lastIdx - minSegSamples; s++) bCands.add(s);

  let bestSa = -1, bestSb = -1, bestDepth = 0, bestArea = 0;
  for (const sa of aCands) {
    let minGap = gaps[sa];
    for (let sb = sa + 1; sb <= lastIdx; sb++) {
      if (gaps[sb] < minGap) minGap = gaps[sb];
      if (!bCands.has(sb)) continue;
      if (sb - sa < minSegSamples) continue;
      const depth = minGap - safetyMm;
      if (depth < minSegMm) continue;
      const w = (sb - sa) * sampleStep;
      const area = w * depth;
      if (area > bestArea) {
        bestArea = area;
        bestSa = sa;
        bestSb = sb;
        bestDepth = depth;
      }
    }
  }
  if (bestArea === 0) return null;

  return {
    sStart: Math.min(bestSa * sampleStep, length),
    sEnd: Math.min(bestSb * sampleStep, length),
    depth: bestDepth,
    width: (bestSb - bestSa) * sampleStep,
    sdx, sdy, idx_, idy_,
    snapStart: bestSa === 0,
    snapEnd: bestSb === lastIdx,
  };
}

function applyRectilinearCarve(poly, carve) {
  const N = poly.length;
  const { edgeIdx, sStart, sEnd, depth, sdx, sdy, idx_, idy_, snapStart, snapEnd } = carve;
  const a = poly[edgeIdx];
  const ps = [a[0] + sdx * sStart, a[1] + sdy * sStart];
  const pe = [a[0] + sdx * sEnd,   a[1] + sdy * sEnd];
  const pi1 = [ps[0] + idx_ * depth, ps[1] + idy_ * depth];
  const pi2 = [pe[0] + idx_ * depth, pe[1] + idy_ * depth];

  const result = [];
  for (let i = 0; i < N; i++) {
    if (i === edgeIdx) {
      // When snapStart is true the carve begins exactly at a, which means
      // the previous edge should connect directly to pi1. Pushing both a
      // and ps (which equals a) would create a 180° reversal sliver, so
      // skip both. Same logic for snapEnd / pe / b.
      if (!snapStart) {
        result.push(poly[i]); // a
        result.push(ps);
      }
      result.push(pi1, pi2);
      if (!snapEnd) {
        result.push(pe);
      }
    } else if (i === (edgeIdx + 1) % N) {
      if (!snapEnd) result.push(poly[i]);
    } else {
      result.push(poly[i]);
    }
  }
  return result;
}

// Sweep 0..90° (rectangle has 90° symmetry) and return the rotation angle
// whose axis-aligned bbox of `pts` has the smallest area. Sub-millisecond
// for typical silhouettes — purely a coarse-grid scan.
function findMinAreaBboxAngle(pts) {
  let bestTheta = 0;
  let bestArea = Infinity;
  for (let deg = 0; deg < 90; deg += 1) {
    const theta = (deg * Math.PI) / 180;
    const c = Math.cos(theta), s = Math.sin(theta);
    let xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
    for (const [x, y] of pts) {
      const xr = x * c - y * s;
      const yr = x * s + y * c;
      if (xr < xmin) xmin = xr;
      if (xr > xmax) xmax = xr;
      if (yr < ymin) ymin = yr;
      if (yr > ymax) ymax = yr;
    }
    const area = (xmax - xmin) * (ymax - ymin);
    if (area < bestArea) {
      bestArea = area;
      bestTheta = theta;
    }
  }
  return bestTheta;
}

function rotatePts(pts, theta) {
  const c = Math.cos(theta), s = Math.sin(theta);
  return pts.map(([x, y]) => [x * c - y * s, x * s + y * c]);
}

function rectilinearOutline(silhouette, minSegmentMm) {
  // Pre-rotate so the rectilinear edges follow the silhouette's natural axis
  // rather than the image frame. Min-area bbox is the standard metric and
  // correlates strongly with low vertex count after refinement: a snugger
  // starting bbox means less material to carve out.
  const theta = findMinAreaBboxAngle(silhouette);
  const rotated = rotatePts(silhouette, theta);

  let xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
  for (const [x, y] of rotated) {
    if (x < xmin) xmin = x;
    if (x > xmax) xmax = x;
    if (y < ymin) ymin = y;
    if (y > ymax) ymax = y;
  }

  // Polygon CW in image coords (y down): TL → TR → BR → BL.
  let poly = [
    [xmin, ymin],
    [xmax, ymin],
    [xmax, ymax],
    [xmin, ymax],
  ];

  const sampleStep = minSegmentMm / 4;
  const safetyMm = 0.2;
  const maxIters = 200;
  const maxVerts = 600;
  let iters = 0;

  for (iters = 0; iters < maxIters; iters++) {
    if (poly.length >= maxVerts) break; // pathological-growth guard
    let bestCarve = null;
    let bestArea = 0;

    for (let i = 0; i < poly.length; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % poly.length];
      const c = computeBestCarveForEdge(a, b, rotated, minSegmentMm, sampleStep, safetyMm);
      if (!c) continue;
      const area = c.width * c.depth;
      if (area > bestArea) {
        bestArea = area;
        bestCarve = { ...c, edgeIdx: i };
      }
    }
    if (!bestCarve) break;
    poly = applyRectilinearCarve(poly, bestCarve);
  }

  poly = refineRectilinearTrace(poly, rotated, safetyMm);

  return { poly: rotatePts(poly, -theta), iters };
}

// Greedy chamfering. Walks the rectilinear trace and, at each kept vertex,
// jumps to the farthest forward vertex whose connecting segment stays at
// least `safetyMm` clear of the silhouette AND keeps the silhouette on the
// interior side of the new chord. The interior-side check is what makes
// this topology-preserving — without it, a long chord can sweep around
// the silhouette and exclude it from the polygon entirely.
function refineRectilinearTrace(trace, silhouette, safetyMm) {
  const N = trace.length;
  if (N < 4) return trace;

  // Polygon orientation: interior is on the side where
  //   (V_j - V_i) × (S - V_i)
  // has the same sign as the polygon's signed area. signedAreaSign returns
  // +1 for math-CCW (positive signed area) or -1 for math-CW.
  const interiorSign = signedAreaSign(trace);
  if (interiorSign === 0) return trace; // degenerate

  const keep = new Array(N).fill(true);
  let i = 0;
  let totalSteps = 0;

  while (totalSteps < N) {
    let bestStep = 1;
    const maxStep = Math.min(N - 1, N - totalSteps);
    for (let step = 2; step <= maxStep; step++) {
      const j = (i + step) % N;
      if (isShortcutSafe(trace[i], trace[j], silhouette, safetyMm, interiorSign)) {
        bestStep = step;
      }
    }
    for (let s = 1; s < bestStep; s++) keep[(i + s) % N] = false;
    totalSteps += bestStep;
    i = (i + bestStep) % N;
  }

  const refined = trace.filter((_, idx) => keep[idx]);
  return refined.length >= 3 ? refined : trace;
}

function isShortcutSafe(p1, p2, silh, safetyMm, interiorSign) {
  const N = silh.length;
  const dx = p2[0] - p1[0], dy = p2[1] - p1[1];
  if (dx * dx + dy * dy < 1e-12) return false;

  // 1. Containment: silhouette must stay on the interior side of the chord.
  // (Without this, a long chord can wrap around the silhouette in empty
  //  space — silhouette ends up outside the new polygon entirely.)
  for (let i = 0; i < N; i++) {
    const sx = silh[i][0], sy = silh[i][1];
    const cross = dx * (sy - p1[1]) - dy * (sx - p1[0]);
    if (cross * interiorSign < 0) return false;
  }
  // 2. No proper crossing with silhouette edges.
  for (let i = 0; i < N; i++) {
    const a = silh[i], b = silh[(i + 1) % N];
    if (segSegProperCross(p1, p2, a, b)) return false;
  }
  // 3. Safety buffer: chord must clear every silhouette edge by ≥ safetyMm.
  const safety2 = safetyMm * safetyMm;
  for (let i = 0; i < N; i++) {
    const a = silh[i], b = silh[(i + 1) % N];
    if (segSegDist2(p1, p2, a, b) < safety2) return false;
  }
  return true;
}

function segSegProperCross(p1, p2, p3, p4) {
  const d1 = (p4[0] - p3[0]) * (p1[1] - p3[1]) - (p4[1] - p3[1]) * (p1[0] - p3[0]);
  const d2 = (p4[0] - p3[0]) * (p2[1] - p3[1]) - (p4[1] - p3[1]) * (p2[0] - p3[0]);
  const d3 = (p2[0] - p1[0]) * (p3[1] - p1[1]) - (p2[1] - p1[1]) * (p3[0] - p1[0]);
  const d4 = (p2[0] - p1[0]) * (p4[1] - p1[1]) - (p2[1] - p1[1]) * (p4[0] - p1[0]);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) &&
         ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

// Squared distance from point (px,py) to segment (ax,ay)–(bx,by).
function pointSegDist2(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-12) {
    const ex = px - ax, ey = py - ay;
    return ex * ex + ey * ey;
  }
  let t = ((px - ax) * dx + (py - ay) * dy) / len2;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  const fx = ax + t * dx - px;
  const fy = ay + t * dy - py;
  return fx * fx + fy * fy;
}

// Squared min distance between segments p1-p2 and p3-p4. Returns 0 if they
// cross properly; otherwise the min of the four endpoint-to-other-segment
// distances.
function segSegDist2(p1, p2, p3, p4) {
  if (segSegProperCross(p1, p2, p3, p4)) return 0;
  return Math.min(
    pointSegDist2(p1[0], p1[1], p3[0], p3[1], p4[0], p4[1]),
    pointSegDist2(p2[0], p2[1], p3[0], p3[1], p4[0], p4[1]),
    pointSegDist2(p3[0], p3[1], p1[0], p1[1], p2[0], p2[1]),
    pointSegDist2(p4[0], p4[1], p1[0], p1[1], p2[0], p2[1]),
  );
}


// --- Geometry helpers ---------------------------------------------------

// Sign of the polygon's signed area. +1 for CCW (math convention), -1 for
// CW, 0 for degenerate. Used to detect "interior" relative to each edge.
function signedAreaSign(pts) {
  let s = 0;
  const N = pts.length;
  for (let i = 0; i < N; i++) {
    const a = pts[i], b = pts[(i + 1) % N];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return Math.sign(s);
}

// Collapse edges shorter than minLen by extending the two adjacent edges
// until they meet — "bump the straight line out to absorb the feature".
//
// Strict safety rules to keep pockets from being undersized (per the
// user's rule: oversize is fine, cutting corners is not):
//
//   1. Forward extension only — the intersection of L1(t1) = prev + t1·(a-prev)
//      and L2(t2) = b + t2·(next-b) must satisfy t1 > 1 AND t2 < 0.
//   2. Distance cap proportional to the gap being closed: max(gap × 2, 0.5 mm).
//   3. Outward only — the merged point must lie on the *exterior* side of
//      edge a-b. For a CCW polygon, exterior = right of the edge (cross < 0);
//      for CW, exterior = left (cross > 0). cross * orientation < 0.
//
// If no candidate satisfies all three, the short edge is left alone.
// Better to keep a tiny jag than to slice into the silhouette.
function collapseShortEdges(points, minLen) {
  if (!points || points.length < 4 || minLen <= 0) return points;
  let pts = points.slice();
  const orientation = signedAreaSign(pts);
  if (orientation === 0) return pts;
  let safety = pts.length * 4;

  while (safety-- > 0 && pts.length >= 4) {
    const N = pts.length;
    let bestIdx = -1, bestD = Infinity, bestMerged = null;

    for (let i = 0; i < N; i++) {
      const a = pts[i], b = pts[(i + 1) % N];
      const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (d >= minLen) continue;

      const prev = pts[(i - 1 + N) % N];
      const next = pts[(i + 2) % N];

      const d1x = a[0] - prev[0], d1y = a[1] - prev[1];
      const d2x = next[0] - b[0], d2y = next[1] - b[1];
      const det = d1y * d2x - d1x * d2y;
      if (Math.abs(det) < 1e-9) continue;

      const rx = b[0] - prev[0], ry = b[1] - prev[1];
      const t1 = (d2x * ry - d2y * rx) / det;
      const t2 = (d1x * ry - d1y * rx) / det;
      if (!(t1 > 1 && t2 < 0)) continue;

      const ix = [prev[0] + t1 * d1x, prev[1] + t1 * d1y];
      const farCap = Math.max(d * 2, 0.5);
      const dToA = Math.hypot(ix[0] - a[0], ix[1] - a[1]);
      const dToB = Math.hypot(ix[0] - b[0], ix[1] - b[1]);
      if (dToA > farCap || dToB > farCap) continue;

      // Outward check: merged must land on the exterior side of edge a-b.
      const cross = (b[0] - a[0]) * (ix[1] - a[1]) - (b[1] - a[1]) * (ix[0] - a[0]);
      if (cross * orientation >= 0) continue;

      if (d < bestD) { bestD = d; bestIdx = i; bestMerged = ix; }
    }

    if (bestIdx < 0) break;

    if (bestIdx + 1 < pts.length) {
      pts.splice(bestIdx, 2, bestMerged);
    } else {
      pts.shift();
      pts.pop();
      pts.unshift(bestMerged);
    }
  }

  return pts;
}

// --- Toolpath generation (polygon offset) -------------------------------

function generateToolpath({ toolDiameterMm, contours }) {
  // contours: array of { points: [[x_mm, y_mm], …] } — usually the kept
  // subset filtered on the main thread.
  if (!contours || contours.length === 0) {
    if (!lastTrace) throw new Error('No trace yet — run extractContours first.');
    contours = lastTrace.contours;
  }
  if (!toolDiameterMm || toolDiameterMm <= 0) {
    return { paths: [], inputCount: contours.length, outputCount: 0 };
  }

  // clipper works in integer coordinates; scale mm × 1000 → micrometers.
  const SCALE = 1000;
  const radiusScaled = (toolDiameterMm / 2) * SCALE;
  const arcTolScaled = 0.05 * SCALE; // 0.05 mm arc-approximation tolerance

  const inputPaths = [];
  for (const c of contours) {
    if (!c.points || c.points.length < 3) continue;
    inputPaths.push(c.points.map(p => ({
      X: Math.round(p[0] * SCALE),
      Y: Math.round(p[1] * SCALE),
    })));
  }

  const co = new ClipperLib.ClipperOffset(2.0, arcTolScaled);
  co.AddPaths(inputPaths, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon);

  // Negative delta = inward offset. The cutter centerline runs at
  // (silhouette − tool_radius), so the resulting pocket equals the
  // original silhouette.
  const solution = new ClipperLib.Paths();
  co.Execute(solution, -radiusScaled);

  const paths = [];
  for (const p of solution) {
    if (!p || p.length < 2) continue;
    paths.push({ points: p.map(pt => [pt.X / SCALE, pt.Y / SCALE]) });
  }

  return {
    paths,
    inputCount: inputPaths.length,
    outputCount: paths.length,
    toolDiameterMm,
  };
}

async function handleGenerateToolpath(payload) {
  return generateToolpath(payload);
}

self.onmessage = async (e) => {
  const { id, type, payload } = e.data || {};
  try {
    await cvReady;
    if (type === 'ping') {
      self.postMessage({ id, ok: true });
      return;
    }
    if (type === 'rectify') {
      const result = await handleRectify(payload);
      self.postMessage({ id, ok: true, result }, [result.imageData.data.buffer]);
      return;
    }
    if (type === 'extractContours') {
      const result = await handleExtractContours(payload);
      self.postMessage({ id, ok: true, result });
      return;
    }
    if (type === 'generateToolpath') {
      const result = await handleGenerateToolpath(payload);
      self.postMessage({ id, ok: true, result });
      return;
    }
    self.postMessage({ id, ok: false, error: `Unknown message type: ${type}` });
  } catch (err) {
    self.postMessage({ id, ok: false, error: (err && err.message) || String(err) });
  }
};
