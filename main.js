// ArUco Frame Scanner — entry point.
// Pure HTML/JS app following v_engraver / pcb_miller pattern.
// Detection + rectification logic ported from Quentin Bolsee's aruco-frame
// (MIT CBA, MIT License). See vendor/aruco-frame/UPSTREAM_README.md.

import {
  loadImageFromFile, loadImageFromUrl,
  listCameras, startCamera, stopCamera, captureVideoFrame,
} from './modules/source.js';
import { loadFrameConfigs, rectify } from './modules/rectify.js';

const EXAMPLE_URL = './vendor/aruco-frame/example/raspi.jpg';

const state = {
  cv: null,
  configs: null,
  srcMat: null,             // current input as cv.Mat
  srcDisplay: null,         // HTMLImageElement or HTMLCanvasElement for re-drawing
  result: null,             // { mat, dpi, frameName, detection }
  cameraStream: null,
};

const $ = (id) => document.getElementById(id);
const setStatus = (msg) => { $('statusText').textContent = msg; };
const showLoading = (msg) => {
  $('loadingText').textContent = msg ?? 'Working…';
  $('loadingOverlay').classList.remove('hidden');
};
const hideLoading = () => $('loadingOverlay').classList.add('hidden');

// --- OpenCV.js bootstrap -------------------------------------------------
// Loaded lazily on first use. Eager loading at boot can stall the main thread
// for many seconds during WASM compilation on lower-spec devices.

const OPENCV_URL = 'https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.10.0-release.1/dist/opencv.js';
let openCvPromise = null;

function ensureOpenCV() {
  if (openCvPromise) return openCvPromise;
  setStatus('Loading OpenCV.js (~10 MB)…');
  openCvPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = OPENCV_URL;
    script.async = true;
    script.onerror = () => reject(new Error('Failed to download OpenCV.js'));
    script.onload = () => {
      // Module is loaded but the WASM runtime may still be initializing.
      const start = performance.now();
      const check = () => {
        if (typeof cv !== 'undefined' && cv.Mat) {
          state.cv = cv;
          resolve(cv);
          return;
        }
        if (typeof cv !== 'undefined' && typeof cv.then === 'function') {
          // Some builds expose a Promise on the global.
          cv.then((real) => { state.cv = real; resolve(real); }, reject);
          return;
        }
        if (performance.now() - start > 60000) {
          reject(new Error('OpenCV.js loaded but never initialized'));
          return;
        }
        setTimeout(check, 50);
      };
      // Hook the standard Emscripten init callback if available, plus poll.
      if (typeof cv !== 'undefined' && 'onRuntimeInitialized' in cv) {
        const prior = cv.onRuntimeInitialized;
        cv.onRuntimeInitialized = () => { try { prior?.(); } catch {} check(); };
      }
      check();
    };
    document.head.appendChild(script);
  });
  return openCvPromise;
}

// --- Source pipeline -----------------------------------------------------

function disposeSrcMat() {
  if (state.srcMat) { state.srcMat.delete(); state.srcMat = null; }
}
function disposeResult() {
  if (state.result?.mat) state.result.mat.delete();
  state.result = null;
  $('downloadBtn').disabled = true;
}

async function setSourceFromImageElement(el) {
  disposeSrcMat();
  disposeResult();
  state.srcDisplay = el;
  // Show the input immediately even if OpenCV hasn't loaded yet.
  drawToCanvas($('inputCanvas'), el);
  switchView('input');
  await ensureOpenCV();
  state.srcMat = state.cv.imread(el);
  $('runBtn').disabled = false;
  setStatus(`Loaded ${state.srcMat.cols} × ${state.srcMat.rows}`);
}

function drawToCanvas(canvas, source) {
  // Source can be HTMLImageElement, HTMLCanvasElement, or { width,height,data } (cv.imshow path)
  const w = source.width || source.cols;
  const h = source.height || source.rows;
  canvas.width = w;
  canvas.height = h;
  if (source instanceof HTMLImageElement || source instanceof HTMLCanvasElement) {
    canvas.getContext('2d').drawImage(source, 0, 0);
  }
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

  // Aruco quad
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

  // Refined corners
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
  if (!state.result?.mat) return;
  state.cv.imshow('outputCanvas', state.result.mat);
}

