// ArUco Frame Scanner — entry point.
// Pure HTML/JS app following v_engraver / pcb_miller pattern.
//
// All OpenCV.js work lives in modules/cv-worker.js (a Web Worker) so the
// main thread never touches cv. The page stays responsive throughout
// loading, WASM compilation, detection, and rectification.

import {
  loadImageFromFile, loadImageFromUrl,
  listCameras, startCamera, stopCamera, captureVideoFrame,
} from './modules/source.js';
import { generateContourPocket } from './modules/pocketing/pocket-gen.js';
import { movesToSbp, movesToGcode } from './modules/pocketing/toolpaths.js';

const EXAMPLE_URL = './vendor/aruco-frame/example/raspi.jpg';
const VENDOR_BASE = './vendor/aruco-frame/config';

const state = {
  configs: null,
  srcDisplay: null,         // HTMLImageElement or HTMLCanvasElement
  result: null,             // { imageData, dpi, frameName, detection }
  trace: null,              // { contours, widthMm, heightMm, otsuValue, appliedThresh }
  toolpath: null,           // { paths, inputCount, outputCount, toolDiameterMm }
  cameraStream: null,
};

const $ = (id) => document.getElementById(id);
const setStatus = (msg) => { $('statusText').textContent = msg; };
const showLoading = (msg) => {
  $('loadingText').textContent = msg ?? 'Working…';
  $('loadingOverlay').classList.remove('hidden');
};
const hideLoading = () => $('loadingOverlay').classList.add('hidden');

// --- Frame configs (tiny JSON, fine to fetch from the main thread) ------

async function loadFrameConfigs() {
  const indexRes = await fetch(`${VENDOR_BASE}/config.json`);
  if (!indexRes.ok) throw new Error(`config.json: ${indexRes.status}`);
  const index = await indexRes.json();
  const out = {};
  for (const [name, rel] of Object.entries(index)) {
    const file = rel.replace(/^\.\//, '');
    const r = await fetch(`${VENDOR_BASE}/${file}`);
    if (!r.ok) throw new Error(`${file}: ${r.status}`);
    out[name] = await r.json();
  }
  return out;
}

// --- Worker plumbing -----------------------------------------------------

let workerPromise = null;
let workerInstance = null;
let nextMsgId = 0;
const pending = new Map();

function ensureWorker() {
  if (workerPromise) return workerPromise;
  workerPromise = new Promise((resolve, reject) => {
    setStatus('Starting OpenCV worker (downloading ~10 MB)…');
    let worker;
    try {
      worker = new Worker('./modules/cv-worker.js');
    } catch (err) {
      reject(err);
      return;
    }
    worker.onmessage = (e) => {
      const { id, ok, result, error } = e.data || {};
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      if (ok) p.resolve(result);
      else p.reject(new Error(error || 'Worker error'));
    };
    worker.onerror = (e) => {
      const msg = `Worker error: ${e.message || ''} ${e.filename ? `@ ${e.filename}:${e.lineno}` : ''}`.trim();
      reject(new Error(msg));
    };
    // Ping to confirm OpenCV inside the worker is ready.
    callWorkerVia(worker, 'ping', {})
      .then(() => { workerInstance = worker; resolve(worker); })
      .catch(reject);
  });
  return workerPromise;
}

function callWorkerVia(worker, type, payload, transfer = [], timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const id = ++nextMsgId;
    const timer = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`Worker call '${type}' timed out after ${timeoutMs / 1000}s`));
      }
    }, timeoutMs);
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    worker.postMessage({ id, type, payload }, transfer);
  });
}

async function callWorker(type, payload, transfer = []) {
  const worker = await ensureWorker();
  return callWorkerVia(worker, type, payload, transfer);
}

// --- Source pipeline -----------------------------------------------------

function disposeResult() {
  state.result = null;
  state.trace = null;
  state.toolpath = null;
  $('downloadBtn').disabled = true;
  $('downloadSvgBtn').disabled = true;
  $('traceSection').classList.add('hidden');
  $('traceInfo').classList.add('hidden');
  $('toolpathSection').classList.add('hidden');
  $('toolpathInfo').classList.add('hidden');
}

async function setSourceFromImageElement(el) {
  disposeResult();
  state.srcDisplay = el;
  drawToCanvas($('inputCanvas'), el);
  switchView('input');
  $('runBtn').disabled = false;
  const w = el.naturalWidth || el.width;
  const h = el.naturalHeight || el.height;
  let msg = `Loaded ${w} × ${h}`;
  if (w < 1280) {
    msg += ` — low res, ArUco may fail (≥1280 px wide recommended).`;
  }
  setStatus(msg);
}

function drawToCanvas(canvas, source) {
  const w = source.naturalWidth || source.width;
  const h = source.naturalHeight || source.height;
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d').drawImage(source, 0, 0);
}

// --- View switching ------------------------------------------------------

function switchView(name) {
  for (const tab of document.querySelectorAll('.view-tab')) {
    tab.classList.toggle('active', tab.dataset.view === name);
  }
  for (const c of document.querySelectorAll('.view-canvas')) {
    c.classList.toggle('hidden', c.id !== `${name}Canvas`);
  }
}

