/**
 * Competitor panel — uses CompetitorScore.topN on festivals.json (fetch).
 * Never invents festivals.
 */
(function (global) {
  "use strict";

  function reasonLabel(r) {
    const map = {
      type_match: "same type",
      subtype_match: "same subtype",
      same_state: "same state",
      same_city: "same city",
      date_overlap_or_same_month: "date overlap / same month",
      size_band: "size band 0.5×–2× / same band",
      within_25mi: "within 25 mi",
      within_75mi: "within 75 mi",
      within_150mi: "within 150 mi",
      typical_slot_clash: "typical weekend slot overlaps yours (not a confirmed date)",
      typical_slot_near: "typical slot within 2 weeks of yours (not a confirmed date)",
    };
    return map[r] || r;
  }

  /**
   * @param {object} self - UI profile
   * @param {array} festivals
   */
  function match(self, festivals, calibration) {
    const list = Array.isArray(festivals) ? festivals : [];
    const calRows = calibration && Array.isArray(calibration.rows) ? calibration.rows : [];
    if (!list.length && !calRows.length) {
      return {
        matches: [],
        empty: true,
        message:
          "No competitor festivals loaded yet. Serve the app statically and ensure festivals.json is present (26,780 events).",
      };
    }

    const input = {
      category: self.category || self.type,
      type: self.type || self.category,
      subcategory: self.subcategory || self.subtype,
      subtype: self.subtype || self.subcategory,
      state: self.state,
      city: self.city,
      start: self.start || self.start_date,
      end: self.end || self.end_date,
      start_date: self.start_date || self.start,
      end_date: self.end_date || self.end,
      attendance: self.attendance || self.N || self.size,
      N: self.N || self.attendance,
      nowYear: new Date().getUTCFullYear(),
    };

    const scorer = global.CompetitorScore;
    if (!scorer || typeof scorer.topN !== "function") {
      return {
        matches: [],
        empty: false,
        message: "CompetitorScore not loaded.",
      };
    }

    // Score all; take top 8 with score > 0 (calibration rows + festivals.json, deduped by name+city)
    let ranked, totalPool = list.length, deduped = 0;
    if (calRows.length && typeof scorer.topNMerged === "function") {
      const mm = scorer.topNMerged(input, list, calibration, 8);
      ranked = mm.top;
      totalPool = mm.total;
      deduped = mm.deduped;
    } else {
      ranked = scorer.topN(input, list, 8).filter(function (x) {
        return x.score > 0;
      });
    }

    const matches = ranked.map(function (m) {
      return {
        festival: m.fest || m.festival,
        score: m.score,
        reasons: (m.reasons || [])
          .filter(function (r) {
            return r !== "directory match, dates may be stale";
          })
          .map(reasonLabel),
        distance_mi: m.distance_mi == null ? null : m.distance_mi,
        source: m.source || "directory",
        slotLabel: m.slotLabel || null,
        stale: !!m.stale,
        staleLabel: m.staleLabel || (m.stale ? "directory match, dates may be stale" : null),
      };
    });

    return {
      matches: matches,
      empty: false,
      total: totalPool,
      calibration_rows: calRows.length,
      deduped: deduped,
      message:
        matches.length === 0
          ? "No scored matches among " + totalPool.toLocaleString() + " festivals."
          : "Top " +
            matches.length +
            " of " +
            totalPool.toLocaleString() +
            " festivals" + (calRows.length ? " (" + calRows.length.toLocaleString() + " calibration-file listings + directory, deduped by name+city; calibration dates are a typical weekend slot, not confirmed)" : " (directory)") + ".",
    };
  }

  global.Competitors = { match };
})(typeof window !== "undefined" ? window : global);
