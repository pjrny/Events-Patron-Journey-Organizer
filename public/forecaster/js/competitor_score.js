/**
 * Competitor scorer — browser build (mirrors /competitor_score.js).
 * Weights: 3*type + 2*subtype + 3*same_state + 2*same_city
 *   + 2*date_overlap_or_same_month + 1*size_band(0.5x–2x)
 * Never invents festivals.
 */
(function (global) {
  "use strict";

  function norm(s) {
    return (s == null ? "" : String(s)).trim().toLowerCase();
  }

  function parseYMD(s) {
    if (!s) return null;
    const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return null;
    return { y: +m[1], mo: +m[2], d: +m[3], t: Date.UTC(+m[1], +m[2] - 1, +m[3]) };
  }

  function rangesOverlap(aStart, aEnd, bStart, bEnd) {
    if (aStart == null || bStart == null) return false;
    const as = aStart.t;
    const ae = (aEnd || aStart).t;
    const bs = bStart.t;
    const be = (bEnd || bStart).t;
    return as <= be && bs <= ae;
  }

  function sameMonth(aStart, bStart) {
    if (!aStart || !bStart) return false;
    return aStart.y === bStart.y && aStart.mo === bStart.mo;
  }

  /** Month-of-year match ignoring year (directory often historical). */
  function sameMonthOfYear(aStart, bStart) {
    if (!aStart || !bStart) return false;
    return aStart.mo === bStart.mo;
  }

  function sizeBandMatch(inputAtt, festAtt) {
    if (inputAtt == null || festAtt == null) return false;
    const a = Number(inputAtt);
    const b = Number(festAtt);
    if (!(a > 0) || !(b > 0)) return false;
    const ratio = b / a;
    return ratio >= 0.5 && ratio <= 2.0;
  }

  function festYear(fest) {
    const p = parseYMD(fest.start || fest.end);
    return p ? p.y : null;
  }

  function isHistoricalYear(y, nowYear) {
    if (y == null) return false;
    return y < nowYear;
  }

  function scoreFestival(input, fest) {
    const reasons = [];
    let score = 0;

    const inType = norm(input.category ?? input.type);
    const festType = norm(fest.category ?? fest.type);
    if (inType && festType && inType === festType) {
      score += 3;
      reasons.push("type_match");
    }

    const inSub = norm(input.subcategory ?? input.subtype);
    const festSub = norm(fest.subcategory ?? fest.subtype);
    if (inSub && festSub && inSub === festSub) {
      score += 2;
      reasons.push("subtype_match");
    }

    const inState = norm(input.state).toUpperCase();
    const festState = norm(fest.state).toUpperCase();
    if (inState && festState && inState === festState) {
      score += 3;
      reasons.push("same_state");
    }

    const inCity = norm(input.city);
    const festCity = norm(fest.city);
    if (inCity && festCity && inCity === festCity) {
      score += 2;
      reasons.push("same_city");
    }

    const iStart = parseYMD(input.start ?? input.start_date);
    const iEnd = parseYMD(input.end ?? input.end_date);
    const fStart = parseYMD(fest.start);
    const fEnd = parseYMD(fest.end);
    // Exact calendar overlap/same month, OR same month-of-year for directory comps
    if (
      rangesOverlap(iStart, iEnd, fStart, fEnd) ||
      sameMonth(iStart, fStart) ||
      (iStart && fStart && sameMonthOfYear(iStart, fStart))
    ) {
      score += 2;
      reasons.push("date_overlap_or_same_month");
    }

    if (sizeBandMatch(input.attendance ?? input.size ?? input.N, fest.attendance)) {
      score += 1;
      reasons.push("size_band");
    }

    return { score, reasons };
  }

  function topN(input, festivals, n) {
    n = n == null ? 8 : n;
    const nowYear = (input && input.nowYear) || new Date().getUTCFullYear();
    const scored = (festivals || []).map(function (fest) {
      const r = scoreFestival(input, fest);
      const y = festYear(fest);
      const stale = isHistoricalYear(y, nowYear);
      const reasons = r.reasons.slice();
      if (stale) reasons.push("directory match, dates may be stale");
      return {
        fest: fest,
        festival: fest,
        score: r.score,
        reasons: reasons,
        stale: stale,
        staleLabel: stale ? "directory match, dates may be stale" : null,
      };
    });
    scored.sort(function (a, b) {
      return b.score - a.score || norm(a.fest.name).localeCompare(norm(b.fest.name));
    });
    return scored.slice(0, n);
  }

  // ===== v1.6 calibration directory (compact JSON from the Event calibration file) =====
  // Dates in that file are weekday-slot roll-forwards ("typical weekend slot"), NOT confirmed dates.
  // Fields used: id,name,city,state,lat,lon,start,days,type,size_band,genre,cat,attendance. No ticket/contact fields exist.

  const EARTH_MI = 3958.8;
  function haversineMi(lat1, lon1, lat2, lon2) {
    const r = Math.PI / 180;
    const dLat = (lat2 - lat1) * r;
    const dLon = (lon2 - lon1) * r;
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * EARTH_MI * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function bandOf(att) {
    const a = Number(att);
    if (!(a > 0)) return null;
    if (a < 1000) return "<1k";
    if (a < 5000) return "1-5k";
    if (a < 15000) return "5-15k";
    if (a < 50000) return "15-50k";
    return "50k+";
  }

  function nameCityKey(f) {
    return norm(f.name).replace(/[^a-z0-9]+/g, " ").trim() + "|" + norm(f.city).replace(/[^a-z0-9]+/g, " ").trim();
  }

  /** payload = { fields:[...], rows:[[...]] } → rows as objects + city centroid index. */
  function buildCalibration(payload) {
    if (!payload || !Array.isArray(payload.fields) || !Array.isArray(payload.rows)) return { rows: [], places: {} };
    const F = payload.fields;
    const idx = {};
    F.forEach(function (k, i) { idx[k] = i; });
    const rows = [];
    const acc = {};
    payload.rows.forEach(function (a) {
      const days = Math.max(1, Number(a[idx.days]) || 1);
      const start = a[idx.start];
      const p = parseYMD(start);
      const endT = p ? p.t + (days - 1) * 86400000 : null;
      const f = {
        id: a[idx.id], name: a[idx.name], city: a[idx.city], state: a[idx.state],
        lat: a[idx.lat], lon: a[idx.lon], start: start,
        end: endT != null ? new Date(endT).toISOString().slice(0, 10) : null,
        days: days, type: a[idx.type], size_band: a[idx.size_band], subcategory: a[idx.genre],
        category: a[idx.cat], attendance: a[idx.attendance], _src: "calibration",
      };
      rows.push(f);
      if (f.lat != null && f.lon != null) {
        const k = norm(f.city) + "|" + String(f.state || "").toUpperCase();
        const e = acc[k] || (acc[k] = { lat: 0, lon: 0, n: 0 });
        e.lat += f.lat; e.lon += f.lon; e.n++;
      }
    });
    const places = {};
    Object.keys(acc).forEach(function (k) { places[k] = { lat: acc[k].lat / acc[k].n, lon: acc[k].lon / acc[k].n }; });
    return { rows: rows, places: places };
  }

  function placeFor(cal, city, state) {
    if (!cal || !cal.places) return null;
    return cal.places[norm(city) + "|" + String(state || "").toUpperCase()] || null;
  }

  /** Day gap between the user's dates and the festival's typical slot moved into the user's year. */
  function slotGapDays(iStart, iEnd, fest) {
    const fs = parseYMD(fest.start);
    if (!iStart || !fs) return null;
    const days = Math.max(1, Number(fest.days) || 1);
    let best = null;
    [-1, 0, 1].forEach(function (dy) {
      const s = Date.UTC(iStart.y + dy, fs.mo - 1, fs.d);
      const e = s + (days - 1) * 86400000;
      const a0 = iStart.t, a1 = (iEnd || iStart).t;
      const gap = a1 < s ? (s - a1) / 86400000 : e < a0 ? (a0 - e) / 86400000 : 0;
      if (best == null || gap < best) best = gap;
    });
    return best;
  }

  /**
   * Score one calibration row. Weights (additive, same family as scoreFestival):
   *  3 category · 2 genre · proximity (≤25mi 3 · ≤75mi 2 · ≤150mi 1; else same state 3 / same city 2 when no coords)
   *  date: typical weekend slot overlaps (±3d jitter) 2 · within 14d 1 · size band 1.
   */
  function scoreCalibrationRow(input, fest, ctx) {
    const reasons = [];
    let score = 0;
    const inType = norm(input.category ?? input.type);
    if (inType && fest.category && inType === norm(fest.category)) { score += 3; reasons.push("type_match"); }
    const inSub = norm(input.subcategory ?? input.subtype);
    if (inSub && fest.subcategory && inSub === norm(fest.subcategory)) { score += 2; reasons.push("subtype_match"); }

    let distance = null;
    const home = ctx && ctx.home;
    if (home && fest.lat != null && fest.lon != null) {
      distance = haversineMi(home.lat, home.lon, fest.lat, fest.lon);
      if (distance <= 25) { score += 3; reasons.push("within_25mi"); }
      else if (distance <= 75) { score += 2; reasons.push("within_75mi"); }
      else if (distance <= 150) { score += 1; reasons.push("within_150mi"); }
    }
    const inState = norm(input.state).toUpperCase();
    if (inState && inState === String(fest.state || "").toUpperCase()) { score += distance == null ? 3 : 1; reasons.push("same_state"); }
    const inCity = norm(input.city);
    if (inCity && inCity === norm(fest.city)) { score += 2; reasons.push("same_city"); }

    const gap = slotGapDays(parseYMD(input.start ?? input.start_date), parseYMD(input.end ?? input.end_date), fest);
    let slot = false;
    if (gap != null && gap <= 3) { score += 2; slot = true; reasons.push("typical_slot_clash"); }
    else if (gap != null && gap <= 14) { score += 1; slot = true; reasons.push("typical_slot_near"); }

    const att = input.attendance ?? input.size ?? input.N;
    if (fest.attendance != null ? sizeBandMatch(att, fest.attendance) : (fest.size_band && fest.size_band === bandOf(att))) {
      score += 1; reasons.push("size_band");
    }
    return { score, reasons, distance, slot };
  }

  /**
   * Merge calibration rows + festivals.json (deduped by name+city; calibration row wins), score, take top n.
   * Directory-only rows keep the original scorer; calibration rows use scoreCalibrationRow.
   */
  function topNMerged(input, festivals, cal, n) {
    n = n == null ? 8 : n;
    const calRows = (cal && cal.rows) || [];
    const seen = {};
    calRows.forEach(function (f) { seen[nameCityKey(f)] = true; });
    const dirOnly = (festivals || []).filter(function (f) { return !seen[nameCityKey(f)]; });
    const nowYear = (input && input.nowYear) || new Date().getUTCFullYear();
    const home = placeFor(cal, input.city, input.state);
    const out = [];
    calRows.forEach(function (fest) {
      const r = scoreCalibrationRow(input, fest, { home: home });
      if (r.score <= 0) return;
      const rr = r.reasons.slice();
      out.push({ fest: fest, festival: fest, score: r.score, reasons: rr, stale: false, staleLabel: null,
        slot: r.slot, slotLabel: r.slot ? "typical weekend slot — not a confirmed date" : null,
        distance_mi: r.distance == null ? null : Math.round(r.distance), source: "calibration" });
    });
    dirOnly.forEach(function (fest) {
      const r = scoreFestival(input, fest);
      if (r.score <= 0) return;
      const stale = isHistoricalYear(festYear(fest), nowYear);
      const reasons = r.reasons.slice();
      if (stale) reasons.push("directory match, dates may be stale");
      out.push({ fest: fest, festival: fest, score: r.score, reasons: reasons, stale: stale,
        staleLabel: stale ? "directory match, dates may be stale" : null, source: "directory" });
    });
    out.sort(function (a, b) {
      return b.score - a.score || (a.distance_mi == null ? 1e9 : a.distance_mi) - (b.distance_mi == null ? 1e9 : b.distance_mi) ||
        norm(a.fest.name).localeCompare(norm(b.fest.name));
    });
    // The directory repeats a festival once per listed edition: keep only the best-scoring row per name+city.
    const kept = {};
    const top = [];
    for (let i = 0; i < out.length && top.length < n; i++) {
      const k = nameCityKey(out[i].fest);
      if (kept[k]) continue;
      kept[k] = true;
      top.push(out[i]);
    }
    return { top: top, total: calRows.length + dirOnly.length, deduped: (festivals || []).length - dirOnly.length };
  }

  const api = { scoreFestival, topN, festYear, isHistoricalYear, buildCalibration, topNMerged, scoreCalibrationRow, haversineMi, bandOf, slotGapDays, placeFor };
  global.CompetitorScore = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof window !== "undefined" ? window : global);
