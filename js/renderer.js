(function (global) {
  'use strict';

  const ChronoSat = (global.ChronoSat = global.ChronoSat || {});

  const MODE_COLORS = {
    MOTORCYCLING: { color: '#10b981', label: 'Motorcycling' },
    DRIVING:      { color: '#38bdf8', label: 'Driving' },
    IN_BUS:       { color: '#60a5fa', label: 'Bus' },
    WALKING:      { color: '#f59e0b', label: 'Walking' },
    CYCLING:      { color: '#34d399', label: 'Cycling' },
    IN_TRAIN:     { color: '#c084fc', label: 'Train' },
    FLYING:       { color: '#f472b6', label: 'Flight' },
    MOVING:       { color: '#10b981', label: 'Route' },
  };

  const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

  function formatDateShort(ms) {
    const d = new Date(ms);
    const day = String(d.getDate()).padStart(2, '0');
    return `${day} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
  }

  function formatClock(ms) {
    const d = new Date(ms);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function roundRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  class MapRenderer {
    constructor(canvas, tileManager) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d', { alpha: false });
      this.tiles = tileManager;
      this.fitCam = { lat: 20, lng: 78, zoom: 4 };
      this.followCam = null;
      this.backdropAngle = 0;
    }

    /**
     * Compute a robust static camera that frames the active route cleanly.
     */
    computeFitCamera(points, w, h) {
      if (!points || !points.length) {
        this.fitCam = { lat: 15, lng: 76, zoom: 4 };
        return this.fitCam;
      }

      let minLat = Infinity, maxLat = -Infinity;
      let minLng = Infinity, maxLng = -Infinity;
      for (let i = 0; i < points.length; i++) {
        const p = points[i];
        if (p.lat < minLat) minLat = p.lat;
        if (p.lat > maxLat) maxLat = p.lat;
        if (p.lng < minLng) minLng = p.lng;
        if (p.lng > maxLng) maxLng = p.lng;
      }

      const centerLat = (minLat + maxLat) / 2;
      const centerLng = (minLng + maxLng) / 2;

      // Leave breathing room for HUD cards
      const padW = w * 0.78;
      const padH = h * 0.68;

      let bestZoom = 14;
      for (let z = 15; z >= 2; z -= 0.25) {
        const nw = ChronoSat.Tiles.latLngToWorld(maxLat, minLng, z);
        const se = ChronoSat.Tiles.latLngToWorld(minLat, maxLng, z);
        const spanX = Math.abs(se.x - nw.x);
        const spanY = Math.abs(se.y - nw.y);
        if (spanX <= padW && spanY <= padH) {
          bestZoom = z;
          break;
        }
      }

      this.fitCam = { lat: centerLat, lng: centerLng, zoom: Math.min(14.5, Math.max(2.5, bestZoom)) };
      return this.fitCam;
    }

    /**
     * Sample the interpolated state at normalized progress u in [0, 1].
     */
    sampleAtProgress(points, u, pacingMode) {
      const n = points.length;
      if (n === 0) return null;
      if (n === 1) return { index: 0, lat: points[0].lat, lng: points[0].lng, point: points[0], cumKm: points[0].cumKm, lifeKm: points[0].lifeKm, t: points[0].t };

      const clamped = Math.max(0, Math.min(1, u));
      const key = pacingMode === 'linear' ? 'uLinear' : 'uSmart';

      // Binary search for segment containing clamped
      let lo = 0;
      let hi = n - 1;
      while (lo < hi - 1) {
        const mid = (lo + hi) >> 1;
        if (points[mid][key] <= clamped) lo = mid;
        else hi = mid;
      }

      const a = points[lo];
      const b = points[hi];
      const span = Math.max(b[key] - a[key], 1e-9);
      const frac = Math.max(0, Math.min(1, (clamped - a[key]) / span));

      // If b starts a disconnected trip (isBreak), snap cleanly instead of interpolating across a gap!
      if (b.isBreak) {
        const chosen = frac < 0.5 ? a : b;
        return {
          index: frac < 0.5 ? lo : hi,
          lat: chosen.lat,
          lng: chosen.lng,
          point: chosen,
          cumKm: chosen.cumKm,
          lifeKm: chosen.lifeKm,
          t: Math.round(a.t + (b.t - a.t) * frac),
        };
      }

      return {
        index: lo,
        lat: a.lat + (b.lat - a.lat) * frac,
        lng: a.lng + (b.lng - a.lng) * frac,
        point: b,
        cumKm: a.cumKm + (b.cumKm - a.cumKm) * frac,
        lifeKm: a.lifeKm + (b.lifeKm - a.lifeKm) * frac,
        t: Math.round(a.t + (b.t - a.t) * frac),
      };
    }

    /**
     * Compute target camera for Smart Follow Cam based on recent window around sample.index.
     */
    computeFollowTarget(points, sample, w, h) {
      // Look at a neighborhood window around current index to estimate local travel scale
      const spanCount = Math.max(12, Math.min(80, Math.floor(points.length * 0.025)));
      const iStart = Math.max(0, sample.index - spanCount);
      const iEnd = Math.min(points.length - 1, sample.index + Math.floor(spanCount * 0.5));

      let minLat = sample.lat, maxLat = sample.lat;
      let minLng = sample.lng, maxLng = sample.lng;
      for (let i = iStart; i <= iEnd; i++) {
        const p = points[i];
        if (p.lat < minLat) minLat = p.lat;
        if (p.lat > maxLat) maxLat = p.lat;
        if (p.lng < minLng) minLng = p.lng;
        if (p.lng > maxLng) maxLng = p.lng;
      }

      const diagKm = ChronoSat.Parser.haversineKm(minLat, minLng, maxLat, maxLng);
      let targetZoom = 13.4;
      if (diagKm > 140) targetZoom = 8.8;
      else if (diagKm > 70) targetZoom = 9.8;
      else if (diagKm > 35) targetZoom = 10.8;
      else if (diagKm > 16) targetZoom = 11.7;
      else if (diagKm > 7) targetZoom = 12.5;

      // Gently bias center slightly toward current position + local box center
      const boxLat = (minLat + maxLat) / 2;
      const boxLng = (minLng + maxLng) / 2;
      const targetLat = sample.lat * 0.72 + boxLat * 0.28;
      const targetLng = sample.lng * 0.72 + boxLng * 0.28;

      // Portrait (9:16) needs ~0.4 less zoom horizontally
      const aspectAdjust = w < h ? -0.45 : 0;

      return {
        lat: targetLat,
        lng: targetLng,
        zoom: Math.max(this.fitCam.zoom, Math.min(14.2, targetZoom + aspectAdjust)),
      };
    }

    /**
     * Build camera sequence for tile pre-warming before recording.
     */
    buildCameraSamples(windowData, settings, sampleCount = 45) {
      const w = this.canvas.width;
      const h = this.canvas.height;
      const pts = windowData.points;
      const fit = this.computeFitCamera(pts, w, h);
      if (settings.cameraMode === 'fit' || !pts.length) {
        return [fit];
      }

      const samples = [];
      let cam = null;
      for (let i = 0; i <= sampleCount; i++) {
        const u = i / sampleCount;
        const s = this.sampleAtProgress(pts, u, settings.pacingMode);
        const target = this.computeFollowTarget(pts, s, w, h);
        if (!cam) cam = { ...target };
        else {
          cam = {
            lat: cam.lat + (target.lat - cam.lat) * 0.25,
            lng: cam.lng + (target.lng - cam.lng) * 0.25,
            zoom: cam.zoom + (target.zoom - cam.zoom) * 0.18,
          };
        }
        samples.push({ ...cam });
      }
      return samples;
    }

    /**
     * Render gentle panning globe backdrop when no file is loaded.
     */
    renderIdleBackdrop(mapStyle) {
      const w = this.canvas.width;
      const h = this.canvas.height;
      this.backdropAngle += 0.015;
      const cam = {
        lat: 18 + Math.sin(this.backdropAngle * 0.4) * 14,
        lng: ((this.backdropAngle * 14) % 360) - 180,
        zoom: 3.4,
      };
      this.tiles.drawTiles(this.ctx, cam, w, h, mapStyle || 'esri-sat', false);
    }

    /**
     * Render a single frame of the timelapse.
     */
    renderFrame(windowData, progress, settings, options = {}) {
      const ctx = this.ctx;
      const w = this.canvas.width;
      const h = this.canvas.height;
      const pts = windowData.points;
      if (!pts || !pts.length) {
        this.renderIdleBackdrop(settings.mapStyle);
        return null;
      }

      const sample = this.sampleAtProgress(pts, progress, settings.pacingMode);

      // Camera calculation
      let camera;
      if (settings.cameraMode === 'follow') {
        const target = this.computeFollowTarget(pts, sample, w, h);
        if (!this.followCam || options.snapCamera) {
          this.followCam = { ...target };
        } else {
          // Smooth drone-like glide
          this.followCam.lat += (target.lat - this.followCam.lat) * 0.12;
          this.followCam.lng += (target.lng - this.followCam.lng) * 0.12;
          this.followCam.zoom += (target.zoom - this.followCam.zoom) * 0.07;
        }
        camera = this.followCam;
      } else {
        camera = this.fitCam;
      }

      // 1. Satellite Map Layer
      this.tiles.drawTiles(ctx, camera, w, h, settings.mapStyle, !!options.forExport);

      // Subtle cinema vignette so glowing trails & HUD pop crisply
      const vig = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.35, w / 2, h / 2, Math.max(w, h) * 0.72);
      vig.addColorStop(0, 'rgba(0,0,0,0)');
      vig.addColorStop(1, 'rgba(3,10,8,0.42)');
      ctx.fillStyle = vig;
      ctx.fillRect(0, 0, w, h);

      // Projection helper
      const centerWorld = ChronoSat.Tiles.latLngToWorld(camera.lat, camera.lng, camera.zoom);
      const project = (lat, lng) => {
        const wp = ChronoSat.Tiles.latLngToWorld(lat, lng, camera.zoom);
        return { x: wp.x - centerWorld.x + w / 2, y: wp.y - centerWorld.y + h / 2 };
      };

      // 2. Draw Route Trails (Strictly lifting pen on `isBreak` — zero teleport laser lines!)
      this.drawTrails(ctx, pts, sample, project, settings, w, h);

      // 3. Draw Pulsing GPS Head Marker
      const head = project(sample.lat, sample.lng);
      const modeMeta = MODE_COLORS[sample.point.mode] || MODE_COLORS.MOVING;
      const headColor = settings.trailStyle === 'mode' ? modeMeta.color : '#34d399';
      const pulse = 0.5 + 0.5 * Math.sin(progress * Math.PI * 36);
      const baseR = Math.max(5, Math.min(w, h) * 0.009);

      // Outer pulse ring
      ctx.beginPath();
      ctx.arc(head.x, head.y, baseR * (2.2 + pulse * 1.4), 0, Math.PI * 2);
      ctx.fillStyle = headColor + '33';
      ctx.fill();

      // Glowing halo
      ctx.beginPath();
      ctx.arc(head.x, head.y, baseR * 1.55, 0, Math.PI * 2);
      ctx.fillStyle = headColor + '88';
      ctx.fill();

      // Crisp white core
      ctx.beginPath();
      ctx.arc(head.x, head.y, baseR * 0.85, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.lineWidth = Math.max(2, baseR * 0.35);
      ctx.strokeStyle = headColor;
      ctx.stroke();

      // 4. Draw Baked-In Cinema HUD
      this.drawHUD(ctx, windowData, sample, progress, settings, w, h);

      return sample;
    }

    drawTrails(ctx, pts, sample, project, settings, w, h) {
      const endIdx = sample.index;
      const scale = Math.max(1, Math.min(w, h) / 720);
      const style = settings.trailStyle;

      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      if (style === 'comet') {
        // Layer A: Soft translucent history trace for everything already traveled
        ctx.beginPath();
        let penDown = false;
        // Stride lightly on huge datasets for locked 60fps performance
        const stride = endIdx > 9000 ? 2 : 1;
        for (let i = 0; i <= endIdx; i += stride) {
          const p = pts[i];
          const xy = project(p.lat, p.lng);
          if (i === 0 || p.isBreak || !penDown) {
            ctx.moveTo(xy.x, xy.y);
            penDown = true;
          } else {
            ctx.lineTo(xy.x, xy.y);
          }
        }
        ctx.strokeStyle = 'rgba(16, 185, 129, 0.24)';
        ctx.lineWidth = 2.4 * scale;
        ctx.stroke();

        // Layer B: Glowing Fading Comet Tail (recent ~4% of points, capped 18..220 pts)
        const tailLen = Math.max(18, Math.min(220, Math.floor(pts.length * 0.045)));
        const tailStart = Math.max(0, endIdx - tailLen);
        const totalSegs = Math.max(1, endIdx - tailStart);

        for (let i = tailStart + 1; i <= endIdx; i++) {
          const a = pts[i - 1];
          const b = pts[i];
          if (b.isBreak) continue;

          const t = (i - tailStart) / totalSegs; // 0 (oldest) -> 1 (head)
          const pA = project(a.lat, a.lng);
          const pB = project(b.lat, b.lng);

          // Soft outer glow
          ctx.beginPath();
          ctx.moveTo(pA.x, pA.y);
          ctx.lineTo(pB.x, pB.y);
          ctx.strokeStyle = `rgba(52, 211, 153, ${(0.08 + t * 0.32).toFixed(3)})`;
          ctx.lineWidth = (4 + t * 6) * scale;
          ctx.stroke();

          // Bright core
          ctx.beginPath();
          ctx.moveTo(pA.x, pA.y);
          ctx.lineTo(pB.x, pB.y);
          ctx.strokeStyle = `rgba(167, 243, 208, ${(0.25 + t * 0.75).toFixed(3)})`;
          ctx.lineWidth = (1.6 + t * 2.4) * scale;
          ctx.stroke();
        }

        // Final tip connecting last discrete point to exact interpolated head
        if (endIdx >= 0 && !sample.point.isBreak) {
          const last = project(pts[endIdx].lat, pts[endIdx].lng);
          const head = project(sample.lat, sample.lng);
          ctx.beginPath();
          ctx.moveTo(last.x, last.y);
          ctx.lineTo(head.x, head.y);
          ctx.strokeStyle = '#d1fae5';
          ctx.lineWidth = 4 * scale;
          ctx.stroke();
        }
      } else if (style === 'mode') {
        // Group consecutive segments by transport mode for fast canvas batching
        let curMode = null;
        ctx.lineWidth = 3.0 * scale;

        for (let i = 0; i <= endIdx; i++) {
          const p = pts[i];
          const xy = project(p.lat, p.lng);
          if (i === 0 || p.isBreak) {
            if (curMode !== null) ctx.stroke();
            curMode = p.mode;
            const col = (MODE_COLORS[curMode] || MODE_COLORS.MOVING).color;
            ctx.strokeStyle = col + 'cc';
            ctx.beginPath();
            ctx.moveTo(xy.x, xy.y);
          } else if (p.mode !== curMode) {
            ctx.lineTo(xy.x, xy.y);
            ctx.stroke();
            curMode = p.mode;
            const col = (MODE_COLORS[curMode] || MODE_COLORS.MOVING).color;
            ctx.strokeStyle = col + 'cc';
            ctx.beginPath();
            ctx.moveTo(xy.x, xy.y);
          } else {
            ctx.lineTo(xy.x, xy.y);
          }
        }
        if (curMode !== null) ctx.stroke();
      } else {
        // Persistent Neon Glow
        const buildPath = () => {
          ctx.beginPath();
          for (let i = 0; i <= endIdx; i++) {
            const p = pts[i];
            const xy = project(p.lat, p.lng);
            if (i === 0 || p.isBreak) ctx.moveTo(xy.x, xy.y);
            else ctx.lineTo(xy.x, xy.y);
          }
          if (!sample.point.isBreak) {
            const head = project(sample.lat, sample.lng);
            ctx.lineTo(head.x, head.y);
          }
        };

        buildPath();
        ctx.strokeStyle = 'rgba(16, 185, 129, 0.22)';
        ctx.lineWidth = 7 * scale;
        ctx.stroke();

        buildPath();
        ctx.strokeStyle = 'rgba(110, 231, 183, 0.78)';
        ctx.lineWidth = 2.4 * scale;
        ctx.stroke();
      }
    }

    drawHUD(ctx, windowData, sample, progress, settings, w, h) {
      const isPortrait = h > w;
      const u = Math.min(w, h) / 720; // Responsive scale unit
      const pad = Math.round(24 * u);
      const cardH = Math.round((isPortrait ? 92 : 84) * u);

      // Top-Left Card: Exact Date, Clock, Transport Mode
      const leftW = Math.round((isPortrait ? w * 0.48 : 265 * u));
      roundRect(ctx, pad, pad, leftW, cardH, 14 * u);
      ctx.fillStyle = 'rgba(9, 20, 16, 0.74)';
      ctx.fill();
      ctx.lineWidth = Math.max(1, 1.2 * u);
      ctx.strokeStyle = 'rgba(167, 243, 208, 0.28)';
      ctx.stroke();

      const dateStr = formatDateShort(sample.t);
      const clockStr = formatClock(sample.t);
      const modeMeta = MODE_COLORS[sample.point.mode] || MODE_COLORS.MOVING;

      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      ctx.fillStyle = '#a7f3d0';
      ctx.font = `700 ${Math.round(11 * u)}px system-ui, -apple-system, sans-serif`;
      ctx.fillText('TIMELINE DATE', pad + 16 * u, pad + 12 * u);

      ctx.fillStyle = '#ffffff';
      ctx.font = `800 ${Math.round(23 * u)}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      ctx.fillText(dateStr, pad + 16 * u, pad + 29 * u);

      // Clock + Mode Dot
      ctx.fillStyle = modeMeta.color;
      ctx.beginPath();
      ctx.arc(pad + 20 * u, pad + 66 * u, 4 * u, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = 'rgba(237, 247, 243, 0.85)';
      ctx.font = `600 ${Math.round(12.5 * u)}px system-ui, -apple-system, sans-serif`;
      ctx.fillText(`${clockStr}  •  ${modeMeta.label}`, pad + 30 * u, pad + 59 * u);

      // Top-Right Card: Live Increasing Kilometre Odometer
      const rightW = Math.round((isPortrait ? w * 0.42 : 245 * u));
      const rightX = w - pad - rightW;
      roundRect(ctx, rightX, pad, rightW, cardH, 14 * u);
      ctx.fillStyle = 'rgba(9, 20, 16, 0.74)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(167, 243, 208, 0.28)';
      ctx.stroke();

      const kmVal = settings.odometerReset ? sample.cumKm : sample.lifeKm;
      const kmFormatted = kmVal.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

      ctx.textAlign = 'right';
      ctx.fillStyle = '#a7f3d0';
      ctx.font = `700 ${Math.round(11 * u)}px system-ui, -apple-system, sans-serif`;
      ctx.fillText('DISTANCE TRAVELED', w - pad - 16 * u, pad + 12 * u);

      ctx.fillStyle = '#34d399';
      ctx.font = `800 ${Math.round(25 * u)}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      ctx.fillText(`${kmFormatted} km`, w - pad - 16 * u, pad + 28 * u);

      ctx.fillStyle = 'rgba(237, 247, 243, 0.78)';
      ctx.font = `600 ${Math.round(12 * u)}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      ctx.fillText(`Trip ${sample.point.tripIndex} / ${sample.point.totalTrips}`, w - pad - 16 * u, pad + 60 * u);

      // Bottom Progress Bar Card
      const barH = Math.round(52 * u);
      const barY = h - pad - barH;
      const barW = w - pad * 2;
      roundRect(ctx, pad, barY, barW, barH, 12 * u);
      ctx.fillStyle = 'rgba(9, 20, 16, 0.72)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
      ctx.stroke();

      const trackX = pad + 16 * u;
      const trackY = barY + 15 * u;
      const trackW = barW - 32 * u;
      const trackH = Math.max(5, 6 * u);

      roundRect(ctx, trackX, trackY, trackW, trackH, trackH / 2);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.18)';
      ctx.fill();

      const fillW = Math.max(trackH, trackW * Math.max(0, Math.min(1, progress)));
      roundRect(ctx, trackX, trackY, fillW, trackH, trackH / 2);
      ctx.fillStyle = '#10b981';
      ctx.fill();

      ctx.textAlign = 'left';
      ctx.fillStyle = 'rgba(237, 247, 243, 0.8)';
      ctx.font = `600 ${Math.round(11 * u)}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      ctx.fillText(formatDateShort(windowData.minTime), trackX, barY + 29 * u);

      ctx.textAlign = 'right';
      ctx.fillText(formatDateShort(windowData.maxTime), trackX + trackW, barY + 29 * u);

      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(237, 247, 243, 0.55)';
      ctx.font = `500 ${Math.round(10.5 * u)}px system-ui, -apple-system, sans-serif`;
      ctx.fillText('ChronoSat • Esri World Imagery', w / 2, barY + 30 * u);
    }
  }

  ChronoSat.Renderer = {
    MapRenderer,
    MODE_COLORS,
    formatDateShort,
    formatClock,
  };
})(window);
