# ChronoSat v2 — Satellite Route Timelapse Generator

Turn your Google Maps `Timeline.json` or `Records.json` into a clean, spike-free satellite route timelapse video with exact dates, transport modes, and a live kilometre odometer. **100% client-side and private** — your location file never leaves your browser.

## Key Features
- **Trip-First GPS Cleaning Engine (`js/parser.js`)**: Separates `timelinePath`, `activity`, and `visit` layers to eliminate centroid ping-ponging, removes stationary cell-tower jitter, strips A→B→A boomerang spikes, lifts the pen across recording gaps, and calibrates kilometres to Google's activity distances.
- **Smart Follow Cam & Aspect Ratios (`js/renderer.js`)**: Auto-panning & auto-zooming drone camera (or Fit Entire Route), Fading Comet / Mode-Colored / Neon Glow trails, and `16:9` Landscape, `9:16` Reels/Shorts, or `1:1` Square video exports.
- **Curved Paths & Optional OSRM Road Snapping (`js/router.js`)**: Built-in Catmull-Rom smoothing plus optional real-road snapping for shorter windows (≤ 120 trips).
- **Zero-Blank-Tile Video Export (`js/tiles.js`, `js/recorder.js`)**: Pre-warms CORS-safe satellite tiles along your route before recording starts.

## Project Structure
```text
├── index.html
├── css/
│   └── styles.css
└── js/
    ├── parser.js
    ├── router.js
    ├── tiles.js
    ├── renderer.js
    ├── recorder.js
    └── app.js
```

## Deploy on GitHub Pages
Upload all files preserving the `css/` and `js/` folders to your repository root, then enable **Settings → Pages → Deploy from a branch (`main` / `root`)**.
