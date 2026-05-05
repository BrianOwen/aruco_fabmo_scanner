# Vendored upstream: aruco-frame

This directory contains assets and reference materials from:

- **Project:** Aruco Frame
- **Author:** Quentin Bolsee
- **Source:** https://gitlab.cba.mit.edu/quentinbolsee/aruco-frame
- **Affiliation:** MIT Center for Bits and Atoms
- **License:** MIT (per upstream README)

## What's here

- `config/` — frame configuration JSON (small / medium / large + index)
- `design/` — printable frame design files (SVG, three sizes)
- `example/` — sample input photo and the reference rectified output
- `docs/` — explainer image
- `UPSTREAM_README.md` — verbatim copy of upstream README at time of vendoring

## Detection / rectification port

The detection and rectification pipeline implemented in
`../../modules/rectify.js` is a JavaScript port of the upstream
`aruco-frame.py` — specifically `process_image`, `find_aruco`,
`identify_frame`, `get_aruco_features`, `get_corner_features`,
`get_dots_per_mm`, and `extract_image`. The port currently omits the
iterative radial-lens-distortion solve from `utils/solve_lens.py`; it
relies on ArUco corner detection plus `cornerSubPix` refinement only.
