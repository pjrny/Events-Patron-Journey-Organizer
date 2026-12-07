/**
 * RFID / Cashless (Basic Scenario) — optional add-on estimate.
 * Unit prices (row 5) AND cost formulas (row 6) from Tool Basic Scenario Calculator:
 *   AT6 ticketing   = E6*M5                 (N × 1.49)
 *   AU6 scanners    = N6*N5*G6              (qty × 125 × show days)
 *   AV6 registration= O6*P5*G6              (qty × 75 × show days)   ← input col O
 *   AW6 POS         = P6*Q5*G6              (qty × 85 × show days)   ← input col P
 *   AX6 platform    = R5                    (1450 flat)
 *   AY6 activation  = S5*E6                 (0.48 × N)
 *   AZ6 shipping    = T5*U6                 (600 × travelers)
 *   BA6 labor trav. = U6*U5*H6              (travelers × 600 × active days)
 *   BB6 labor local = V5*V6*H6              (450 × locals × active days)
 *   BC6 per diem    = W5*U6, W5=500+55*H6   ((500+55×active days) × travelers)
 *   BD6 consumables = E6*X5                 (N × 0.45)
 *   BE6 mail        = K6*Y5                 (orders × 7.02)
 *   AQ6 = SUM(AT6:BE6). Truss O5 ($20) is not used by any formula → dropped.
 * NOT Master Budget. Additive to live forecast opex when enabled; off by default.
 */
