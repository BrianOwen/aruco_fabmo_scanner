# aruco_fabmo_scanner

A pure HTML/JS app that takes a photo of a drawing or object placed inside
an ArUco-marked frame and produces a **rectified image with a known
real-world DPI**, suitable for feeding into image-driven CNC apps
(image_carver, lithophane, terrain_carver, v_engraver).

Detection and rectification are ported from Quentin Bolsee's
[aruco-frame](https://gitlab.cba.mit.edu/quentinbolsee/aruco-frame)
(MIT Center for Bits and Atoms, MIT License). See
`vendor/aruco-frame/NOTICE.md`.

## Build a frame

Print one of the three frame sizes from `vendor/aruco-frame/design/`:

- `small.svg` — 150 × 230 mm
- `medium.svg` — 210 × 290 mm (fits A4)
- `large.svg`

Mount it on a flat backer.

## Use

1. Open the app in a browser.
2. Either upload a photo (or click "Load Example") **or** open the Camera
   tab, choose a camera, Start, and Capture.
3. Pick a frame size (or leave on Auto-detect) and click **Detect & Rectify**.
4. The output canvas shows the rectified image with computed DPI.
5. **Download PNG** writes a PNG with the computed DPI embedded as a
   `pHYs` chunk, so downstream apps reading it will see the correct
   real-world scale.

## Stack

- Pure HTML / JS, no build step (v_engraver / pcb_miller pattern).
- [@techstark/opencv-js](https://www.npmjs.com/package/@techstark/opencv-js)
  4.10 via CDN — has the contrib `aruco` module needed for `ArucoDetector`.
- ShopBot Labs theme system from `../ui_testbed/themes/`.

## Project layout

```
aruco_fabmo_scanner/
├── index.html
├── main.js                 entry, DOM wiring, OpenCV bootstrap, PNG-DPI export
├── modules/
│   ├── source.js           file upload / drag-drop / getUserMedia camera
│   └── rectify.js          ArUco detect → homography → cornerSubPix → remap
├── styles.css              app-specific styles
├── theme-bridge.css        theme tokens applied to app elements
└── vendor/aruco-frame/     vendored upstream (configs, designs, example)
```

## FabMo port (planned)

When this becomes a FabMo app, the Camera source will be swapped for the
FabMo workplane camera API. Everything downstream of "input image" stays
the same. The split between `modules/source.js` and `modules/rectify.js`
is intended to make that swap a one-file change.

## Roadmap

- [ ] **Pure-JS `cornerSubPix` port** to restore upstream-parity accuracy.
  `@techstark/opencv-js@4.10` doesn't expose `cv.cornerSubPix`, so the
  worker currently falls back to ArUco-only homography (run info shows
  `Refine: skipped (cornerSubPix unavailable)`). Upstream debug prints
  put refined error at ~0.1 mm vs ~0.5 mm initial — usable, but worth
  closing for tilted-camera shots.
- [ ] Iterative lens distortion solve (port from `utils/solve_lens.py`)
- [ ] Live-preview detection while the camera is running
- [ ] Direct handoff to image_carver / lithophane / terrain_carver
- [ ] FabMo workplane camera adapter
