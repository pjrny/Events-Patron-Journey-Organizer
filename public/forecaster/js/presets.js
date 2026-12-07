/**
 * Simulator presets — two independent selectors that combine:
 *   event type:    multiday_camping (default = Master Budget) | city | homegrown | remote_city
 *   lineup status: zero (0% booked, default) | half (50% known) | full (100% known)
 * resolve() turns a choice into an engine patch (options.preset), option overrides,
 * Monte Carlo knobs and assumption-ledger rows. Values come from presets_model.json;
 * anything not from the Master Budget is labelled ASSUMPTION there.
 */
(function (global) {
  "use strict";

  function num(v, fallback) {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }

  function presetsModel(pm) {
    return pm || global.PRESETS_MODEL || (typeof window !== "undefined" && window.PRESETS_MODEL) || null;
  }

  /** Parse "Name, 25000" lines (or [{name, fee}]) → [{name, fee}] */
  function parseActs(input) {
    if (Array.isArray(input)) {
      return input
        .map((a) => ({ name: String((a && a.name) || "").trim(), fee: Math.max(0, num(a && a.fee, 0)) }))
        .filter((a) => a.name || a.fee > 0);
    }
    return String(input || "")
      .split(/\n+/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const m = line.match(/^(.*?)[,;\t|]\s*\$?\s*([\d,]+(?:\.\d+)?)\s*[kK]?\s*$/);
        if (!m) return { name: line, fee: 0 };
        let fee = Number(m[2].replace(/,/g, ""));
        if (/[kK]\s*$/.test(line)) fee *= 1000;
        return { name: m[1].trim(), fee: Number.isFinite(fee) ? fee : 0 };
      });
  }

  /**
   * resolve({ event_type, lineup_status, acts }, budgetModel, presetsModel)
   * → { event_type, lineup_status, patch, options, mc:{talent_sigma, attn_spread}, suggest, ledger, talent, warnings }
   */
  function resolve(choice, budgetModel, pm) {
    pm = presetsModel(pm);
    choice = choice || {};
    const warnings = [];
    if (!pm) return { patch: null, options: {}, mc: {}, suggest: {}, ledger: [], warnings: ["PRESETS_MODEL missing"] };
    const etId = pm.event_types[choice.event_type] ? choice.event_type : pm.default.event_type;
    const lsId = pm.lineup_statuses[choice.lineup_status] ? choice.lineup_status : pm.default.lineup_status;
    const et = pm.event_types[etId];
    const ls = pm.lineup_statuses[lsId];

    const patch = { dept_mult: {}, line_mult: {}, line_rate: {}, line_per_head: {}, adders: [], ancillary_mult: {} };
    const options = {};
    let attnSpread = 1;
    const ledger = [];
    (et.patches || []).forEach((p) => {
      switch (p.op) {
        case "dept_mult":
          patch.dept_mult[p.dept] = num(patch.dept_mult[p.dept], 1) * p.value;
          break;
        case "line_mult":
          patch.line_mult[p.line] = num(patch.line_mult[p.line], 1) * p.value;
          break;
        case "line_rate":
          patch.line_rate[p.line] = p.value;
          break;
        case "line_per_head":
          patch.line_per_head[p.line] = p.value;
          break;
        case "adder":
          patch.adders.push({ dept: p.dept, id: p.id, label: p.label, per_head: p.per_head });
          break;
        case "ancillary_mult":
          patch.ancillary_mult[p.anc] = p.value;
          break;
        case "option":
          options[p.key] = p.value;
          break;
        case "mc":
          if (p.key === "attn_spread") attnSpread *= p.value;
          break;
        default:
          warnings.push("Unknown preset op " + p.op);
      }
      ledger.push({ label: et.short + ": " + (p.label || p.line || p.dept || p.anc || p.key || p.id), detail: p.why, basis: p.basis, source: "preset" });
    });
    (et.ledger || []).forEach((r) => ledger.push(Object.assign({ source: "preset" }, r)));
    // Calibrated defaults (v1.6): one ledger row per CHANGED value, source = the calibration file + n.
    (et.calibration || []).forEach((c) => {
      if (!c.applied) return;
      ledger.push({
        label: et.short + ": default " + c.key + " " + c.old + " → " + c.new,
        detail: c.why + " Sample P10/P50/P90 = " + [c.p10, c.p50, c.p90].map((v) => Number(v).toLocaleString("en-US")).join(" / ") + ".",
        basis: "ASSUMPTION",
        source: c.source,
      });
    });

    // ---- Lineup status → talent amount + MC talent σ ----
    const talentLine =
      budgetModel &&
      (budgetModel.departments.find((d) => d.id === "talent") || { lines: [] }).lines.find((l) => l.cell === "C48");
    const budgetC48 = num(talentLine && talentLine.amount, 450000);
    const budget = budgetC48 * num(patch.line_mult.lineup_artists_music, 1);
    const acts = parseActs(choice.acts);
    const fees = acts.reduce((s, a) => s + a.fee, 0);
    const sigU = num(ls.talent_sigma_unbooked, 0.22);
    const sigK = num(ls.talent_sigma_known, 0.05);
    let talentAmount = budget;
    let talentKnown = 0;
    let sigma = sigU;
    if (lsId === "half") {
      const open = (1 - num(ls.known_share, 0.5)) * budget;
      if (fees > 0) {
        talentAmount = fees + open;
        talentKnown = fees;
        sigma = (sigU * open + sigK * fees) / talentAmount;
      } else {
        sigma = sigU * 0.5 + sigK * 0.5;
        warnings.push("50% known but no artist fees entered — using full talent budget.");
      }
    } else if (lsId === "full") {
      sigma = sigK;
      if (fees > 0) {
        talentAmount = fees;
        talentKnown = fees;
      } else {
        warnings.push("100% known but no artist fees entered — using talent budget C48.");
      }
    }
    if (talentKnown > 0) {
      patch.talent_amount = talentAmount;
      patch.talent_known = talentKnown;
    }
    const z = 1.2816; // P10/P90 of the lognormal talent band
    const talent = {
      budget_c48: budgetC48,
      budget: budget,
      known_fees: fees,
      acts_count: acts.length,
      amount: talentAmount,
      sigma: sigma,
      band_p10: talentAmount * Math.exp(-z * sigma),
      band_p90: talentAmount * Math.exp(z * sigma),
    };
    (ls.ledger || []).forEach((r) => ledger.push(Object.assign({ source: "preset" }, r)));
    ledger.push({
      label: ls.short + ": talent band",
      detail:
        "$" + Math.round(talent.band_p10).toLocaleString("en-US") + "–$" + Math.round(talent.band_p90).toLocaleString("en-US") +
        " (P10–P90, σ " + sigma.toFixed(3) + (fees > 0 ? "; entered fees $" + Math.round(fees).toLocaleString("en-US") : "") + ")",
      basis: "ASSUMPTION",
      source: "preset",
    });

    const emptyPatch =
      !Object.keys(patch.dept_mult).length && !Object.keys(patch.line_mult).length &&
      !Object.keys(patch.line_rate).length && !Object.keys(patch.line_per_head).length &&
      !patch.adders.length && !Object.keys(patch.ancillary_mult).length && patch.talent_amount == null;

    return {
      event_type: etId,
      lineup_status: lsId,
      is_default: etId === pm.default.event_type && lsId === pm.default.lineup_status,
      patch: emptyPatch ? null : patch,
      options: options,
      mc: { talent_sigma: sigma, attn_spread: attnSpread * num(ls.attn_spread, 1) },
      suggest: Object.assign({}, et.suggest || {}),
      ledger: ledger,
      talent: talent,
      acts: acts,
      warnings: warnings,
      labels: { event_type: et.label, lineup_status: ls.label },
    };
  }

  /** Merge a resolved preset into engine options (does not touch N unless asked). */
  function applyToOptions(baseOptions, resolved) {
    const o = Object.assign({}, baseOptions || {});
    if (!resolved) return o;
    o.preset = resolved.patch || null;
    if (resolved.options.p_camp != null) o.p_camp = resolved.options.p_camp;
    if (resolved.options.camp_fee != null) o.camp_fee = resolved.options.camp_fee;
    if (resolved.options.wizard_camping != null) {
      o.wizard = Object.assign({}, o.wizard || {}, { camping: resolved.options.wizard_camping ? "on" : false });
    }
    o.mc_talent_sigma = resolved.mc.talent_sigma;
    o.mc_attn_spread = resolved.mc.attn_spread;
    return o;
  }

  function list(pm) {
    pm = presetsModel(pm);
    if (!pm) return { event_types: [], lineup_statuses: [] };
    return {
      event_types: Object.keys(pm.event_types).map((k) => ({ id: k, label: pm.event_types[k].label, description: pm.event_types[k].description })),
      lineup_statuses: Object.keys(pm.lineup_statuses).map((k) => ({ id: k, label: pm.lineup_statuses[k].label })),
      default: pm.default,
    };
  }

  global.Presets = { resolve, applyToOptions, parseActs, list };
})(typeof window !== "undefined" ? window : global);
