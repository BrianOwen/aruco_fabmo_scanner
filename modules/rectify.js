// Detection + rectification pipeline.
// Port of aruco-frame.py (Quentin Bolsee, MIT CBA, MIT License) to OpenCV.js.
// See ../vendor/aruco-frame/UPSTREAM_README.md for the reference implementation.

const VENDOR_BASE = './vendor/aruco-frame/config';

export async function loadFrameConfigs() {
  const indexRes = await fetch(`${VENDOR_BASE}/config.json`);
  if (!indexRes.ok) throw new Error(`config.json: ${indexRes.status}`);
  const index = await indexRes.json();
  const out = {};
  for (const [name, rel] of Object.entries(index)) {
    // rel is e.g. "./small.json" — strip leading "./"
    const file = rel.replace(/^\.\//, '');
    const r = await fetch(`${VENDOR_BASE}/${file}`);
    if (!r.ok) throw new Error(`${file}: ${r.status}`);
    out[name] = await r.json();
  }
  return out;
}

// --- ArUco detection -----------------------------------------------------

function detectArucoMarkers(cv, grayMat) {
  const dict = cv.getPredefinedDictionary(cv.DICT_4X4_50);
  const params = new cv.aruco_DetectorParameters();
  // Mirror upstream tuning. Some JS bindings don't expose every property; guard.
  try { params.adaptiveThreshWinSizeMax = 40; } catch {}
  try { params.useAruco3Detection = true; } catch {}

  const detector = new cv.aruco_ArucoDetector(dict, params);
  const corners = new cv.MatVector();
  const ids = new cv.Mat();
  const rejected = new cv.MatVector();
  detector.detectMarkers(grayMat, corners, ids, rejected);

  const byId = new Map();
  for (let i = 0; i < ids.rows; i++) {
    const id = ids.data32S[i];
    const m = corners.get(i);
    // m is 1x4 CV_32FC2 — 8 floats: [x0,y0,x1,y1,x2,y2,x3,y3]
    const pts = [];
    for (let k = 0; k < 4; k++) pts.push([m.data32F[2 * k], m.data32F[2 * k + 1]]);
    byId.set(id, pts);
  }

  detector.delete();
  dict.delete();
  params.delete();
  corners.delete();
  ids.delete();
  rejected.delete();

  return byId;
}

function identifyFrame(byId, configs, requested = 'auto') {
  if (requested !== 'auto' && configs[requested]) {
    const cfg = configs[requested];
    const ok = cfg.aruco_id.every(id => byId.has(id));
    return ok ? requested : null;
  }
  for (const [name, cfg] of Object.entries(configs)) {
    if (cfg.aruco_id.every(id => byId.has(id))) return name;
  }
  return null;
}

// --- Geometry helpers ----------------------------------------------------

function pointsToMat(cv, pts) {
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
  // H is a 3x3 CV_64FC1 Mat (cv.findHomography output)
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
  // xy and uv are arrays of 4 corner points (the ArUco quad).
  // Maximum edge-length ratio gives the highest-resolution direction;
  // upstream uses this to set output DPI.
  let maxRatio = 0;
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    const dxy = Math.hypot(xy[j][0] - xy[i][0], xy[j][1] - xy[i][1]);
    const duv = Math.hypot(uv[j][0] - uv[i][0], uv[j][1] - uv[i][1]);
    if (dxy > 0) maxRatio = Math.max(maxRatio, duv / dxy);
  }
  return maxRatio;
}

// --- Corner refinement ---------------------------------------------------

function refineCorners(cv, grayMat, H, frameCfg) {
  // Flatten all listed corner_pos points, compute their approx uv via H.
  const xyAll = [];
  for (const edge of frameCfg.corner_pos) for (const p of edge) xyAll.push(p);
  const uvApprox = applyHomography(H, xyAll);

  // Estimate a safe search window in pixels by mapping a small mm cross
  // around each refinement point and taking the bounding span.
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

  const uvMat = pointsToMat(cv, uvApprox);
  const criteria = new cv.TermCriteria(
    cv.TERM_CRITERIA_COUNT | cv.TERM_CRITERIA_EPS, 40, 0.001
  );
  cv.cornerSubPix(grayMat, uvMat, new cv.Size(winX, winY), new cv.Size(-1, -1), criteria);
  const uvRefined = matToPoints(uvMat);
  uvMat.delete();
  return { xy: xyAll, uv: uvRefined };
}

