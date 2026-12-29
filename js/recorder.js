(function (global) {
  'use strict';

  const ChronoSat = (global.ChronoSat = global.ChronoSat || {});

  function pickBestMimeType() {
    if (typeof MediaRecorder === 'undefined') return null;
    const candidates = [
      'video/webm;codecs=vp9',
      'video/webm;codecs=vp8',
      'video/mp4;codecs=avc1.42E01E',
      'video/mp4',
      'video/webm',
    ];
    for (let i = 0; i < candidates.length; i++) {
      if (MediaRecorder.isTypeSupported(candidates[i])) return candidates[i];
    }
    return '';
  }

  async function exportVideo({ canvas, renderer, tileManager, windowData, settings, filename, onPhase, onProgress, signal }) {
    const mimeType = pickBestMimeType();
    if (mimeType === null) {
      throw new Error('Your browser does not support MediaRecorder video export. Try Chrome or Edge.');
    }

    // Phase 1: Pre-warm all satellite tiles along the camera path
    if (onPhase) onPhase('Loading Satellite Tiles...', 'Pre-fetching imagery so your video has zero grey tiles.');
    const cameraSamples = renderer.buildCameraSamples(windowData, settings, 45);
    await tileManager.prewarm(
      cameraSamples,
      canvas.width,
      canvas.height,
      settings.mapStyle,
      (done, total) => {
        if (onProgress) onProgress(Math.round((done / total) * 35), `Loaded ${done}/${total} map tiles`);
      },
      signal
    );

    if (signal && signal.aborted) return false;

    // Phase 2: Record smooth timelapse video
    const durationSec = Number(settings.durationSec) || 30;
    const fps = 30;
    const durationMs = durationSec * 1000;

    if (onPhase) onPhase(`Recording ${durationSec}s Timelapse...`, 'Keep this tab active until download completes.');

    // Reset camera to start frame
    renderer.followCam = null;
    renderer.renderFrame(windowData, 0, settings, { forExport: true, snapCamera: true });

    const stream = canvas.captureStream(fps);
    const options = { videoBitsPerSecond: settings.quality === '1080' ? 8500000 : 5200000 };
    if (mimeType) options.mimeType = mimeType;

    const recorder = new MediaRecorder(stream, options);
    const chunks = [];
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };

    const stoppedPromise = new Promise((resolve) => {
      recorder.onstop = resolve;
    });

    recorder.start(250);

    const startPerf = performance.now();
    let aborted = false;

    await new Promise((resolve) => {
      function tick(now) {
        if (signal && signal.aborted) {
          aborted = true;
          resolve();
          return;
        }
        const elapsed = now - startPerf;
        const progress = Math.min(1, elapsed / durationMs);

        renderer.renderFrame(windowData, progress, settings, { forExport: true });

        if (onProgress) {
          const pct = Math.round(35 + progress * 65);
          onProgress(pct, `${(elapsed / 1000).toFixed(1)}s / ${durationSec}s`);
        }

        if (progress < 1) {
          requestAnimationFrame(tick);
        } else {
          // Hold final frame briefly for a clean ending
          setTimeout(resolve, 450);
        }
      }
      requestAnimationFrame(tick);
    });

    if (recorder.state !== 'inactive') {
      recorder.stop();
    }
    await stoppedPromise;

    // Cleanly stop capture tracks
    stream.getTracks().forEach((t) => t.stop());

    if (aborted) return false;

    const ext = mimeType && mimeType.includes('mp4') ? 'mp4' : 'webm';
    const blob = new Blob(chunks, { type: mimeType || 'video/webm' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${filename}.${ext}`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 10000);

    return true;
  }

  ChronoSat.Recorder = { exportVideo };
})(window);