(function (global) {
  "use strict";

  function num(v, fallback) {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }

  // Sheet example (row 6) — station/order ratios scale with N
  const EX = { N: 8000, scanners: 10, registration: 14, pos: 30, orders: 250, travelers: 3, locals: 2, show_days: 2, active_offset: 2 };

  function defaultCatalog() {
    const baked =
      (typeof global !== "undefined" && global.RFID_MODEL) ||
      (typeof window !== "undefined" && window.RFID_MODEL) ||
      null;
    if (baked && Array.isArray(baked.catalog)) return baked;
    return null;
  }

  function scaled(N, perEx) {
    if (!(N > 0)) return 0;
    return Math.max(1, Math.ceil((N * perEx) / EX.N - 1e-9));
  }

  /** Day / crew inputs. active_days default = show_days + 2 (sheet example G6=2 → H6=4). */
  function resolveDays(opts) {
    opts = opts || {};
    const show_days = Math.max(1, num(opts.show_days, EX.show_days));
    const active_days = Math.max(show_days, num(opts.active_days, show_days + EX.active_offset));
    const travelers = Math.max(0, num(opts.travelers, EX.travelers));
    const locals = Math.max(0, num(opts.locals, EX.locals));
    return { show_days, active_days, travelers, locals };
  }

  function defaultQtys(N, days) {
    N = Math.max(0, num(N, 0));
    days = days || resolveDays({});
    return {
      ticketing_fee: N,
      scanner: scaled(N, EX.scanners),
      registration_kiosk: scaled(N, EX.registration),
      pos: scaled(N, EX.pos),
      platform_fee: 1,
      activation_fee: N,
      shipping_service: days.travelers,
      labor_traveling: days.travelers,
      labor_local: days.locals,
      travel_perdiem: days.travelers,
      rfid_consumable: N,
      mail_fulfill: N > 0 ? scaled(N, EX.orders) : 0,
    };
  }

  function multiplierFor(item, days) {
    if (item.multiplier === "show_days") return days.show_days;
    if (item.multiplier === "active_days") return days.active_days;
    return 1;
  }

  function unitPriceFor(item, days) {
    if (item.id === "travel_perdiem" && (item.unit_price == null || item.unit_price_formula)) {
      return 500 + 55 * days.active_days; // W5 = 500+(55*H6)
    }
    return num(item.unit_price, 0);
  }

  /**
   * computeRfidEstimate({ N, enabled, qtyOverrides, show_days, active_days, travelers, locals, orders, catalog })
   */
  function computeRfidEstimate(opts) {
    opts = opts || {};
    const enabled = !!opts.enabled;
    const N = num(opts.N, 0);
    const model = opts.catalog || defaultCatalog();
    const catalog = (model && model.catalog) || [];
    const overrides = opts.qtyOverrides || {};

    const cps = (model && model.consumer_passthrough) || {};
    const amt = (k, d) => num(cps[k] && cps[k].amount != null ? cps[k].amount : cps[k], d);
    const consumer_passthrough = {
      ticket_fee_consumer: amt("ticket_fee_consumer", 7.0),
      fulfill_fee_consumer: amt("fulfill_fee_consumer", 4.99),
      wristband_swap_consumer: amt("wristband_swap_consumer", 0),
      note: "Consumer-paid fees — NOT promoter opex; pass-through info only.",
    };

    if (!enabled) {
      return {
        enabled: false,
        lines: [],
        subtotal: 0,
        consumer_passthrough: consumer_passthrough,
        assumption_note: null,
        bucket_label: "RFID / Cashless (Basic Scenario)",
      };
    }

    // Legacy override: labor_traveling qty == number of travelers
    const travOverride = overrides.labor_traveling;
    const days = resolveDays({
      show_days: opts.show_days,
      active_days: opts.active_days,
      travelers: travOverride !== "" && travOverride != null && Number.isFinite(Number(travOverride)) ? Number(travOverride) : opts.travelers,
      locals: opts.locals,
    });
    const qty = defaultQtys(N, days);
    if (opts.orders != null && Number.isFinite(Number(opts.orders))) qty.mail_fulfill = Math.max(0, Number(opts.orders));
    Object.keys(overrides).forEach(function (k) {
      if (overrides[k] === "" || overrides[k] == null) return;
      const v = Number(overrides[k]);
      if (Number.isFinite(v) && v >= 0) qty[k] = v;
    });
    // travelers drive shipping + per diem unless those are overridden explicitly
    ["shipping_service", "travel_perdiem"].forEach(function (k) {
      if (!Object.prototype.hasOwnProperty.call(overrides, k)) qty[k] = days.travelers;
    });

    const lines = catalog
      .filter(function (item) { return item.id !== "truss"; })
      .map(function (item) {
        const q = num(qty[item.id], 0);
        const up = unitPriceFor(item, days);
        const mult = multiplierFor(item, days);
        const extended = Math.round(up * q * mult * 100) / 100;
        return {
          id: item.id,
          label: item.label,
          unit_price: up,
          qty: q,
          multiplier: mult,
          multiplier_label: item.multiplier && item.multiplier !== "1" ? item.multiplier.replace("_", " ") : "",
          unit: item.unit,
          extended: extended,
          sheet: item.sheet || "",
          qty_rule: item.qty_rule || "",
        };
      });

    const subtotal = Math.round(lines.reduce(function (s, l) { return s + l.extended; }, 0) * 100) / 100;
    const orders = num(qty.mail_fulfill, 0);
    const consumer_fees_total =
      orders * consumer_passthrough.ticket_fee_consumer + // BG6 = K6*AD6
      N * consumer_passthrough.fulfill_fee_consumer + // BH6 = AE6*E6
      N * consumer_passthrough.wristband_swap_consumer; // BI6 = AF6*E6

    return {
      enabled: true,
      lines: lines,
      subtotal: subtotal,
      days: days,
      consumer_passthrough: consumer_passthrough,
      consumer_fees_total: Math.round(consumer_fees_total * 100) / 100,
      est_cash_cost: Math.round((subtotal - consumer_fees_total) * 100) / 100, // AR6 = AQ6 − SUM(BG6:BI6)
      assumption_note:
        "Formulas from Basic Scenario Calculator row 6. Default qtys scale the sheet example (N=8000: 10 scanners, 14 registration, 30 POS, 250 mail orders; 3 travelers, 2 locals; active days = show days + 2). ASSUMPTION: linear scaling with N — edit any qty.",
      bucket_label: (model && model.label) || "RFID / Cashless (Basic Scenario)",
      source_note: (model && model.source_note) || "Basic Scenario Calculator — not Master Budget.",
    };
  }

  global.RfidAddon = {
    computeRfidEstimate: computeRfidEstimate,
    defaultQtys: defaultQtys,
    resolveDays: resolveDays,
    defaultCatalog: defaultCatalog,
    SHEET_EXAMPLE: EX,
  };
})(typeof window !== "undefined" ? window : global);