// --- Run -----------------------------------------------------------------

async function run() {
  if (!state.srcDisplay) return;
  showLoading('Detecting & rectifying…');
  await new Promise(r => setTimeout(r, 0)); // let DOM update

  try {
    await ensureOpenCV();
    if (!state.srcMat) state.srcMat = state.cv.imread(state.srcDisplay);
    if (!state.configs) state.configs = await loadFrameConfigs();
    disposeResult();
    const requestedFrame = $('frameSelect').value;
    const refine = $('refineCorners').checked;
    const manualDpiVal = $('manualDpi').value;
    const manualDpi = manualDpiVal ? parseInt(manualDpiVal, 10) : null;

    const result = rectify(state.cv, state.srcMat, state.configs, {
      requestedFrame, refine, manualDpi,
    });
    state.result = result;

    drawDetectionOverlay();
    drawRectified();
    switchView('output');

    const cfg = state.configs[result.frameName];
    const inner = cfg.margins.inner_content;
    const wMm = cfg.width - 2 * inner;
    const hMm = cfg.height - 2 * inner;
    $('runInfo').classList.remove('hidden');
    $('runInfo').textContent =
      `Frame: ${result.frameName}\n` +
      `DPI:   ${result.dpi}\n` +
      `Out:   ${result.mat.cols} × ${result.mat.rows} px\n` +
      `Size:  ${wMm.toFixed(1)} × ${hMm.toFixed(1)} mm`;
    $('downloadBtn').disabled = false;
    setStatus(`Rectified at ${result.dpi} DPI`);
  } catch (err) {
    console.error(err);
    $('runInfo').classList.remove('hidden');
    $('runInfo').textContent = `Error: ${err.message}`;
    setStatus(`Error: ${err.message}`);
  } finally {
    hideLoading();
  }
}

// --- PNG export with embedded DPI ---------------------------------------

function crc32(bytes) {
  // Standard CRC-32 (PNG polynomial 0xEDB88320), small inline impl.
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
  // Insert a pHYs chunk before the first IDAT.
  const ppm = Math.round(dpi / 0.0254);
  const typeAndData = new Uint8Array(4 + 9);
  typeAndData.set([0x70, 0x48, 0x59, 0x73]); // "pHYs"
  typeAndData.set(u32be(ppm), 4);
  typeAndData.set(u32be(ppm), 8);
  typeAndData[12] = 1; // unit = meter
  const crc = crc32(typeAndData);

  const chunk = new Uint8Array(4 + typeAndData.length + 4);
  chunk.set(u32be(9), 0);                 // length of data only (= 9)
  chunk.set(typeAndData, 4);              // type + data
  chunk.set(u32be(crc), 4 + typeAndData.length);

  // Find first IDAT (4-byte length, then "IDAT").
  let idatStart = -1;
  for (let i = 8; i < pngBytes.length - 8; i++) {
    if (pngBytes[i + 4] === 0x49 && pngBytes[i + 5] === 0x44
     && pngBytes[i + 6] === 0x41 && pngBytes[i + 7] === 0x54) {
      idatStart = i;
      break;
    }
    // Skip past this chunk: length(4) + type(4) + data(len) + crc(4)
    const len = (pngBytes[i] << 24) | (pngBytes[i + 1] << 16) | (pngBytes[i + 2] << 8) | pngBytes[i + 3];
    i += 7 + len + 4; // -1 because the for-loop will ++; net +len+12
  }
  if (idatStart < 0) return pngBytes; // no IDAT? give up gracefully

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
      // Now that permission is granted, labels are available.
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

// --- Boot ---------------------------------------------------------------

async function boot() {
  wireSourceTabs();
  wireFileSource();
  wireCameraSource();
  wireViewTabs();
  $('runBtn').addEventListener('click', run);
  $('downloadBtn').addEventListener('click', downloadResult);

  // Frame configs are tiny JSON, fine to load eagerly.
  try {
    state.configs = await loadFrameConfigs();
    const names = Object.keys(state.configs).join(', ');
    setStatus(`Ready. Frames: ${names}. (OpenCV.js loads on first action.)`);
  } catch (err) {
    setStatus(`Config load failed: ${err.message}`);
  }
}

boot();