// --- Detection visualization --------------------------------------------

function drawDetectionOverlay() {
  if (!state.srcDisplay || !state.result) return;
  const canvas = $('detectCanvas');
  drawToCanvas(canvas, state.srcDisplay);
  const ctx = canvas.getContext('2d');
  const { detection } = state.result;

  ctx.strokeStyle = 'rgba(255, 200, 0, 0.9)';
  ctx.lineWidth = Math.max(2, canvas.width / 600);
  ctx.beginPath();
  detection.arucoUV.forEach((p, i) => {
    if (i === 0) ctx.moveTo(p[0], p[1]); else ctx.lineTo(p[0], p[1]);
  });
  ctx.closePath();
  ctx.stroke();
  ctx.fillStyle = 'rgba(255, 200, 0, 0.9)';
  for (const [x, y] of detection.arucoUV) {
    ctx.beginPath();
    ctx.arc(x, y, Math.max(4, canvas.width / 300), 0, 2 * Math.PI);
    ctx.fill();
  }

  if (detection.cornerUV) {
    ctx.fillStyle = 'rgba(80, 160, 255, 0.9)';
    for (const [x, y] of detection.cornerUV) {
      ctx.beginPath();
      ctx.arc(x, y, Math.max(3, canvas.width / 500), 0, 2 * Math.PI);
      ctx.fill();
    }
  }
}

function drawRectified() {
  if (!state.result) return;
  const canvas = $('outputCanvas');
  const { imageData } = state.result;
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  canvas.getContext('2d').putImageData(imageData, 0, 0);
}

function keptContours() {
  return state.trace ? state.trace.contours.filter(c => c.kept !== false) : [];
}

function pointInPolygon(px, py, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0], yi = pts[i][1];
    const xj = pts[j][0], yj = pts[j][1];
    if (((yi > py) !== (yj > py)) && (px < (xj - xi) * (py - yi) / (yj - yi) + xi)) {
      inside = !inside;
    }
  }
  return inside;
}

// Map a mouse event on a canvas (which is rendered with object-fit:contain,
// so the displayed area is letterboxed inside the element box) to canvas
// pixel coordinates. Returns null if the click landed in the letterbox.
function canvasEventToPixel(canvas, e) {
  const rect = canvas.getBoundingClientRect();
  const cx = e.clientX - rect.left;
  const cy = e.clientY - rect.top;
  const aspectImg = canvas.width / canvas.height;
  const aspectBox = rect.width / rect.height;
  let dispW, dispH, offX, offY;
  if (aspectImg > aspectBox) {
    dispW = rect.width;
    dispH = rect.width / aspectImg;
    offX = 0;
    offY = (rect.height - dispH) / 2;
  } else {
    dispH = rect.height;
    dispW = rect.height * aspectImg;
    offX = (rect.width - dispW) / 2;
    offY = 0;
  }
  if (cx < offX || cx > offX + dispW) return null;
  if (cy < offY || cy > offY + dispH) return null;
  return {
    px: (cx - offX) * canvas.width / dispW,
    py: (cy - offY) * canvas.height / dispH,
  };
}

function handleTraceClick(e) {
  if (!state.result || !state.trace) return;
  const canvas = $('traceCanvas');
  const pos = canvasEventToPixel(canvas, e);
  if (!pos) return;
  const pxPerMm = state.result.dpi / 25.4;
  const mmX = pos.px / pxPerMm;
  const mmY = pos.py / pxPerMm;

  // Hit-test smallest containing contour (innermost wins when nested).
  let hitIdx = -1;
  let hitArea = Infinity;
  for (let i = 0; i < state.trace.contours.length; i++) {
    const c = state.trace.contours[i];
    if (pointInPolygon(mmX, mmY, c.points) && c.areaMm2 < hitArea) {
      hitArea = c.areaMm2;
      hitIdx = i;
    }
  }
  if (hitIdx < 0) return;

  const c = state.trace.contours[hitIdx];
  c.kept = c.kept === false; // toggle (false → true, anything else → false)

  drawTraceOverlay();
  // Don't auto-run pocket gen on click — invalidate any existing
  // toolpath since the kept set changed.
  invalidateToolpath();
  drawPreview();
  updateTraceInfo();
  $('downloadSvgBtn').disabled = keptContours().length === 0;
}

function updateTraceInfo() {
  if (!state.trace) return;
  const totalAreaMm2 = state.trace.contours.reduce((s, c) => s + c.areaMm2, 0);
  const totalVerts = state.trace.contours.reduce((s, c) => s + c.points.length, 0);
  const keptCount = keptContours().length;
  let info =
    `Mode:        ${state.trace.outlineMode}\n` +
    `Contours:    ${state.trace.contours.length}  (${keptCount} kept, ${totalVerts} verts)\n` +
    `Otsu thr:    ${state.trace.otsuValue}  (applied ${state.trace.appliedThresh})\n` +
    `Total area:  ${Math.round(totalAreaMm2)} mm²`;
  if (state.trace.outlineMode === 'rectilinear') {
    info += `\nCarves:      ${state.trace.rectilinearIters}`;
  }
  info += `\n\nClick contours in this view to toggle kept/skipped.`;
  $('traceInfo').textContent = info;
}

