(function (global) {
  'use strict';

  const ChronoSat = (global.ChronoSat = global.ChronoSat || {});

  const DEG_TO_RAD = Math.PI / 180;
  const EARTH_RADIUS_KM = 6371.0088;

  function haversineKm(lat1, lng1, lat2, lng2) {
    const dLat = (lat2 - lat1) * DEG_TO_RAD;
    const dLng = (lng2 - lng1) * DEG_TO_RAD;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * DEG_TO_RAD) *
        Math.cos(lat2 * DEG_TO_RAD) *
        Math.sin(dLng / 2) *
        Math.sin(dLng / 2);
    return 2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  }

  function parseLatLngString(str) {
    if (typeof str !== 'string') return null;
    const clean = str.replace(/°/g, '').trim();
    const parts = clean.split(',');
    if (parts.length !== 2) return null;
    const lat = parseFloat(parts[0]);
    const lng = parseFloat(parts[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
    if (lat === 0 && lng === 0) return null;
    return { lat, lng };
  }

  function parseTimestamp(val) {
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val > 1e11 ? val : val * 1000;
    }
    if (typeof val === 'string') {
      if (/^\d+$/.test(val)) {
        const n = Number(val);
        return n > 1e11 ? n : n * 1000;
      }
      const ms = Date.parse(val);
      if (Number.isFinite(ms)) return ms;
    }
    return null;
  }

  function normalizeMode(raw) {
    if (!raw || typeof raw !== 'string') return 'MOVING';
    const up = raw.toUpperCase();
    if (up.includes('MOTORCYCL') || up.includes('TWO_WHEELER')) return 'MOTORCYCLING';
    if (up.includes('WALK') || up.includes('RUN') || up.includes('FOOT')) return 'WALKING';
    if (up.includes('CYCL') || up.includes('BICYCL')) return 'CYCLING';
    if (up.includes('BUS') || up.includes('TRAM')) return 'IN_BUS';
    if (up.includes('TRAIN') || up.includes('SUBWAY') || up.includes('RAIL')) return 'IN_TRAIN';
    if (up.includes('FLY') || up.includes('AIR')) return 'FLYING';
    if (up.includes('PASSENGER') || up.includes('VEHICLE') || up.includes('DRIV') || up.includes('CAR')) return 'DRIVING';
    return 'MOVING';
  }

  /**
   * Multi-pass A -> B -> A boomerang & impossible-speed glitch remover.
   */
  function removeSpikes(points, strict) {
    if (points.length <= 2) return { points: points.slice(), removed: 0 };
    let arr = points.slice();
    let totalRemoved = 0;

    const minLeg = strict ? 0.35 : 0.6;
    const minDetour = strict ? 0.7 : 1.2;
    const maxSpeed = strict ? 160 : 210;
    const snapSpeed = strict ? 90 : 120;

    for (let pass = 0; pass < 3; pass++) {
      if (arr.length <= 2) break;
      const out = [arr[0]];
      for (let i = 1; i < arr.length - 1; i++) {
        const A = out[out.length - 1];
        const B = arr[i];
        const C = arr[i + 1];

        const dAB = haversineKm(A.lat, A.lng, B.lat, B.lng);
        const dBC = haversineKm(B.lat, B.lng, C.lat, C.lng);
        const dAC = haversineKm(A.lat, A.lng, C.lat, C.lng);

        const dtABHr = Math.max((B.t - A.t) / 3600000, 1 / 3600);
        const dtBCHr = Math.max((C.t - B.t) / 3600000, 1 / 3600);
        const spdAB = dAB / dtABHr;
        const spdBC = dBC / dtBCHr;

        const detour = dAB + dBC - dAC;
        const isBoomerang =
          dAB > minLeg &&
          dBC > minLeg &&
          dAC < 0.42 * (dAB + dBC) &&
          (detour > minDetour || spdAB > snapSpeed || spdBC > snapSpeed);

        const isImpossible = spdAB > maxSpeed && spdBC > maxSpeed;

        if (isBoomerang || isImpossible) {
          totalRemoved++;
          continue;
        }
        out.push(B);
      }
      out.push(arr[arr.length - 1]);
      arr = out;
    }

    // Also inspect trip endpoints (first & last point) for isolated cell-tower jumps
    if (arr.length >= 3) {
      const d0 = haversineKm(arr[0].lat, arr[0].lng, arr[1].lat, arr[1].lng);
      const dt0 = Math.max((arr[1].t - arr[0].t) / 3600000, 1 / 3600);
      if (d0 > 3 && d0 / dt0 > maxSpeed) {
        arr.shift();
        totalRemoved++;
      }
    }
    if (arr.length >= 3) {
      const n = arr.length;
      const dEnd = haversineKm(arr[n - 2].lat, arr[n - 2].lng, arr[n - 1].lat, arr[n - 1].lng);
      const dtEnd = Math.max((arr[n - 1].t - arr[n - 2].t) / 3600000, 1 / 3600);
      if (dEnd > 3 && dEnd / dtEnd > maxSpeed) {
        arr.pop();
        totalRemoved++;
      }
    }

    return { points: arr, removed: totalRemoved };
  }

  /**
   * Extract structured raw layers from any supported Google Location JSON format.
   */
  function extractRawLayers(json) {
    const rawPaths = [];
    const activities = [];
    const visits = [];
    let format = 'Unknown JSON';

    // Format 1: Android on-device Timeline.json (`semanticSegments`)
    if (json && Array.isArray(json.semanticSegments)) {
      format = 'Android Timeline.json';
      for (let i = 0; i < json.semanticSegments.length; i++) {
        const seg = json.semanticSegments[i];
        if (!seg || typeof seg !== 'object') continue;

        if (Array.isArray(seg.timelinePath)) {
          for (let j = 0; j < seg.timelinePath.length; j++) {
            const p = seg.timelinePath[j];
            const ll = parseLatLngString(p && p.point);
            const t = parseTimestamp(p && p.time);
            if (ll && t !== null) {
              rawPaths.push({ lat: ll.lat, lng: ll.lng, t });
            }
          }
        }

        if (seg.activity) {
          const st = parseTimestamp(seg.startTime);
          const et = parseTimestamp(seg.endTime);
          const a = seg.activity;
          if (st !== null && et !== null && et >= st) {
            const distM = Number(a.distanceMeters);
            activities.push({
              start: st,
              end: et,
              distKm: Number.isFinite(distM) && distM > 0 ? distM / 1000 : null,
              mode: normalizeMode(a.topCandidate && a.topCandidate.type),
              startLL: parseLatLngString(a.start && a.start.latLng),
              endLL: parseLatLngString(a.end && a.end.latLng),
            });
          }
        }

        if (seg.visit && seg.visit.topCandidate && seg.visit.topCandidate.placeLocation) {
          const st = parseTimestamp(seg.startTime);
          const ll = parseLatLngString(seg.visit.topCandidate.placeLocation.latLng);
          if (ll && st !== null) {
            visits.push({ lat: ll.lat, lng: ll.lng, t: st });
          }
        }
      }
    }

    // Format 2: Legacy Google Takeout Semantic Location History (`timelineObjects`)
    else if (json && Array.isArray(json.timelineObjects)) {
      format = 'Semantic Location History';
      for (let i = 0; i < json.timelineObjects.length; i++) {
        const obj = json.timelineObjects[i];
        if (obj && obj.activitySegment) {
          const a = obj.activitySegment;
          const st = parseTimestamp(a.duration && a.duration.startTimestamp);
          const et = parseTimestamp(a.duration && a.duration.endTimestamp);
          const mode = normalizeMode(a.activityType);
          const distM = Number(a.distance);

          const startLL =
            a.startLocation && Number.isFinite(a.startLocation.latitudeE7)
              ? { lat: a.startLocation.latitudeE7 / 1e7, lng: a.startLocation.longitudeE7 / 1e7 }
              : null;
          const endLL =
            a.endLocation && Number.isFinite(a.endLocation.latitudeE7)
              ? { lat: a.endLocation.latitudeE7 / 1e7, lng: a.endLocation.longitudeE7 / 1e7 }
              : null;

          if (st !== null && et !== null) {
            activities.push({
              start: st,
              end: et,
              distKm: Number.isFinite(distM) && distM > 0 ? distM / 1000 : null,
              mode,
              startLL,
              endLL,
            });
          }

          if (a.waypointPath && Array.isArray(a.waypointPath.waypoints) && st !== null && et !== null) {
            const wps = a.waypointPath.waypoints;
            for (let j = 0; j < wps.length; j++) {
              const wp = wps[j];
              if (Number.isFinite(wp.latE7) && Number.isFinite(wp.lngE7)) {
                const frac = wps.length > 1 ? j / (wps.length - 1) : 0;
                rawPaths.push({
                  lat: wp.latE7 / 1e7,
                  lng: wp.lngE7 / 1e7,
                  t: Math.round(st + frac * (et - st)),
                });
              }
            }
          }
        }
      }
    }

    // Format 3: Legacy Google Takeout `Records.json` (`locations`)
    else if (json && Array.isArray(json.locations)) {
      format = 'Google Takeout Records.json';
      for (let i = 0; i < json.locations.length; i++) {
        const loc = json.locations[i];
        if (!loc) continue;
        if (Number.isFinite(loc.accuracy) && loc.accuracy > 250) continue;
        let lat = null;
        let lng = null;
        if (Number.isFinite(loc.latitudeE7) && Number.isFinite(loc.longitudeE7)) {
          lat = loc.latitudeE7 / 1e7;
          lng = loc.longitudeE7 / 1e7;
        } else if (Number.isFinite(loc.latitude) && Number.isFinite(loc.longitude)) {
          lat = loc.latitude;
          lng = loc.longitude;
        }
        const t = parseTimestamp(loc.timestamp || loc.timestampMs);
        if (lat !== null && lng !== null && t !== null && !(lat === 0 && lng === 0)) {
          rawPaths.push({ lat, lng, t });
        }
      }
    }

    rawPaths.sort((a, b) => a.t - b.t);
    activities.sort((a, b) => a.start - b.start);

    return { format, rawPaths, activities, visits };
  }

  /**
   * Build clean trips + points according to cleanup mode:
   *  - 'trip-clean' (recommended): Matches breadcrumbs to real activities, drops stationary jitter, removes spikes, lifts pen across gaps, calibrates km.
   *  - 'strict': Aggressive spike & detour pruning.
   *  - 'raw': Uses raw timelinePath with minimal deduplication (for comparison).
   */
  function buildDataset(layers, mode = 'trip-clean') {
    const { rawPaths, activities, visits, format } = layers;
    const trips = [];
    let spikesRemoved = 0;
    let jitterRemoved = 0;

    const useTripEngine = mode !== 'raw' && activities.length > 0;

    if (useTripEngine) {
      const strict = mode === 'strict';
      let pi = 0;
      const nPaths = rawPaths.length;
      let usedPathCount = 0;

      for (let ai = 0; ai < activities.length; ai++) {
        const a = activities[ai];
        const wStart = a.start - 90000;
        const wEnd = a.end + 90000;

        while (pi < nPaths && rawPaths[pi].t < wStart) pi++;

        const tripPts = [];
        let j = pi;
        while (j < nPaths && rawPaths[j].t <= wEnd) {
          tripPts.push({ lat: rawPaths[j].lat, lng: rawPaths[j].lng, t: rawPaths[j].t });
          j++;
        }
        usedPathCount += tripPts.length;

        // Add activity anchors if breadcrumbs don't cover trip start/end
        if (a.startLL) {
          if (!tripPts.length || Math.abs(tripPts[0].t - a.start) > 120000) {
            tripPts.unshift({ lat: a.startLL.lat, lng: a.startLL.lng, t: a.start });
          }
        }
        if (a.endLL) {
          if (!tripPts.length || Math.abs(tripPts[tripPts.length - 1].t - a.end) > 120000) {
            tripPts.push({ lat: a.endLL.lat, lng: a.endLL.lng, t: a.end });
          }
        }

        // Deduplicate identical timestamps / micro-drift (< 20m)
        const dedup = [];
        for (let k = 0; k < tripPts.length; k++) {
          const cur = tripPts[k];
          if (dedup.length) {
            const prev = dedup[dedup.length - 1];
            if (cur.t === prev.t) continue;
            if (haversineKm(prev.lat, prev.lng, cur.lat, cur.lng) < 0.02 && k < tripPts.length - 1) {
              continue;
            }
          }
          dedup.push(cur);
        }

        const cleaned = removeSpikes(dedup, strict);
        spikesRemoved += cleaned.removed;
        const pts = cleaned.points;

        if (pts.length < 2) continue;

        let havKm = 0;
        for (let k = 1; k < pts.length; k++) {
          havKm += haversineKm(pts[k - 1].lat, pts[k - 1].lng, pts[k].lat, pts[k].lng);
        }

        const durHr = Math.max((a.end - a.start) / 3600000, 1 / 60);
        // Drop impossible non-flight teleport activities
        if (a.mode !== 'FLYING' && havKm / durHr > (strict ? 175 : 220) && havKm > 15) {
          spikesRemoved += pts.length;
          continue;
        }

        // Choose calibrated trip distance: prefer Google's activity.distanceMeters when reasonable
        let tripKm = havKm;
        if (a.distKm !== null && a.distKm > 0) {
          if (havKm > 0 && a.distKm > havKm * 2.6 + 8) {
            tripKm = havKm; // Guard against inflated activity distanceMeters
          } else {
            tripKm = a.distKm;
          }
        }

        // Skip tiny stationary micro-blips (< 40m)
        if (tripKm < 0.04 && havKm < 0.04) {
          jitterRemoved += pts.length;
          continue;
        }

        trips.push({
          id: trips.length,
          mode: a.mode,
          start: pts[0].t,
          end: pts[pts.length - 1].t,
          distKm: tripKm,
          havKm: havKm || 0.001,
          points: pts,
          snapped: false,
        });
      }

      jitterRemoved += Math.max(0, nPaths - usedPathCount);
    } else {
      // Fallback / Raw engine (for Records.json or 'raw' mode)
      const source = rawPaths.length ? rawPaths : visits;
      const dedup = [];
      for (let i = 0; i < source.length; i++) {
        const cur = source[i];
        if (dedup.length) {
          const prev = dedup[dedup.length - 1];
          if (cur.t === prev.t) continue;
          const d = haversineKm(prev.lat, prev.lng, cur.lat, cur.lng);
          if (mode !== 'raw' && d < 0.04 && cur.t - prev.t < 15 * 60000) {
            jitterRemoved++;
            continue;
          }
        }
        dedup.push({ lat: cur.lat, lng: cur.lng, t: cur.t });
      }

      const cleaned = mode === 'raw' ? { points: dedup, removed: 0 } : removeSpikes(dedup, mode === 'strict');
      spikesRemoved += cleaned.removed;

      // Split into trips across time/distance gaps
      let current = [];
      for (let i = 0; i < cleaned.points.length; i++) {
        const p = cleaned.points[i];
        if (current.length) {
          const prev = current[current.length - 1];
          const d = haversineKm(prev.lat, prev.lng, p.lat, p.lng);
          const dtMin = (p.t - prev.t) / 60000;
          const isGap = (dtMin > 120 && d > 1.5) || (dtMin > 45 && d > 15);
          if (isGap) {
            if (current.length >= 2) {
              trips.push(finalizeFallbackTrip(trips.length, current));
            }
            current = [p];
            continue;
          }
        }
        current.push(p);
      }
      if (current.length >= 2) {
        trips.push(finalizeFallbackTrip(trips.length, current));
      }
    }

    return buildFlatTimeline(trips, { format, spikesRemoved, jitterRemoved });
  }

  function finalizeFallbackTrip(id, pts) {
    let havKm = 0;
    for (let i = 1; i < pts.length; i++) {
      havKm += haversineKm(pts[i - 1].lat, pts[i - 1].lng, pts[i].lat, pts[i].lng);
    }
    return {
      id,
      mode: 'MOVING',
      start: pts[0].t,
      end: pts[pts.length - 1].t,
      distKm: havKm,
      havKm: havKm || 0.001,
      points: pts,
      snapped: false,
    };
  }

  /**
   * Flatten trips into an animation-ready point stream with explicit gap breaks
   * and both cumulative lifetime km and smart-pacing coordinates.
   */
  function buildFlatTimeline(trips, meta) {
    const points = [];
    let cumKm = 0;
    let breaksCount = 0;

    for (let ti = 0; ti < trips.length; ti++) {
      const tr = trips[ti];
      const pts = tr.points;
      if (!pts || pts.length < 2) continue;

      // Decide if we should lift the pen before starting this trip
      let isBreak = true;
      if (points.length > 0) {
        const last = points[points.length - 1];
        const gapDist = haversineKm(last.lat, last.lng, pts[0].lat, pts[0].lng);
        const gapMin = (pts[0].t - last.t) / 60000;
        // Keep pen down only if the next trip continues right where the previous one ended
        isBreak = gapDist > 0.6 || gapMin > 90;
        if (isBreak) breaksCount++;
      }

      // Distribute trip.distKm smoothly along trip breadcrumbs
      let tripHav = 0;
      const segDists = [0];
      for (let k = 1; k < pts.length; k++) {
        const d = haversineKm(pts[k - 1].lat, pts[k - 1].lng, pts[k].lat, pts[k].lng);
        segDists.push(d);
        tripHav += d;
      }
      const scale = tripHav > 0 ? tr.distKm / tripHav : 0;

      for (let k = 0; k < pts.length; k++) {
        if (k > 0) {
          cumKm += segDists[k] * scale;
        }
        points.push({
          lat: pts[k].lat,
          lng: pts[k].lng,
          t: pts[k].t,
          cumKm,
          mode: tr.mode,
          tripId: tr.id,
          isBreak: k === 0 ? isBreak : false,
        });
      }
    }

    const minTime = points.length ? points[0].t : null;
    const maxTime = points.length ? points[points.length - 1].t : null;

    return {
      format: meta.format,
      trips,
      points,
      minTime,
      maxTime,
      totalKm: cumKm,
      stats: {
        tripCount: trips.length,
        pointCount: points.length,
        spikesRemoved: meta.spikesRemoved || 0,
        jitterRemoved: meta.jitterRemoved || 0,
        breaksCount,
      },
    };
  }

  /**
   * Filter a parsed dataset to a [startMs, endMs] window and build renderable points
   * (with optional Catmull-Rom curve smoothing applied per trip).
   */
  function filterWindow(dataset, startMs, endMs, options = {}) {
    const smoothCurves = options.smoothCurves !== false;
    const windowTrips = [];

    for (let i = 0; i < dataset.trips.length; i++) {
      const tr = dataset.trips[i];
      if (tr.end < startMs || tr.start > endMs) continue;
      // Clip trip points inside window
      const clipped = tr.points.filter((p) => p.t >= startMs && p.t <= endMs);
      if (clipped.length >= 2) {
        const ratio = clipped.length / tr.points.length;
        windowTrips.push({
          ...tr,
          points: clipped,
          distKm: tr.distKm * ratio,
        });
      }
    }

    // Determine baseline km before startMs for cumulative odometer option
    let baselineKm = 0;
    for (let i = 0; i < dataset.trips.length; i++) {
      if (dataset.trips[i].end < startMs) {
        baselineKm += dataset.trips[i].distKm;
      } else {
        break;
      }
    }

    const renderPoints = [];
    let cumKm = 0;
    const totalTrips = windowTrips.length;

    // Smart pacing assigns progress along active movement + gentle time progression
    for (let ti = 0; ti < windowTrips.length; ti++) {
      const tr = windowTrips[ti];
      const basePts = tr.points;
      const pts =
        smoothCurves && ChronoSat.Router && !tr.snapped
          ? ChronoSat.Router.smoothTripPoints(basePts)
          : basePts;

      let isBreak = true;
      if (renderPoints.length > 0) {
        const last = renderPoints[renderPoints.length - 1];
        const gapDist = haversineKm(last.lat, last.lng, pts[0].lat, pts[0].lng);
        const gapMin = (pts[0].t - last.t) / 60000;
        isBreak = gapDist > 0.6 || gapMin > 90;
      }

      let tripHav = 0;
      const segDists = [0];
      for (let k = 1; k < pts.length; k++) {
        const d = haversineKm(pts[k - 1].lat, pts[k - 1].lng, pts[k].lat, pts[k].lng);
        segDists.push(d);
        tripHav += d;
      }
      const scale = tripHav > 0 ? tr.distKm / tripHav : 0;

      for (let k = 0; k < pts.length; k++) {
        if (k > 0) cumKm += segDists[k] * scale;
        renderPoints.push({
          lat: pts[k].lat,
          lng: pts[k].lng,
          t: pts[k].t,
          cumKm,
          lifeKm: baselineKm + cumKm,
          mode: tr.mode,
          tripIndex: ti + 1,
          totalTrips,
          isBreak: k === 0 ? isBreak : false,
        });
      }
    }

    // Compute normalized progress values for both pacing modes
    if (renderPoints.length >= 2) {
      const t0 = renderPoints[0].t;
      const tSpan = Math.max(renderPoints[renderPoints.length - 1].t - t0, 1);
      const kmSpan = Math.max(cumKm, 0.001);
      const nSpan = renderPoints.length - 1;

      for (let i = 0; i < renderPoints.length; i++) {
        const p = renderPoints[i];
        p.uLinear = (p.t - t0) / tSpan;
        // Smart pacing blends 65% distance moved + 25% point index + 10% calendar time
        // so long road trips glide smoothly and multi-day stationary pauses don't freeze the video
        p.uSmart = 0.65 * (p.cumKm / kmSpan) + 0.25 * (i / nSpan) + 0.1 * p.uLinear;
      }
      renderPoints[0].uSmart = 0;
      renderPoints[renderPoints.length - 1].uSmart = 1;
    }

    return {
      trips: windowTrips,
      points: renderPoints,
      totalKm: cumKm,
      baselineKm,
      tripCount: windowTrips.length,
      minTime: renderPoints.length ? renderPoints[0].t : startMs,
      maxTime: renderPoints.length ? renderPoints[renderPoints.length - 1].t : endMs,
    };
  }

  ChronoSat.Parser = {
    haversineKm,
    extractRawLayers,
    buildDataset,
    filterWindow,
  };
})(window);
