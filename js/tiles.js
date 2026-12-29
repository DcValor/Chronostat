(function (global) {
  'use strict';

  const ChronoSat = (global.ChronoSat = global.ChronoSat || {});

  const TILE_SIZE = 256;
  const MAX_CACHE = 600;

  const PROVIDERS = {
    'esri-hybrid': {
      name: 'Esri World Imagery + Labels',
      corsSafe: true,
      layers: [
        (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`,
        (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/${z}/${y}/${x}`,
      ],
    },
    'esri-sat': {
      name: 'Esri World Imagery',
      corsSafe: true,
      layers: [
        (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`,
      ],
    },
    'google-hybrid': {
      name: 'Google Satellite Hybrid',
      corsSafe: false, // Auto-switches to esri-hybrid when recording video
      layers: [
        (z, x, y) => `https://mt${(x + y) & 3}.google.com/vt/lyrs=y&x=${x}&y=${y}&z=${z}`,
      ],
    },
    'carto-dark': {
      name: 'Carto Dark Matter',
      corsSafe: true,
      layers: [
        (z, x, y) => `https://${['a', 'b', 'c', 'd'][(x + y) & 3]}.basemaps.cartocdn.com/dark_all/${z}/${x}/${y}.png`,
      ],
    },
  };

  function latLngToWorld(lat, lng, zoom) {
    const clampedLat = Math.max(-85.0511, Math.min(85.0511, lat));
    const sin = Math.sin((clampedLat * Math.PI) / 180);
    const scale = TILE_SIZE * Math.pow(2, zoom);
    const x = ((lng + 180) / 360) * scale;
    const y = (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale;
    return { x, y };
  }

  class TileManager {
    constructor(onTileReady) {
      this.cache = new Map();
      this.onTileReady = onTileReady;
    }

    getProvider(styleId, forExport) {
      const p = PROVIDERS[styleId] || PROVIDERS['esri-hybrid'];
      if (forExport && !p.corsSafe) return PROVIDERS['esri-hybrid'];
      return p;
    }

    getTile(url, corsSafe) {
      const existing = this.cache.get(url);
      if (existing) {
        // Refresh LRU order
        this.cache.delete(url);
        this.cache.set(url, existing);
        return existing;
      }

      if (this.cache.size >= MAX_CACHE) {
        const oldestKey = this.cache.keys().next().value;
        this.cache.delete(oldestKey);
      }

      const img = new Image();
      if (corsSafe) img.crossOrigin = 'anonymous';
      const entry = { img, loaded: false, error: false, promise: null };

      entry.promise = new Promise((resolve) => {
        img.onload = () => {
          entry.loaded = true;
          if (this.onTileReady) this.onTileReady();
          resolve(true);
        };
        img.onerror = () => {
          entry.error = true;
          resolve(false);
        };
      });

      img.src = url;
      this.cache.set(url, entry);
      return entry;
    }

    /**
     * Draw satellite tiles onto ctx for a given camera { lat, lng, zoom } and viewport (w, h).
     */
    drawTiles(ctx, camera, w, h, styleId, forExport) {
      const provider = this.getProvider(styleId, forExport);
      const zInt = Math.max(2, Math.min(18, Math.round(camera.zoom)));
      const scaleFactor = Math.pow(2, camera.zoom - zInt);
      const drawTileSize = TILE_SIZE * scaleFactor;

      const center = latLngToWorld(camera.lat, camera.lng, zInt);
      const halfW = w / (2 * scaleFactor);
      const halfH = h / (2 * scaleFactor);

      const minX = Math.floor((center.x - halfW) / TILE_SIZE);
      const maxX = Math.floor((center.x + halfW) / TILE_SIZE);
      const minY = Math.floor((center.y - halfH) / TILE_SIZE);
      const maxY = Math.floor((center.y + halfH) / TILE_SIZE);
      const maxIndex = Math.pow(2, zInt);

      // Deep ocean/earth base
      ctx.fillStyle = styleId === 'carto-dark' ? '#0d131a' : '#08161a';
      ctx.fillRect(0, 0, w, h);

      for (let li = 0; li < provider.layers.length; li++) {
        const urlFn = provider.layers[li];
        for (let ty = minY; ty <= maxY; ty++) {
          if (ty < 0 || ty >= maxIndex) continue;
          for (let tx = minX; tx <= maxX; tx++) {
            const wrappedX = ((tx % maxIndex) + maxIndex) % maxIndex;
            const url = urlFn(zInt, wrappedX, ty);
            const entry = this.getTile(url, provider.corsSafe);

            const dx = Math.floor((tx * TILE_SIZE - center.x) * scaleFactor + w / 2);
            const dy = Math.floor((ty * TILE_SIZE - center.y) * scaleFactor + h / 2);
            const dw = Math.ceil(drawTileSize) + 1;
            const dh = Math.ceil(drawTileSize) + 1;

            if (entry.loaded && entry.img.naturalWidth > 0) {
              ctx.drawImage(entry.img, dx, dy, dw, dh);
            } else if (li === 0 && zInt > 3) {
              // Parent tile fallback so zooming never flashes empty black squares
              const pZ = zInt - 1;
              const pX = Math.floor(wrappedX / 2);
              const pY = Math.floor(ty / 2);
              const pUrl = urlFn(pZ, pX, pY);
              const pEntry = this.cache.get(pUrl);
              if (pEntry && pEntry.loaded && pEntry.img.naturalWidth > 0) {
                const sx = (wrappedX % 2) * (TILE_SIZE / 2);
                const sy = (ty % 2) * (TILE_SIZE / 2);
                ctx.drawImage(pEntry.img, sx, sy, TILE_SIZE / 2, TILE_SIZE / 2, dx, dy, dw, dh);
              }
            }
          }
        }
      }
    }

    /**
     * Pre-load all satellite tiles touched by the camera path before recording starts.
     */
    async prewarm(cameraSamples, w, h, styleId, onProgress, signal) {
      const provider = this.getProvider(styleId, true);
      const urlSet = new Set();

      for (let i = 0; i < cameraSamples.length; i++) {
        const cam = cameraSamples[i];
        const zInt = Math.max(2, Math.min(18, Math.round(cam.zoom)));
        const scaleFactor = Math.pow(2, cam.zoom - zInt);
        const center = latLngToWorld(cam.lat, cam.lng, zInt);
        const halfW = w / (2 * scaleFactor);
        const halfH = h / (2 * scaleFactor);

        const minX = Math.floor((center.x - halfW) / TILE_SIZE);
        const maxX = Math.floor((center.x + halfW) / TILE_SIZE);
        const minY = Math.floor((center.y - halfH) / TILE_SIZE);
        const maxY = Math.floor((center.y + halfH) / TILE_SIZE);
        const maxIndex = Math.pow(2, zInt);

        for (let li = 0; li < provider.layers.length; li++) {
          const urlFn = provider.layers[li];
          for (let ty = minY; ty <= maxY; ty++) {
            if (ty < 0 || ty >= maxIndex) continue;
            for (let tx = minX; tx <= maxX; tx++) {
              const wrappedX = ((tx % maxIndex) + maxIndex) % maxIndex;
              urlSet.add(urlFn(zInt, wrappedX, ty));
            }
          }
        }
      }

      const urls = Array.from(urlSet).slice(0, 360); // Safety cap for huge continent-spanning routes
      let done = 0;
      const total = urls.length;
      if (total === 0) return;

      const BATCH = 12;
      for (let i = 0; i < total; i += BATCH) {
        if (signal && signal.aborted) return;
        const slice = urls.slice(i, i + BATCH);
        await Promise.all(
          slice.map((u) => {
            const entry = this.getTile(u, provider.corsSafe);
            return entry.loaded || entry.error
              ? Promise.resolve()
              : Promise.race([entry.promise, new Promise((r) => setTimeout(r, 4000))]);
          })
        );
        done = Math.min(total, i + BATCH);
        if (onProgress) onProgress(done, total);
      }
    }
  }

  ChronoSat.Tiles = {
    TILE_SIZE,
    latLngToWorld,
    TileManager,
    PROVIDERS,
  };
})(window);