function drawTraceOverlay() {
  if (!state.result || !state.trace) return;
  const canvas = $('traceCanvas');
  const { imageData, dpi } = state.result;
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  const ctx = canvas.getContext('2d');

  // Rectified image, dimmed so contours pop.
  ctx.putImageData(imageData, 0, 0);
  ctx.fillStyle = 'rgba(0, 0, 0, 0.55)';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const pxPerMm = dpi / 25.4;
  const lineW = Math.max(2, canvas.width / 800);

  // Two passes: rejected contours first (drawn faintly), kept on top.
  for (const c of state.trace.contours) {
    if (c.points.length < 2) continue;
    const isKept = c.kept !== false;
    ctx.beginPath();
    for (let i = 0; i < c.points.length; i++) {
      const px = c.points[i][0] * pxPerMm;
      const py = c.points[i][1] * pxPerMm;
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.closePath();
    if (isKept) {
      ctx.strokeStyle = 'rgba(0, 220, 255, 0.95)';
      ctx.fillStyle = 'rgba(0, 220, 255, 0.18)';
      ctx.lineWidth = lineW;
      ctx.setLineDash([]);
      ctx.fill();
      ctx.stroke();
    } else {
      ctx.strokeStyle = 'rgba(180, 180, 180, 0.6)';
      ctx.lineWidth = Math.max(1, lineW * 0.6);
      ctx.setLineDash([lineW * 3, lineW * 2]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  ctx.font = `${Math.max(14, canvas.width / 80)}px monospace`;
  ctx.lineWidth = 3;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const c of state.trace.contours) {
    if (!c.centroidMm) continue;
    const isKept = c.kept !== false;
    ctx.fillStyle = isKept ? 'rgba(255, 255, 255, 0.95)' : 'rgba(180, 180, 180, 0.6)';
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.85)';
    const px = c.centroidMm[0] * pxPerMm;
    const py = c.centroidMm[1] * pxPerMm;
    const label = `${Math.round(c.areaMm2)} mm²`;
    if (isKept) ctx.strokeText(label, px, py);
    ctx.fillText(label, px, py);
  }
  ctx.textAlign = 'start';
  ctx.textBaseline = 'alphabetic';
}

function drawPreview() {
  // Clean SVG-style preview: white "paper", black contour outlines, no
  // photo background. Drawn at the rectified image's pixel size so the
  // CSS object-fit scaling matches the other tabs. Layers (contours,
  // toolpath, …) are independently togglable via the layers param.
  if (!state.result || !state.trace) return;
  const canvas = $('previewCanvas');
  const { imageData, dpi } = state.result;
  canvas.width = imageData.width;
  canvas.height = imageData.height;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const pxPerMm = dpi / 25.4;

  // Contour layer (kept only — rejected contours don't render in Preview
  // since the SVG export and toolpath only see kept contours too).
  // When a toolpath has been generated, the machinable boundary (post
  // tool-radius open morphology) is what actually got pocketed; draw the
  // original contour faintly underneath so the user sees what got filtered.
  const baseLineW = Math.max(2, canvas.width / 1000);
  const machinable = state.toolpath?.machinableRegions ?? null;

  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // Pass 1: original kept contours
  ctx.strokeStyle = machinable ? 'rgba(0, 0, 0, 0.25)' : 'black';
  ctx.lineWidth = machinable ? Math.max(1, baseLineW * 0.6) : baseLineW;
  ctx.setLineDash(machinable ? [Math.max(4, canvas.width / 400), Math.max(3, canvas.width / 600)] : []);
  for (const c of keptContours()) {
    if (c.points.length < 2) continue;
    ctx.beginPath();
    for (let i = 0; i < c.points.length; i++) {
      const px = c.points[i][0] * pxPerMm;
      const py = c.points[i][1] * pxPerMm;
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.stroke();
  }
  ctx.setLineDash([]);

  // Pass 2: machinable regions (only when a toolpath has been generated)
  if (machinable) {
    ctx.strokeStyle = 'black';
    ctx.lineWidth = baseLineW;
    for (const region of machinable) {
      if (region.length < 2) continue;
      ctx.beginPath();
      for (let i = 0; i < region.length; i++) {
        const px = region[i][0] * pxPerMm;
        const py = region[i][1] * pxPerMm;
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.stroke();
    }
  }

  // Toolpath layer: walk the moves array. Feeds (linear cuts) drawn in
  // solid red; rapids drawn in dashed green. Z-only moves and comments
  // skipped — this is a top-down 2D preview.
  if (state.toolpath?.moves?.length) {
    const feedW = Math.max(1, canvas.width / 1500);
    const rapidW = Math.max(0.7, canvas.width / 2200);
    const dashLen = Math.max(6, canvas.width / 300);

    let lastX = 0, lastY = 0, lastZ = 0;
    let firstSet = false;

    for (const m of state.toolpath.moves) {
      if (m.type === 'comment') continue;
      const nx = m.x !== undefined ? m.x : lastX;
      const ny = m.y !== undefined ? m.y : lastY;
      const nz = m.z !== undefined ? m.z : lastZ;
      // Skip pure Z moves (no X/Y change) — invisible in 2D preview anyway.
      if (firstSet && nx === lastX && ny === lastY) {
        lastZ = nz;
        continue;
      }
      if (firstSet) {
        ctx.beginPath();
        ctx.moveTo(lastX * pxPerMm, lastY * pxPerMm);
        ctx.lineTo(nx * pxPerMm, ny * pxPerMm);
        if (m.type === 'rapid') {
          ctx.strokeStyle = 'rgba(0, 180, 80, 0.55)';
          ctx.lineWidth = rapidW;
          ctx.setLineDash([dashLen, dashLen * 0.6]);
        } else {
          ctx.strokeStyle = 'rgba(220, 60, 60, 0.95)';
          ctx.lineWidth = feedW;
          ctx.setLineDash([]);
        }
        ctx.stroke();
      }
      lastX = nx; lastY = ny; lastZ = nz; firstSet = true;
    }
    ctx.setLineDash([]);
  }
}

// --- Run -----------------------------------------------------------------

async function run() {
  if (!state.srcDisplay) return;
  showLoading('Detecting & rectifying…');
  await new Promise(r => setTimeout(r, 0));

  try {
    if (!state.configs) state.configs = await loadFrameConfigs();
    disposeResult();

    const requestedFrame = $('frameSelect').value;
    const refine = $('refineCorners').checked;
    const manualDpiVal = $('manualDpi').value;
    const manualDpi = manualDpiVal ? parseInt(manualDpiVal, 10) : null;

    // createImageBitmap on HTMLImageElement / HTMLCanvasElement returns a
    // transferable image. Sending it to the worker avoids a pixel copy.
    const bitmap = await createImageBitmap(state.srcDisplay);

    const result = await callWorker(
      'rectify',
      { imageBitmap: bitmap, configs: state.configs, options: { requestedFrame, refine, manualDpi } },
      [bitmap]
    );
    state.result = result;

    drawDetectionOverlay();
    drawRectified();
    switchView('output');

    const cfg = state.configs[result.frameName];
    const inner = cfg.margins.inner_content;
    const wMm = cfg.width - 2 * inner;
    const hMm = cfg.height - 2 * inner;
    $('runInfo').classList.remove('hidden');
    const refineNote = $('refineCorners').checked
      ? (result.refineApplied ? 'on' : 'skipped (cornerSubPix unavailable)')
      : 'off';
    $('runInfo').textContent =
      `Frame:  ${result.frameName}\n` +
      `DPI:    ${result.dpi}\n` +
      `Out:    ${result.imageData.width} × ${result.imageData.height} px\n` +
      `Size:   ${wMm.toFixed(1)} × ${hMm.toFixed(1)} mm\n` +
      `Refine: ${refineNote}`;
    $('downloadBtn').disabled = false;
    setStatus(`Rectified at ${result.dpi} DPI`);

    // Reveal the trace + toolpath sections and kick off an initial trace
    // using current slider values. The view stays on Rectified so the user
    // can verify rectification first, then switch to Trace/Preview.
    $('traceSection').classList.remove('hidden');
    $('toolpathSection').classList.remove('hidden');
    runTrace();
  } catch (err) {
    console.error(err);
    $('runInfo').classList.remove('hidden');
    $('runInfo').textContent = `Error: ${err.message}`;
    setStatus(`Error: ${err.message}`);
  } finally {
    hideLoading();
  }
}

// --- Trace ---------------------------------------------------------------

let traceDebounceTimer = null;
let traceInFlight = false;
let traceQueued = false;

function scheduleTrace() {
  clearTimeout(traceDebounceTimer);
  traceDebounceTimer = setTimeout(() => {
    if (traceInFlight) { traceQueued = true; return; }
    runTrace();
  }, 120);
}

function readTraceParams() {
  return {
    blurPx: parseInt($('blurPx').value, 10) || 0,
    thresholdOffset: parseInt($('threshOffset').value, 10) || 0,
    morphClosePx: parseInt($('morphClosePx').value, 10) || 0,
    minAreaMm2: parseFloat($('minAreaMm2').value) || 0,
    simplifyMm: parseFloat($('simplifyMm').value) || 0,
    minFeatureMm: parseFloat($('minFeatureMm').value) || 0,
    outlineMode: $('outlineMode').value || 'polygon',
  };
}

async function runTrace() {
  if (!state.result) return;
  traceInFlight = true;
  try {
    const params = readTraceParams();
    const trace = await callWorker('extractContours', params);
    // Initialize kept = true for all contours. (Resets on every re-trace
    // — sliders or mode change wipe selection.)
    for (const c of trace.contours) c.kept = true;
    state.trace = trace;

    drawTraceOverlay();
    // drawPreview is called from runToolpath below (which always runs after
    // trace), so the preview draws contours + toolpath in a single pass.
    $('traceInfo').classList.remove('hidden');
    updateTraceInfo();
    $('downloadSvgBtn').disabled = keptContours().length === 0;
    // Pocket generation is on-demand now (heavy compute) — invalidate
    // any previous result so the preview doesn't show a stale toolpath.
    invalidateToolpath();
  } catch (err) {
    console.error(err);
    $('traceInfo').classList.remove('hidden');
    $('traceInfo').textContent = `Trace error: ${err.message}`;
    $('downloadSvgBtn').disabled = true;
  } finally {
    traceInFlight = false;
    if (traceQueued) {
      traceQueued = false;
      scheduleTrace();
    }
  }
}

// --- Toolpath ------------------------------------------------------------

function invalidateToolpath() {
  state.toolpath = null;
  $('downloadSbpBtn').disabled = true;
  $('downloadGcodeBtn').disabled = true;
  $('toolpathInfo').classList.add('hidden');
  // Redraw preview so the toolpath layer disappears immediately.
  if (state.trace) drawPreview();
}

// Tool-radius boundary filter: morphological opening (inset by r, then
// outset by r). Removes features narrower than the tool diameter — exactly
// the cracks/notches the bit physically can't reach. Returns an array of
// polygons (in mm, [[x,y]…] form), possibly empty (whole boundary too
// narrow) or split into multiple regions.
function machinableContour(points, toolRadiusMm) {
  if (typeof ClipperLib === 'undefined' || toolRadiusMm <= 0) return [points];

  const SCALE = 1000; // mm × 1000 → integer micrometers
  const r = toolRadiusMm * SCALE;
  // Arc tolerance set deliberately coarse (0.25 mm). pocket-gen's
  // splitToSimple is exponential in crossing count, and offset arcs
  // approximated with many short segments are the leading source of
  // crossings. 0.25 mm is well below typical CNC accuracy expectations
  // for foam pockets but cuts the polygon vertex count drastically.
  const arcTol = 0.25 * SCALE;

  const inputPath = points.map(p => ({
    X: Math.round(p[0] * SCALE),
    Y: Math.round(p[1] * SCALE),
  }));

  const co1 = new ClipperLib.ClipperOffset(2.0, arcTol);
  co1.AddPaths([inputPath], ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon);
  const inset = new ClipperLib.Paths();
  co1.Execute(inset, -r);
  if (!inset || inset.length === 0) return [];

  const co2 = new ClipperLib.ClipperOffset(2.0, arcTol);
  co2.AddPaths(inset, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon);
  const outset = new ClipperLib.Paths();
  co2.Execute(outset, r);
  if (!outset || outset.length === 0) return [];

  // Drop near-collinear and near-coincident vertices. Tolerance proportional
  // to tool radius — features below 1% of tool radius are noise the bit
  // can't resolve anyway. Keeps pocket-gen well-behaved on complex inputs.
  const cleanTol = Math.max(50, 0.01 * r); // ≥ 0.05 mm in scaled units
  let cleaned = outset;
  if (ClipperLib.Clipper && ClipperLib.Clipper.CleanPolygons) {
    cleaned = ClipperLib.Clipper.CleanPolygons(outset, cleanTol) || outset;
  }

  return cleaned
    .filter(path => path && path.length >= 3)
    .map(path => path.map(pt => [pt.X / SCALE, pt.Y / SCALE]));
}

function readPocketParams() {
  return {
    dia: parseFloat($('toolDiameterMm').value) || 0,
    totalDepth: parseFloat($('totalDepthMm').value) || 0,
    depthPerPass: parseFloat($('depthPerPassMm').value) || 0,
    stepoverPct: parseFloat($('stepoverPct').value) || 0,
    feedRate: parseFloat($('feedRate').value) || 0,
    plungeRate: parseFloat($('plungeRate').value) || 0,
    safeZ: parseFloat($('safeZMm').value) || 0,
  };
}

function totalFeedDistanceMm(moves) {
  let last = { x: 0, y: 0, z: 0 };
  let dist = 0;
  for (const m of moves) {
    if (m.type === 'comment') continue;
    const x = m.x !== undefined ? m.x : last.x;
    const y = m.y !== undefined ? m.y : last.y;
    const z = m.z !== undefined ? m.z : last.z;
    if (m.type === 'linear') {
      dist += Math.hypot(x - last.x, y - last.y, z - last.z);
    }
    last = { x, y, z };
  }
  return dist;
}

// Yield to the browser so DOM updates render before we hand control
// back to a synchronous compute.
function repaint() {
  return new Promise(resolve => requestAnimationFrame(() => resolve()));
}

async function runToolpath() {
  if (!state.trace) return;
  const p = readPocketParams();
  if (p.dia <= 0 || p.totalDepth <= 0 || p.depthPerPass <= 0) {
    state.toolpath = null;
    $('toolpathInfo').classList.add('hidden');
    $('downloadSbpBtn').disabled = true;
    $('downloadGcodeBtn').disabled = true;
    drawPreview();
    return;
  }
  const kept = keptContours();
  if (kept.length === 0) {
    state.toolpath = null;
    $('toolpathInfo').classList.remove('hidden');
    $('toolpathInfo').textContent = 'No contours kept — click contours in the Trace tab to enable.';
    $('downloadSbpBtn').disabled = true;
    $('downloadGcodeBtn').disabled = true;
    drawPreview();
    return;
  }

  // Show progress immediately so the user sees something even if a single
  // pocket compute is slow. Each per-contour update yields to repaint.
  $('toolpathInfo').classList.remove('hidden');
  const log = [];
  log.push(`ClipperLib: ${typeof ClipperLib === 'undefined' ? 'NOT LOADED — morphology disabled' : 'ready'}`);
  log.push(`Tool ⌀ ${p.dia} mm, depth ${p.totalDepth}/${p.depthPerPass} mm`);
  log.push(`Generating ${kept.length} pocket(s)…`);
  $('toolpathInfo').textContent = log.join('\n');
  await repaint();

  try {
    const tool = {
      diameter: p.dia,
      feedRate: p.feedRate,
      plungeRate: p.plungeRate,
      safeZ: p.safeZ,
    };
    const moves = [];
    const offsetContours = [];
    const machinableRegions = []; // for preview: post-morphology boundaries
    let droppedCount = 0;
    let pocketIdx = 0;
    let originalVertexCount = 0;
    let machinableVertexCount = 0;

    for (let i = 0; i < kept.length; i++) {
      const c = kept[i];
      originalVertexCount += c.points.length;

      log.push(`Contour ${i + 1}: morphology on ${c.points.length} verts…`);
      $('toolpathInfo').textContent = log.join('\n');
      await repaint();

      const regions = machinableContour(c.points, p.dia / 2);
      if (regions.length === 0) {
        log[log.length - 1] = `Contour ${i + 1}: ${c.points.length} verts → DROPPED (narrower than tool)`;
        $('toolpathInfo').textContent = log.join('\n');
        await repaint();
        droppedCount++;
        moves.push({ type: 'comment', text: `Contour ${i + 1} skipped — narrower than tool everywhere` });
        continue;
      }
      const totalRegionVerts = regions.reduce((s, r) => s + r.length, 0);
      for (const region of regions) machinableVertexCount += region.length;
      log[log.length - 1] = `Contour ${i + 1}: ${c.points.length} → ${totalRegionVerts} verts (${regions.length} region${regions.length > 1 ? 's' : ''}). Pocketing…`;
      $('toolpathInfo').textContent = log.join('\n');
      await repaint();
      for (let r = 0; r < regions.length; r++) {
        pocketIdx++;
        const region = regions[r];
        machinableRegions.push(region);
        const boundary = region.map(pt => ({ x: pt[0], y: pt[1] }));
        const edgeTypes = new Array(boundary.length).fill('wall');
        const label = regions.length > 1
          ? `Pocket ${pocketIdx} (contour ${i + 1}, region ${r + 1}/${regions.length})`
          : `Pocket ${pocketIdx} (contour ${i + 1})`;
        moves.push({ type: 'comment', text: label });
        const t0 = performance.now();
        const result = generateContourPocket(
          boundary, edgeTypes, tool, p.totalDepth, p.depthPerPass, p.stepoverPct, p.safeZ,
        );
        const ms = (performance.now() - t0).toFixed(0);
        // Loop, not spread — `arr.push(...big)` blows the stack when the
        // pocket has tens of thousands of moves (engine arg limit).
        for (const m of result.moves) moves.push(m);
        for (const c2 of result.contours) offsetContours.push(c2);
        log[log.length - 1] += ` ✓ ${result.moves.length} moves (${ms} ms)`;
        $('toolpathInfo').textContent = log.join('\n');
        await repaint();
      }
    }
    moves.push({ type: 'rapid', z: p.safeZ });

    const feedLen = totalFeedDistanceMm(moves);
    const estMin = p.feedRate > 0 ? feedLen / p.feedRate : 0;
    const passes = Math.ceil(p.totalDepth / p.depthPerPass);

    state.toolpath = { moves, offsetContours, machinableRegions, params: p };

    $('toolpathInfo').classList.remove('hidden');
    let info =
      `Pockets:    ${pocketIdx} (from ${kept.length} contour${kept.length > 1 ? 's' : ''})\n` +
      `Vertices:   ${originalVertexCount} → ${machinableVertexCount} (after tool-radius filter)\n` +
      `Tool ⌀:    ${p.dia} mm\n` +
      `Depth:     ${p.totalDepth} mm in ${passes} pass${passes > 1 ? 'es' : ''}\n` +
      `Stepover:  ${p.stepoverPct}% (${(p.dia * p.stepoverPct / 100).toFixed(2)} mm)\n` +
      `Cut len:   ${(feedLen / 1000).toFixed(2)} m\n` +
      `Est time:  ${estMin.toFixed(1)} min`;
    if (droppedCount > 0) {
      info += `\nDropped:    ${droppedCount} contour${droppedCount > 1 ? 's' : ''} (too narrow for tool)`;
    }
    $('toolpathInfo').textContent = info;
    $('downloadSbpBtn').disabled = false;
    $('downloadGcodeBtn').disabled = false;
    drawPreview();
  } catch (err) {
    console.error(err);
    state.toolpath = null;
    $('toolpathInfo').classList.remove('hidden');
    $('toolpathInfo').textContent = `Pocket error: ${err.message}`;
    $('downloadSbpBtn').disabled = true;
    $('downloadGcodeBtn').disabled = true;
    drawPreview();
  }
}

// --- SVG export ----------------------------------------------------------

function buildSvg() {
  if (!state.trace) return null;
  const w = state.trace.widthMm.toFixed(2);
  const h = state.trace.heightMm.toFixed(2);
  const paths = keptContours().map(c => {
    if (c.points.length < 2) return '';
    const d = c.points
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p[0].toFixed(3)} ${p[1].toFixed(3)}`)
      .join(' ') + ' Z';
    return `    <path d="${d}" />`;
  }).filter(Boolean).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg"
     width="${w}mm" height="${h}mm"
     viewBox="0 0 ${w} ${h}">
  <g fill="none" stroke="black" stroke-width="0.2">
${paths}
  </g>
</svg>
`;
}

function downloadSvg() {
  const svg = buildSvg();
  if (!svg) return;
  triggerDownload(`aruco_trace_${state.result?.frameName ?? 'scan'}.svg`,
    new Blob([svg], { type: 'image/svg+xml' }));
}

function triggerDownload(filename, blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadSbp() {
  if (!state.toolpath) return;
  const body = movesToSbp(state.toolpath.moves);
  // SBP files are typically run on a machine pre-configured for units.
  // Add a comment header so the user knows this file is mm.
  const header = `'aruco_fabmo_scanner pocket toolpath\n'units: millimeters\n`;
  triggerDownload(`aruco_pocket_${state.result?.frameName ?? 'scan'}.sbp`,
    new Blob([header + body], { type: 'text/plain' }));
}

function downloadGcode() {
  if (!state.toolpath) return;
  const body = movesToGcode(state.toolpath.moves, { feedRate: state.toolpath.params.feedRate });
  const header =
    `(aruco_fabmo_scanner pocket toolpath)\n` +
    `(units: millimeters)\n` +
    `G21\nG17\nG90\n`;
  const footer = `M5\nM30\n`;
  triggerDownload(`aruco_pocket_${state.result?.frameName ?? 'scan'}.gcode`,
    new Blob([header + body + footer], { type: 'text/plain' }));
}

// --- PNG export with embedded DPI ---------------------------------------

function crc32(bytes) {
  let table = crc32.table;
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      table[n] = c;
    }
    crc32.table = table;
  }
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = table[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function u32be(n) {
  return new Uint8Array([(n >>> 24) & 0xFF, (n >>> 16) & 0xFF, (n >>> 8) & 0xFF, n & 0xFF]);
}

function injectPhys(pngBytes, dpi) {
  const ppm = Math.round(dpi / 0.0254);
  const typeAndData = new Uint8Array(4 + 9);
  typeAndData.set([0x70, 0x48, 0x59, 0x73]); // "pHYs"
  typeAndData.set(u32be(ppm), 4);
  typeAndData.set(u32be(ppm), 8);
  typeAndData[12] = 1;
  const crc = crc32(typeAndData);

  const chunk = new Uint8Array(4 + typeAndData.length + 4);
  chunk.set(u32be(9), 0);
  chunk.set(typeAndData, 4);
  chunk.set(u32be(crc), 4 + typeAndData.length);

  let idatStart = -1;
  for (let i = 8; i < pngBytes.length - 8; i++) {
    if (pngBytes[i + 4] === 0x49 && pngBytes[i + 5] === 0x44
     && pngBytes[i + 6] === 0x41 && pngBytes[i + 7] === 0x54) {
      idatStart = i;
      break;
    }
    const len = (pngBytes[i] << 24) | (pngBytes[i + 1] << 16) | (pngBytes[i + 2] << 8) | pngBytes[i + 3];
    i += 7 + len + 4;
  }
  if (idatStart < 0) return pngBytes;

  const out = new Uint8Array(pngBytes.length + chunk.length);
  out.set(pngBytes.subarray(0, idatStart), 0);
  out.set(chunk, idatStart);
  out.set(pngBytes.subarray(idatStart), idatStart + chunk.length);
  return out;
}

async function downloadResult() {
  if (!state.result) return;
  const canvas = $('outputCanvas');
  const blob = await new Promise(res => canvas.toBlob(res, 'image/png'));
  const buf = new Uint8Array(await blob.arrayBuffer());
  const withDpi = injectPhys(buf, state.result.dpi);
  const out = new Blob([withDpi], { type: 'image/png' });
  const url = URL.createObjectURL(out);
  const a = document.createElement('a');
  a.href = url;
  a.download = `aruco_scan_${state.result.dpi}_DPI.png`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// --- DOM wiring ----------------------------------------------------------

function wireSourceTabs() {
  for (const tab of document.querySelectorAll('.src-tab')) {
    tab.addEventListener('click', () => {
      for (const t of document.querySelectorAll('.src-tab')) t.classList.toggle('active', t === tab);
      const which = tab.dataset.src;
      $('srcFile').classList.toggle('hidden', which !== 'file');
      $('srcCamera').classList.toggle('hidden', which !== 'camera');
      if (which !== 'camera' && state.cameraStream) {
        stopCamera(state.cameraStream);
        state.cameraStream = null;
        $('camCaptureBtn').disabled = true;
      }
    });
  }
}

function wireFileSource() {
  const dz = $('dropZone');
  const input = $('fileInput');

  const handleFile = async (file) => {
    if (!file) return;
    showLoading('Loading image…');
    try {
      const img = await loadImageFromFile(file);
      await setSourceFromImageElement(img);
    } catch (err) {
      setStatus(`Load failed: ${err.message}`);
    } finally {
      hideLoading();
    }
  };

  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('drag-over'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('drag-over'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    dz.classList.remove('drag-over');
    handleFile(e.dataTransfer.files[0]);
  });
  input.addEventListener('change', (e) => handleFile(e.target.files[0]));

  $('loadExampleBtn').addEventListener('click', async () => {
    showLoading('Loading example…');
    try {
      const img = await loadImageFromUrl(EXAMPLE_URL);
      await setSourceFromImageElement(img);
    } catch (err) {
      setStatus(`Example load failed: ${err.message}`);
    } finally {
      hideLoading();
    }
  });
}

async function refreshCameraList() {
  const select = $('camSelect');
  const cams = await listCameras();
  select.innerHTML = '';
  if (cams.length === 0) {
    const opt = document.createElement('option');
    opt.textContent = '(grant permission first)';
    opt.value = '';
    select.appendChild(opt);
    return;
  }
  for (const c of cams) {
    const opt = document.createElement('option');
    opt.value = c.deviceId;
    opt.textContent = c.label || `Camera ${c.deviceId.slice(0, 6)}`;
    select.appendChild(opt);
  }
}

function wireCameraSource() {
  refreshCameraList();
  navigator.mediaDevices?.addEventListener?.('devicechange', refreshCameraList);

  $('camStartBtn').addEventListener('click', async () => {
    try {
      if (state.cameraStream) stopCamera(state.cameraStream);
      const deviceId = $('camSelect').value || null;
      state.cameraStream = await startCamera($('camVideo'), deviceId);
      $('camCaptureBtn').disabled = false;
      refreshCameraList();
    } catch (err) {
      setStatus(`Camera error: ${err.message}`);
    }
  });

  $('camCaptureBtn').addEventListener('click', async () => {
    try {
      const snap = captureVideoFrame($('camVideo'));
      await setSourceFromImageElement(snap);
    } catch (err) {
      setStatus(`Capture failed: ${err.message}`);
    }
  });
}

function wireViewTabs() {
  for (const tab of document.querySelectorAll('.view-tab')) {
    tab.addEventListener('click', () => switchView(tab.dataset.view));
  }
}

function wireTraceControls() {
  // Sliders: also update their inline value labels.
  const labelSpec = [
    ['blurPx', 'blurPxLabel', (v) => `${v} px`],
    ['threshOffset', 'threshOffsetLabel', (v) => `${v > 0 ? '+' : ''}${v}`],
    ['morphClosePx', 'morphClosePxLabel', (v) => `${v} px`],
  ];
  for (const [inputId, labelId, fmt] of labelSpec) {
    const input = $(inputId);
    const label = $(labelId);
    const update = () => { label.textContent = fmt(input.value); };
    update();
    input.addEventListener('input', () => { update(); scheduleTrace(); });
  }
  for (const id of ['minAreaMm2', 'simplifyMm', 'minFeatureMm']) {
    $(id).addEventListener('input', scheduleTrace);
  }
  $('outlineMode').addEventListener('change', scheduleTrace);
  $('downloadSvgBtn').addEventListener('click', downloadSvg);
  $('downloadSbpBtn').addEventListener('click', downloadSbp);
  $('downloadGcodeBtn').addEventListener('click', downloadGcode);
  $('generatePocketBtn').addEventListener('click', runToolpath);
  // Pocket params don't auto-trigger generation any more; clicking
  // Generate is the explicit step. Changes do invalidate the previous
  // result so the preview doesn't show a stale toolpath.
  for (const id of ['toolDiameterMm', 'totalDepthMm', 'depthPerPassMm', 'stepoverPct',
                    'feedRate', 'plungeRate', 'safeZMm']) {
    $(id).addEventListener('input', invalidateToolpath);
  }
}

// --- Boot ---------------------------------------------------------------

async function boot() {
  wireSourceTabs();
  wireFileSource();
  wireCameraSource();
  wireViewTabs();
  wireTraceControls();
  $('runBtn').addEventListener('click', run);
  $('downloadBtn').addEventListener('click', downloadResult);
  $('traceCanvas').addEventListener('click', handleTraceClick);

  try {
    state.configs = await loadFrameConfigs();
  } catch (err) {
    setStatus(`Config load failed: ${err.message}`);
    return;
  }

  setStatus('Ready. OpenCV worker will start in the background.');

  // Pre-warm the worker so OpenCV is ready (or close to it) by the time
  // the user clicks Run. Worker compiles WASM off the main thread, so
  // the page stays responsive throughout.
  ensureWorker().then(
    () => setStatus('Ready. OpenCV worker ready.'),
    (err) => setStatus(`OpenCV worker failed: ${err.message}`)
  );
}

boot();
