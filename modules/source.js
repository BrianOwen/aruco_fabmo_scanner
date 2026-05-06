// Image source module: file uploads, drag/drop, and getUserMedia camera.
// Returns HTMLImageElement (loaded) or HTMLCanvasElement (camera snapshot)
// — whatever the rectifier can read with cv.imread().

export async function loadImageFromFile(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function loadImageFromUrl(url) {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.src = url;
  await img.decode();
  return img;
}

export async function listCameras() {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  // Some browsers won't reveal device labels until permission has been granted at least once.
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter(d => d.kind === 'videoinput');
}

export async function startCamera(videoEl, deviceId = null) {
  // Always request a high-res stream — without explicit constraints the
  // browser tends to pick 640×480 and ArUco markers can't decode.
  const video = {
    width: { ideal: 1920 },
    height: { ideal: 1080 },
  };
  if (deviceId) {
    video.deviceId = { exact: deviceId };
  } else {
    video.facingMode = { ideal: 'environment' };
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video });
  videoEl.srcObject = stream;
  await videoEl.play();
  return stream;
}

export function stopCamera(stream) {
  if (!stream) return;
  for (const track of stream.getTracks()) track.stop();
}

export function captureVideoFrame(videoEl) {
  const w = videoEl.videoWidth;
  const h = videoEl.videoHeight;
  if (!w || !h) throw new Error('Video has no frame yet');
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  canvas.getContext('2d').drawImage(videoEl, 0, 0, w, h);
  return canvas;
}