// --- Output remap --------------------------------------------------------

function buildRemap(cv, H, frameCfg, dotsPerMmOut) {
  const m = frameCfg.margins.inner_content;
  const xmin = m, xmax = frameCfg.width - m;
  const ymin = m, ymax = frameCfg.height - m;
  const wOut = Math.max(1, Math.round(dotsPerMmOut * (xmax - xmin)));
  const hOut = Math.max(1, Math.round(dotsPerMmOut * (ymax - ymin)));

  const map1 = new cv.Mat(hOut, wOut, cv.CV_32FC1);
  const map2 = new cv.Mat(hOut, wOut, cv.CV_32FC1);
  const h = H.data64F;

  // Note: y axis is flipped (ymax at top, ymin at bottom) to match upstream.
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

// --- Top-level pipeline --------------------------------------------------

export function rectify(cv, srcMat, frameConfigs, options = {}) {
  const { requestedFrame = 'auto', refine = true, manualDpi = null } = options;

  const gray = new cv.Mat();
  if (srcMat.channels() === 1) {
    srcMat.copyTo(gray);
  } else if (srcMat.channels() === 4) {
    cv.cvtColor(srcMat, gray, cv.COLOR_RGBA2GRAY);
  } else {
    cv.cvtColor(srcMat, gray, cv.COLOR_BGR2GRAY);
  }

  let byId, frameName, frameCfg, xy_a, uv_a, H, dpi, dotsPerMmOut, projFine;
  let xy_c = null, uv_c = null;
  let map1 = null, map2 = null;
  const out = new cv.Mat();

  try {
    byId = detectArucoMarkers(cv, gray);
    if (byId.size === 0) throw new Error('No ArUco markers detected.');

    frameName = identifyFrame(byId, frameConfigs, requestedFrame);
    if (!frameName) throw new Error('No matching frame configuration found for detected markers.');
    frameCfg = frameConfigs[frameName];

    // Aruco features: match the 4 configured marker IDs to their centers.
    xy_a = []; uv_a = [];
    for (let i = 0; i < 4; i++) {
      const id = frameCfg.aruco_id[i];
      const corners = byId.get(id);
      const cx = (corners[0][0] + corners[1][0] + corners[2][0] + corners[3][0]) / 4;
      const cy = (corners[0][1] + corners[1][1] + corners[2][1] + corners[3][1]) / 4;
      xy_a.push(frameCfg.aruco_pos[i]);
      uv_a.push([cx, cy]);
    }

    const xyMat = pointsToMat(cv, xy_a);
    const uvMat = pointsToMat(cv, uv_a);
    H = cv.findHomography(xyMat, uvMat, 0);
    xyMat.delete();
    uvMat.delete();
    if (H.empty()) {
      H.delete();
      H = null;
      throw new Error('Initial homography solve failed.');
    }
    projFine = H;

    dpi = manualDpi ?? Math.round(dotsPerMm(xy_a, uv_a) * 25.4);
    dotsPerMmOut = dpi / 25.4;
    if (refine) {
      const refined = refineCorners(cv, gray, H, frameCfg);
      xy_c = refined.xy;
      uv_c = refined.uv;
      const xyCMat = pointsToMat(cv, xy_c);
      const uvCMat = pointsToMat(cv, uv_c);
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

    const maps = buildRemap(cv, projFine, frameCfg, dotsPerMmOut);
    map1 = maps.map1;
    map2 = maps.map2;
    cv.remap(srcMat, out, map1, map2, cv.INTER_CUBIC);

    // Upside-down: upstream's heuristic.
    if (uv_a[0][1] < uv_a[2][1]) cv.rotate(out, out, cv.ROTATE_180);

    return {
      mat: out,
      dpi,
      frameName,
      detection: { markers: byId, arucoXY: xy_a, arucoUV: uv_a, cornerXY: xy_c, cornerUV: uv_c },
    };
  } finally {
    gray.delete();
    if (projFine) projFine.delete();
    if (map1) map1.delete();
    if (map2) map2.delete();
  }
}
