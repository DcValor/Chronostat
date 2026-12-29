(function (global) {
  'use strict';

  const ChronoSat = (global.ChronoSat = global.ChronoSat || {});

  const els = {};
  const state = {
    rawLayers: null,
    dataset: null,
    windowData: null,
    fileName: '',
    activePreset: 'full',
    startDate: '',
    endDate: '',
    playing: false,
    progress: 0,
    lastFrameTs: 0,
    rafId: null,
    exportAbort: null,
    snapAbort: null,
    settings: {
      cleanupMode: 'trip-clean',
      odometerReset: true,
      cameraMode: 'follow',
      trailStyle: 'comet',
      pacingMode: 'smart',
      mapStyle: 'esri-hybrid',
      smoothCurves: true,
      aspect: '16:9',
      durationSec: 30,
      quality: '720',
    },
  };

  let tileManager = null;
  let renderer = null;

  function $(id) {
    return document.getElementById(id);
  }

  function toISODate(ms) {
    const d = new Date(ms);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function startOfDayMs(isoDate) {
    const [y, m, d] = isoDate.split('-').map(Number);
    return new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
  }

  function endOfDayMs(isoDate) {
    const [y, m, d] = isoDate.split('-').map(Number);
    return new Date(y, m - 1, d, 23, 59, 59, 999).getTime();
  }

  function initTheme() {
    const saved = localStorage.getItem('chronosat_theme');
    if (saved === 'dark' || saved === 'light') {
      document.documentElement.setAttribute('data-theme', saved);
    }
    els.themeToggleBtn.addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme') || 'light';
      const next = cur === 'light' ? 'dark' : 'light';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem('chronosat_theme', next);
      drawHistogram();
    });
  }

  function applyCanvasResolution() {
    const res = state.settings.quality === '1080' ? 1080 : 720;
    const aspect = state.settings.aspect;
    let w = 1280, h = 720;

    els.canvasShell.classList.remove('ratio-16-9', 'ratio-9-16', 'ratio-1-1');
    if (aspect === '9:16') {
      w = res;
      h = Math.round((res * 16) / 9);
      els.canvasShell.classList.add('ratio-9-16');
    } else if (aspect === '1:1') {
      w = res;
      h = res;
      els.canvasShell.classList.add('ratio-1-1');
    } else {
      w = Math.round((res * 16) / 9);
      h = res;
      els.canvasShell.classList.add('ratio-16-9');
    }

    els.mapCanvas.width = w;
    els.mapCanvas.height = h;

    if (state.windowData && state.windowData.points.length) {
      renderer.computeFitCamera(state.windowData.points, w, h);
      renderer.followCam = null;
      renderCurrentFrame(true);
    }
  }

  function setControlsEnabled(enabled) {
    const targets = [
      els.headerExportBtn,
      els.exportBtn,
      els.playPauseBtn,
      els.restartBtn,
      els.scrubber,
      els.cleanupModeSelect,
      els.startDateInput,
      els.endDateInput,
      els.odometerResetToggle,
      els.cameraModeSelect,
      els.trailStyleSelect,
      els.pacingModeSelect,
      els.mapStyleSelect,
      els.smoothCurveToggle,
      els.aspectSelect,
      els.durationSelect,
      els.qualitySelect,
      els.snapRoadsBtn,
    ];
    targets.forEach((el) => {
      if (el) el.disabled = !enabled;
    });
    els.presetGroup.querySelectorAll('button').forEach((b) => {
      b.disabled = !enabled;
    });
  }

  function updateDurationLabels() {
    const sec = state.settings.durationSec;
    els.headerExportLabel.textContent = `Export ${sec}s`;
    els.exportBtnLabel.textContent = `Export ${sec}s Timelapse Video`;
    els.totalTimeLabel.textContent = `00:${String(sec).padStart(2, '0')}`;
  }

  async function handleFile(file) {
    if (!file) return;
    stopPlayback();

    els.fileNameLabel.textContent = `Scanning ${file.name}...`;
    els.fileMetaLabel.textContent = `${(file.size / (1024 * 1024)).toFixed(2)} MB — parsing locally...`;

    try {
      const text = await file.text();
      const json = JSON.parse(text);
      const layers = ChronoSat.Parser.extractRawLayers(json);

      if (!layers.rawPaths.length && !layers.activities.length && !layers.visits.length) {
        throw new Error('No Google Timeline coordinates found in this JSON file.');
      }

      state.rawLayers = layers;
      state.fileName = file.name;
      rebuildDatasetAndWindow(true);
    } catch (err) {
      els.fileNameLabel.textContent = 'Upload failed — try again';
      els.fileMetaLabel.textContent = err.message || 'Invalid JSON file.';
      alert(`Could not read file: ${err.message}`);
    }
  }

  function rebuildDatasetAndWindow(resetPreset) {
    if (!state.rawLayers) return;
    stopPlayback();

    const ds = ChronoSat.Parser.buildDataset(state.rawLayers, state.settings.cleanupMode);
    if (!ds.points.length) {
      alert('No valid movement routes found after filtering. Try switching GPS Glitch Filter to "Raw Breadcrumbs".');
      return;
    }

    state.dataset = ds;
    els.emptyOverlay.classList.add('hidden');
    els.clearDataBtn.classList.remove('hidden');
    els.cleanupBox.classList.remove('hidden');
    setControlsEnabled(true);

    const minISO = toISODate(ds.minTime);
    const maxISO = toISODate(ds.maxTime);
    els.startDateInput.min = minISO;
    els.startDateInput.max = maxISO;
    els.endDateInput.min = minISO;
    els.endDateInput.max = maxISO;

    els.fileNameLabel.textContent = state.fileName;
    els.fileMetaLabel.textContent = `${ds.format} • ${ds.stats.tripCount.toLocaleString()} trips`;
    els.scanRangeText.textContent = `${ChronoSat.Renderer.formatDateShort(ds.minTime)} → ${ChronoSat.Renderer.formatDateShort(ds.maxTime)}`;
    els.cleanupSummaryText.textContent =
      `Cleaned ${ds.stats.spikesRemoved.toLocaleString()} GPS spikes & ${ds.stats.jitterRemoved.toLocaleString()} jitter pts • ${ds.totalKm.toFixed(1)} km`;

    if (resetPreset) {
      applyPreset('full');
    } else {
      refreshActiveWindow();
    }
  }

  function applyPreset(preset) {
    if (!state.dataset) return;
    state.activePreset = preset;

    els.presetGroup.querySelectorAll('button').forEach((b) => {
      b.classList.toggle('active', b.dataset.preset === preset);
    });

    const minMs = state.dataset.minTime;
    const maxMs = state.dataset.maxTime;
    const endD = new Date(maxMs);
    let startD = new Date(minMs);
    let clampedNotice = '';

    if (preset !== 'full') {
      const target = new Date(endD.getTime());
      if (preset === '1m') target.setMonth(target.getMonth() - 1);
      else if (preset === '6m') target.setMonth(target.getMonth() - 6);
      else if (preset === '1y') target.setFullYear(target.getFullYear() - 1);
      else if (preset === '2y') target.setFullYear(target.getFullYear() - 2);

      if (target.getTime() < minMs) {
        startD = new Date(minMs);
        clampedNotice = `Preset clamped to file start (${ChronoSat.Renderer.formatDateShort(minMs)}).`;
      } else {
        startD = target;
      }
    }

    state.startDate = toISODate(startD.getTime());
    state.endDate = toISODate(endD.getTime());
    els.startDateInput.value = state.startDate;
    els.endDateInput.value = state.endDate;

    showDateNotice(clampedNotice);
    refreshActiveWindow();
  }

  function showDateNotice(msg) {
    if (!msg) {
      els.dateNotice.classList.add('hidden');
      els.dateNotice.textContent = '';
    } else {
      els.dateNotice.textContent = msg;
      els.dateNotice.classList.remove('hidden');
    }
  }

  function refreshActiveWindow() {
    if (!state.dataset || !state.startDate || !state.endDate) return;
    stopPlayback();

    const sMs = startOfDayMs(state.startDate);
    const eMs = endOfDayMs(state.endDate);

    if (sMs > eMs) {
      showDateNotice('Start date cannot be after end date.');
      return;
    }

    const win = ChronoSat.Parser.filterWindow(state.dataset, sMs, eMs, {
      smoothCurves: state.settings.smoothCurves,
    });

    state.windowData = win;
    const days = Math.max(1, Math.round((eMs - sMs) / 86400000));
    els.windowDaysBadge.textContent = `${days}d`;
    els.windowStatsLabel.textContent = `${win.tripCount.toLocaleString()} trips • ${win.totalKm.toFixed(1)} km`;

    // Update road-snapping button availability
    if (win.tripCount === 0) {
      showDateNotice('No recorded trips inside this date range. Try expanding your dates.');
      els.playPauseBtn.disabled = true;
      els.exportBtn.disabled = true;
      els.headerExportBtn.disabled = true;
      els.snapRoadsBtn.disabled = true;
    } else {
      els.playPauseBtn.disabled = false;
      els.exportBtn.disabled = false;
      els.headerExportBtn.disabled = false;
      els.snapRoadsBtn.disabled = win.tripCount > 120;
      els.snapRoadsHint.textContent =
        win.tripCount > 120
          ? `Selected window has ${win.tripCount} trips (pick ≤ 120 trips, e.g. 1 month, to snap to real roads).`
          : `Ready to snap ${win.tripCount} trips onto real road geometry via OSRM.`;
    }

    state.progress = 0;
    els.scrubber.value = 0;
    renderer.computeFitCamera(win.points, els.mapCanvas.width, els.mapCanvas.height);
    renderer.followCam = null;

    drawHistogram();
    renderCurrentFrame(true);
  }

  function drawHistogram() {
    const canvas = els.histogramCanvas;
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    if (!state.dataset || !state.dataset.trips.length) return;

    const BINS = 48;
    const counts = new Array(BINS).fill(0);
    const minT = state.dataset.minTime;
    const span = Math.max(state.dataset.maxTime - minT, 1);

    for (let i = 0; i < state.dataset.trips.length; i++) {
      const tr = state.dataset.trips[i];
      const idx = Math.min(BINS - 1, Math.max(0, Math.floor(((tr.start - minT) / span) * BINS)));
      counts[idx] += Math.max(1, tr.distKm);
    }

    const maxVal = Math.max(...counts, 1);
    const selStart = startOfDayMs(state.startDate);
    const selEnd = endOfDayMs(state.endDate);
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark';

    const barW = w / BINS;
    for (let i = 0; i < BINS; i++) {
      const binT = minT + ((i + 0.5) / BINS) * span;
      const active = binT >= selStart && binT <= selEnd;
      const barH = Math.max(2, (counts[i] / maxVal) * (h - 6));
      ctx.fillStyle = active ? '#10b981' : isDark ? '#273c35' : '#cbd7d2';
      ctx.fillRect(i * barW + 1, h - barH, Math.max(1, barW - 2), barH);
    }
  }

  function renderCurrentFrame(snapCamera) {
    if (!state.windowData || !state.windowData.points.length) {
      renderer.renderIdleBackdrop(state.settings.mapStyle);
      return;
    }
    const sample = renderer.renderFrame(state.windowData, state.progress, state.settings, {
      forExport: false,
      snapCamera: !!snapCamera,
    });
    if (sample) {
      const sec = Math.floor(state.progress * state.settings.durationSec);
      els.curTimeLabel.textContent = `00:${String(sec).padStart(2, '0')}`;
      els.liveDatePreview.textContent = `${ChronoSat.Renderer.formatDateShort(sample.t)} • ${(
        state.settings.odometerReset ? sample.cumKm : sample.lifeKm
      ).toFixed(1)} km`;
    }
  }

  function startPlayback() {
    if (!state.windowData || !state.windowData.points.length) return;
    if (state.progress >= 0.999) {
      state.progress = 0;
      renderer.followCam = null;
    }
    state.playing = true;
    state.lastFrameTs = performance.now();
    els.playIcon.classList.add('hidden');
    els.pauseIcon.classList.remove('hidden');
    els.playPauseText.textContent = 'Pause';
    state.rafId = requestAnimationFrame(playbackLoop);
  }

  function stopPlayback() {
    state.playing = false;
    if (state.rafId) cancelAnimationFrame(state.rafId);
    state.rafId = null;
    els.playIcon.classList.remove('hidden');
    els.pauseIcon.classList.add('hidden');
    els.playPauseText.textContent = 'Play';
  }

  function playbackLoop(now) {
    if (!state.playing) return;
    const dt = (now - state.lastFrameTs) / 1000;
    state.lastFrameTs = now;

    state.progress = Math.min(1, state.progress + dt / state.settings.durationSec);
    els.scrubber.value = Math.round(state.progress * 1000);
    renderCurrentFrame(false);

    if (state.progress >= 1) {
      stopPlayback();
    } else {
      state.rafId = requestAnimationFrame(playbackLoop);
    }
  }

  async function runRoadSnapping() {
    if (!state.windowData || !state.windowData.trips.length) return;
    if (state.snapAbort) {
      state.snapAbort.abort();
      return;
    }

    stopPlayback();
    state.snapAbort = new AbortController();
    els.snapRoadsLabel.textContent = 'Snapping to Roads... (Tap to Cancel)';

    const snapped = await ChronoSat.Router.snapTripsToRoads(
      state.windowData.trips,
      (done, total, okCount) => {
        els.snapRoadsHint.textContent = `Snapped ${okCount}/${done} of ${total} trips onto real roads...`;
      },
      state.snapAbort.signal
    );

    state.snapAbort = null;
    els.snapRoadsLabel.textContent = 'Snap Active Window to Roads (OSRM)';

    // Sync snapped points back onto matching dataset trips
    const snappedMap = new Map(state.windowData.trips.map((t) => [t.id, t]));
    state.dataset.trips.forEach((tr) => {
      const updated = snappedMap.get(tr.id);
      if (updated && updated.snapped) {
        tr.points = updated.points;
        tr.snapped = true;
      }
    });

    refreshActiveWindow();
    els.snapRoadsHint.textContent = `Done! ${snapped} trips snapped to real roads.`;
  }

  async function runExport() {
    if (!state.windowData || !state.windowData.points.length) return;
    stopPlayback();

    state.exportAbort = new AbortController();
    els.exportOverlay.classList.remove('hidden');
    els.exportProgressBar.style.width = '0%';
    els.exportPct.textContent = '0%';

    const filename = `chronosat-${state.startDate}-to-${state.endDate}`;

    try {
      await ChronoSat.Recorder.exportVideo({
        canvas: els.mapCanvas,
        renderer,
        tileManager,
        windowData: state.windowData,
        settings: state.settings,
        filename,
        onPhase: (title, sub) => {
          els.exportTitle.textContent = title;
          els.exportSub.textContent = sub;
        },
        onProgress: (pct, text) => {
          els.exportProgressBar.style.width = `${pct}%`;
          els.exportPct.textContent = `${pct}% • ${text}`;
        },
        signal: state.exportAbort.signal,
      });
    } catch (err) {
      alert(`Export error: ${err.message}`);
    } finally {
      state.exportAbort = null;
      els.exportOverlay.classList.add('hidden');
      renderCurrentFrame(true);
    }
  }

  function clearAllData() {
    stopPlayback();
    state.rawLayers = null;
    state.dataset = null;
    state.windowData = null;
    state.fileName = '';
    state.progress = 0;

    els.timelineFileInput.value = '';
    els.emptyOverlay.classList.remove('hidden');
    els.clearDataBtn.classList.add('hidden');
    els.cleanupBox.classList.add('hidden');
    els.fileNameLabel.textContent = 'Upload Timeline.json';
    els.fileMetaLabel.textContent = 'Supports Android Timeline.json, Records.json & Semantic History';
    els.windowDaysBadge.textContent = '-';
    els.windowStatsLabel.textContent = '0 trips • 0.0 km';
    els.liveDatePreview.textContent = 'No file loaded';
    els.scrubber.value = 0;
    showDateNotice('');
    setControlsEnabled(false);

    const hCtx = els.histogramCanvas.getContext('2d');
    hCtx.clearRect(0, 0, els.histogramCanvas.width, els.histogramCanvas.height);
  }

  function bindDragDrop(el) {
    if (!el) return;
    ['dragenter', 'dragover'].forEach((ev) => {
      el.addEventListener(ev, (e) => {
        e.preventDefault();
        el.classList.add('drag-over');
      });
    });
    ['dragleave', 'drop'].forEach((ev) => {
      el.addEventListener(ev, (e) => {
        e.preventDefault();
        el.classList.remove('drag-over');
      });
    });
    el.addEventListener('drop', (e) => {
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) handleFile(f);
    });
  }

  function idleLoop() {
    if (!state.dataset) {
      renderer.renderIdleBackdrop(state.settings.mapStyle);
    }
    setTimeout(() => requestAnimationFrame(idleLoop), 70);
  }

  function bootstrap() {
    [
      'themeToggleBtn', 'headerExportBtn', 'headerExportLabel', 'timelineFileInput',
      'canvasShell', 'mapCanvas', 'emptyOverlay', 'stageDropZone', 'exportOverlay',
      'exportTitle', 'exportSub', 'exportProgressBar', 'exportPct', 'cancelExportBtn',
      'playPauseBtn', 'playIcon', 'pauseIcon', 'playPauseText', 'restartBtn', 'scrubber',
      'curTimeLabel', 'liveDatePreview', 'totalTimeLabel', 'clearDataBtn', 'sidebarDropZone',
      'fileNameLabel', 'fileMetaLabel', 'cleanupBox', 'scanRangeText', 'cleanupSummaryText',
      'cleanupModeSelect', 'windowDaysBadge', 'presetGroup', 'startDateInput', 'endDateInput',
      'dateNotice', 'windowStatsLabel', 'histogramCanvas', 'odometerResetToggle',
      'cameraModeSelect', 'trailStyleSelect', 'pacingModeSelect', 'mapStyleSelect',
      'smoothCurveToggle', 'snapRoadsBtn', 'snapRoadsLabel', 'snapRoadsHint',
      'aspectSelect', 'durationSelect', 'qualitySelect', 'exportBtn', 'exportBtnLabel',
    ].forEach((id) => {
      els[id] = $(id);
    });

    initTheme();

    let redrawQueued = false;
    tileManager = new ChronoSat.Tiles.TileManager(() => {
      if (!state.playing && !state.exportAbort && !redrawQueued) {
        redrawQueued = true;
        requestAnimationFrame(() => {
          redrawQueued = false;
          if (state.dataset) renderCurrentFrame(false);
          else renderer.renderIdleBackdrop(state.settings.mapStyle);
        });
      }
    });

    renderer = new ChronoSat.Renderer.MapRenderer(els.mapCanvas, tileManager);

    // File upload events
    els.timelineFileInput.addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) handleFile(f);
    });
    bindDragDrop(els.stageDropZone);
    bindDragDrop(els.sidebarDropZone);

    els.clearDataBtn.addEventListener('click', clearAllData);

    // Playback events
    els.playPauseBtn.addEventListener('click', () => {
      if (state.playing) stopPlayback();
      else startPlayback();
    });

    els.restartBtn.addEventListener('click', () => {
      state.progress = 0;
      els.scrubber.value = 0;
      renderer.followCam = null;
      renderCurrentFrame(true);
    });

    els.scrubber.addEventListener('input', () => {
      stopPlayback();
      state.progress = Number(els.scrubber.value) / 1000;
      renderCurrentFrame(true);
    });

    // GPS cleanup mode
    els.cleanupModeSelect.addEventListener('change', () => {
      state.settings.cleanupMode = els.cleanupModeSelect.value;
      rebuildDatasetAndWindow(false);
    });

    // Timeframe presets & custom dates
    els.presetGroup.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-preset]');
      if (btn && !btn.disabled) applyPreset(btn.dataset.preset);
    });

    const onCustomDate = () => {
      state.activePreset = 'custom';
      els.presetGroup.querySelectorAll('button').forEach((b) => b.classList.remove('active'));
      state.startDate = els.startDateInput.value;
      state.endDate = els.endDateInput.value;
      showDateNotice('');
      refreshActiveWindow();
    };
    els.startDateInput.addEventListener('change', onCustomDate);
    els.endDateInput.addEventListener('change', onCustomDate);

    // Settings
    els.odometerResetToggle.addEventListener('change', () => {
      state.settings.odometerReset = els.odometerResetToggle.checked;
      renderCurrentFrame(false);
    });

    els.cameraModeSelect.addEventListener('change', () => {
      state.settings.cameraMode = els.cameraModeSelect.value;
      renderer.followCam = null;
      renderCurrentFrame(true);
    });

    els.trailStyleSelect.addEventListener('change', () => {
      state.settings.trailStyle = els.trailStyleSelect.value;
      renderCurrentFrame(false);
    });

    els.pacingModeSelect.addEventListener('change', () => {
      state.settings.pacingMode = els.pacingModeSelect.value;
      renderer.followCam = null;
      renderCurrentFrame(true);
    });

    els.mapStyleSelect.addEventListener('change', () => {
      state.settings.mapStyle = els.mapStyleSelect.value;
      renderCurrentFrame(false);
    });

    els.smoothCurveToggle.addEventListener('change', () => {
      state.settings.smoothCurves = els.smoothCurveToggle.checked;
      refreshActiveWindow();
    });

    els.aspectSelect.addEventListener('change', () => {
      state.settings.aspect = els.aspectSelect.value;
      applyCanvasResolution();
    });

    els.qualitySelect.addEventListener('change', () => {
      state.settings.quality = els.qualitySelect.value;
      applyCanvasResolution();
    });

    els.durationSelect.addEventListener('change', () => {
      state.settings.durationSec = Number(els.durationSelect.value);
      updateDurationLabels();
    });

    els.snapRoadsBtn.addEventListener('click', runRoadSnapping);
    els.exportBtn.addEventListener('click', runExport);
    els.headerExportBtn.addEventListener('click', runExport);
    els.cancelExportBtn.addEventListener('click', () => {
      if (state.exportAbort) state.exportAbort.abort();
    });

    updateDurationLabels();
    setControlsEnabled(false);
    requestAnimationFrame(idleLoop);
  }

  document.addEventListener('DOMContentLoaded', bootstrap);
})(window);
