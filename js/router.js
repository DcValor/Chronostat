(function (global) {
  'use strict';

  const ChronoSat = (global.ChronoSat = global.ChronoSat || {});

  /**
   * Centripetal Catmull-Rom spline interpolation along a single trip's breadcrumbs.
   * Smooths jagged polygonal turns without overshooting or creating artificial loops.
   */
  function smoothTripPoints(pts) {
    if (!pts || pts.length < 3) return pts || [];

    const out = [];
    const n = pts.length;
    const haversineKm = ChronoSat.Parser.haversineKm;

    for (let i = 0; i < n - 1; i++) {
      const p0 = pts[Math.max(0, i - 1)];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[Math.min(n - 1, i + 2)];

      const segKm = haversineKm(p1.lat, p1.lng, p2.lat, p2.lng);
      out.push(p1);

      // Don't curve huge gap segments or micro-segments
      if (segKm < 0.08 || segKm > 25) continue;

      const steps = segKm > 2 ? 4 : segKm > 0.5 ? 3 : 2;
      for (let s = 1; s < steps; s++) {
        const u = s / steps;
        const u2 = u * u;
        const u3 = u2 * u;

        // Clean Hermite / Catmull-Rom blend with low tension (0.35)
        const m1Lat = 0.35 * (p2.lat - p0.lat);
        const m2Lat = 0.35 * (p3.lat - p1.lat);
        const m1Lng = 0.35 * (p2.lng - p0.lng);
        const m2Lng = 0.35 * (p3.lng - p1.lng);

        const h00 = 2 * u3 - 3 * u2 + 1;
        const h10 = u3 - 2 * u2 + u;
        const h01 = -2 * u3 + 3 * u2;
        const h11 = u3 - u2;

        const interpLat = h00 * p1.lat + h10 * m1Lat + h01 * p2.lat + h11 * m2Lat;
        const interpLng = h00 * p1.lng + h10 * m1Lng + h01 * p2.lng + h11 * m2Lng;
        const interpT = Math.round(p1.t + (p2.t - p1.t) * u);

        // Safety clamp: keep curve inside bounding box of [p1, p2] + 15% margin
        const minLat = Math.min(p1.lat, p2.lat) - Math.abs(p2.lat - p1.lat) * 0.25;
        const maxLat = Math.max(p1.lat, p2.lat) + Math.abs(p2.lat - p1.lat) * 0.25;
        const minLng = Math.min(p1.lng, p2.lng) - Math.abs(p2.lng - p1.lng) * 0.25;
        const maxLng = Math.max(p1.lng, p2.lng) + Math.abs(p2.lng - p1.lng) * 0.25;

        out.push({
          lat: Math.min(maxLat, Math.max(minLat, interpLat)),
          lng: Math.min(maxLng, Math.max(minLng, interpLng)),
          t: interpT,
        });
      }
    }

    out.push(pts[n - 1]);
    return out;
  }

  /**
   * Optional OSRM public router road-snapping for selected active window trips.
   * Throttled politely with cancellation support & graceful fallback.
   */
  async function snapTripsToRoads(trips, onProgress, signal) {
    const MAX_TRIPS = 120;
    const toSnap = trips.slice(0, MAX_TRIPS);
    let snappedCount = 0;

    for (let i = 0; i < toSnap.length; i++) {
      if (signal && signal.aborted) break;
      const tr = toSnap[i];

      if (tr.snapped || tr.mode === 'FLYING' || tr.points.length < 2) {
        if (onProgress) onProgress(i + 1, toSnap.length, snappedCount);
        continue;
      }

      // Downsample waypoints to <= 20 points for OSRM URL limits
      const sampled = downsamplePoints(tr.points, 20);
      const coordStr = sampled.map((p) => `${p.lng.toFixed(5)},${p.lat.toFixed(5)}`).join(';');
      const profile = tr.mode === 'WALKING' ? 'foot' : 'driving';
      const url = `https://router.project-osrm.org/route/v1/${profile}/${coordStr}?overview=simplified&geometries=geojson`;

      try {
        const resp = await fetch(url, { signal });
        if (resp.ok) {
          const data = await resp.json();
          if (data.code === 'Ok' && data.routes && data.routes[0] && data.routes[0].geometry) {
            const coords = data.routes[0].geometry.coordinates;
            if (coords.length >= 2) {
              const tStart = tr.points[0].t;
              const tEnd = tr.points[tr.points.length - 1].t;
              // Distribute timestamps proportionally by cumulative road distance
              const roadPts = [];
              let totalD = 0;
              const cum = [0];
              for (let k = 1; k < coords.length; k++) {
                totalD += ChronoSat.Parser.haversineKm(
                  coords[k - 1][1],
                  coords[k - 1][0],
                  coords[k][1],
                  coords[k][0]
                );
                cum.push(totalD);
              }
              const denom = Math.max(totalD, 0.0001);
              for (let k = 0; k < coords.length; k++) {
                roadPts.push({
                  lat: coords[k][1],
                  lng: coords[k][0],
                  t: Math.round(tStart + (cum[k] / denom) * (tEnd - tStart)),
                });
              }
              tr.points = roadPts;
              tr.snapped = true;
              snappedCount++;
            }
          }
        }
      } catch (err) {
        if (err && err.name === 'AbortError') break;
        // Silently fall back to smooth Catmull-Rom points on network/rate-limit error
      }

      if (onProgress) onProgress(i + 1, toSnap.length, snappedCount);
      // Polite 180ms pause between OSRM requests
      await new Promise((r) => setTimeout(r, 180));
    }

    return snappedCount;
  }

  function downsamplePoints(pts, maxN) {
    if (pts.length <= maxN) return pts;
    const out = [pts[0]];
    const step = (pts.length - 1) / (maxN - 1);
    for (let i = 1; i < maxN - 1; i++) {
      out.push(pts[Math.round(i * step)]);
    }
    out.push(pts[pts.length - 1]);
    return out;
  }

  ChronoSat.Router = {
    smoothTripPoints,
    snapTripsToRoads,
  };
})(window);
