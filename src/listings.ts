// Bulk "claimable listing" events (public-info festival directory -> unpublished free-registration events on Odoo).
// Admin-only (Bearer ADMIN_TOKEN). Idempotent: the stable festival id is stored in the event's INTERNAL `note`
// ("PJ-LISTING-ID=PJL-00012;"), which is never rendered on the website. Private contact info goes in that same note.
// Events are ALWAYS created unpublished here; publishing is a separate, explicit step (not implemented in this route).
import type { Env } from "./env";
import { HttpError, clientIp } from "./http";
import { odoo, OdooError, type OdooClient } from "./odoo";
import { audit } from "./db";
import { parseEventDate } from "./time";

const TEMPLATE_ID = (env: Env) => Number(env.ODOO_TEMPLATE_EVENT_ID || 14);
export const LISTING_WEBSITE_ID = 1; // Patron Journey (patronjourney.com), company 1 — verified via /api/admin/odoo/probe
const MAX_BATCH = 3;                  // keeps each request well under Worker subrequest limits (~15 Odoo calls per event)
const CLAIM_URL = "https://www.pjrny.com/web/signup";
const REMOVAL_EMAIL = "message@pjrny.com";

export interface ListingContact { email?: string; name?: string; title?: string; phone?: string; type?: string }
export interface ListingInput {
  festival_id: string; name: string; type: string; type_label: string;
  city?: string; state?: string; state_name?: string; country?: string; timezone: string;
  start: string; end: string; // YYYY-MM-DD (local dates)
  website?: string; facebook?: string; instagram?: string; twitter?: string; youtube?: string; tiktok?: string;
  attendance?: number; thumb_key?: string; contacts?: ListingContact[]; private_note?: string;
}

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const m2o = (v: unknown): number | null => (Array.isArray(v) ? Number(v[0]) : typeof v === "number" ? v : null);
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function fmtDay(ymd: string) { const d = new Date(ymd + "T12:00:00Z"); return `${DOW[d.getUTCDay()]}, ${MON[d.getUTCMonth()]} ${d.getUTCDate()}`; }
function fmtRange(a: string, b: string) { return a === b ? `${fmtDay(a)}, ${a.slice(0, 4)}` : `${fmtDay(a)} – ${fmtDay(b)}, ${b.slice(0, 4)}`; }
function safeUrl(u?: string): string | null { try { if (!u) return null; const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.toString() : null; } catch { return null; } }

export function listingDescription(l: ListingInput): string {
  const where = [l.city, l.state_name || l.state || l.country].filter(Boolean).join(", ");
  const links: string[] = [];
  const site = safeUrl(l.website);
  if (site) links.push(`<a href="${esc(site)}" target="_blank" rel="nofollow noopener">Official website</a>`);
  for (const [label, u] of [["Facebook", l.facebook], ["Instagram", l.instagram], ["X / Twitter", l.twitter], ["YouTube", l.youtube], ["TikTok", l.tiktok]] as const) {
    const s = safeUrl(u); if (s) links.push(`<a href="${esc(s)}" target="_blank" rel="nofollow noopener">${label}</a>`);
  }
  return [
    `<section class="s_text_block pj-listing">`,
    `<p><strong>${esc(l.name)}</strong> is a ${esc(l.type_label.toLowerCase())} event${where ? ` in ${esc(where)}` : ""}.</p>`,
    `<p><strong>Expected dates:</strong> ${esc(fmtRange(l.start, l.end))}<br><em>Projected from earlier editions &mdash; not yet confirmed by the organizer. Times are placeholders.</em></p>`,
    l.attendance ? `<p><strong>Typical turnout:</strong> about ${Number(l.attendance).toLocaleString("en-US")} people (published estimate).</p>` : "",
    links.length ? `<p><strong>Find them online:</strong> ${links.join(" &middot; ")}</p>` : "",
    `<hr>`,
    `<p><strong>About this listing.</strong> Patron Journey created this free listing from public information so fans can find and RSVP to festivals in one place. Details have not been confirmed by the organizer.</p>`,
    `<p><strong>Organizing this event?</strong> <a href="${CLAIM_URL}">Claim this listing</a> to confirm the details, run free ticketing and own your attendee data. Want a listing changed or removed? Email <a href="mailto:${REMOVAL_EMAIL}">${REMOVAL_EMAIL}</a>.</p>`,
    `</section>`,
  ].join("\n");
}

function privateNote(l: ListingInput): string {
  const rows = (l.contacts ?? []).map((c) => `<li>${esc(c.email)}${c.name ? ` &mdash; ${esc(c.name)}` : ""}${c.title ? ` (${esc(c.title)})` : ""}${c.phone ? ` &middot; ${esc(c.phone)}` : ""}${c.type ? ` [${esc(c.type)}]` : ""}</li>`).join("");
  return `<p>PJ-LISTING-ID=${esc(l.festival_id)};</p><p><em>INTERNAL — claimable listing created from the public festival directory (2018 export, dates projected). Do not publish this note.</em></p>` +
    `<p>Source site: ${esc(l.website || "n/a")}</p>${rows ? `<p>Private contacts from source list:</p><ul>${rows}</ul>` : "<p>No contact emails on file.</p>"}${l.private_note ? `<p>${esc(l.private_note)}</p>` : ""}`;
}

function validate(l: ListingInput) {
  if (!/^PJL-\d{5}$/.test(l.festival_id ?? "")) throw new HttpError(400, "festival_id must look like PJL-00012", "invalid_input");
  if (!l.name || l.name.length > 200) throw new HttpError(400, `${l.festival_id}: name required (<=200)`, "invalid_input");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(l.start ?? "") || !/^\d{4}-\d{2}-\d{2}$/.test(l.end ?? "") || l.end < l.start) throw new HttpError(400, `${l.festival_id}: bad dates`, "invalid_input");
  if (!l.timezone) throw new HttpError(400, `${l.festival_id}: timezone required`, "invalid_input");
}

class Lookups {
  tags = new Map<string, number>(); country = new Map<string, number | null>(); state = new Map<string, number | null>();
  venue = new Map<string, number>(); thumb = new Map<string, number | null>(); tagCategory: number | null = null;
  constructor(public o: OdooClient, public env: Env) {}
  async tagId(name: string): Promise<number> {
    const k = name.toLowerCase(); const hit = this.tags.get(k); if (hit) return hit;
    const f = await this.o.call<any[]>("event.tag", "search_read", { domain: [["name", "=ilike", name]], fields: ["id"], limit: 1 });
    let id = f[0]?.id as number | undefined;
    if (!id) {
      if (this.tagCategory === null) {
        const t = await this.o.call<any[]>("event.tag", "search_read", { domain: [["name", "=ilike", "Festival"]], fields: ["category_id"], limit: 1 });
        this.tagCategory = m2o(t[0]?.category_id) ?? 1;
      }
      const r = await this.o.call<number[] | number>("event.tag", "create", { vals_list: [{ name, category_id: this.tagCategory }] });
      id = Array.isArray(r) ? r[0] : r;
    }
    this.tags.set(k, id!); return id!;
  }
  async countryId(code?: string) {
    if (!code) return null; if (this.country.has(code)) return this.country.get(code)!;
    const r = await this.o.call<any[]>("res.country", "search_read", { domain: [["code", "=", code]], fields: ["id"], limit: 1 });
    const id = r[0]?.id ?? null; this.country.set(code, id); return id as number | null;
  }
  async stateId(cid: number | null, st?: string) {
    if (!cid || !st) return null; const k = `${cid}:${st}`; if (this.state.has(k)) return this.state.get(k)!;
    const r = await this.o.call<any[]>("res.country.state", "search_read", { domain: [["country_id", "=", cid], ["code", "=", st]], fields: ["id"], limit: 1 });
    const id = r[0]?.id ?? null; this.state.set(k, id); return id as number | null;
  }
  /** City-level location partner, shared by every listing in that city. No street address is invented. */
  async venueId(l: ListingInput): Promise<number | null> {
    if (!l.city) return null;
    const ref = `PJL-CITY:${l.country || ""}:${l.state || ""}:${l.city.toLowerCase()}`.slice(0, 120);
    const hit = this.venue.get(ref); if (hit) return hit;
    const f = await this.o.call<any[]>("res.partner", "search_read", { domain: [["ref", "=", ref]], fields: ["id"], limit: 1, context: { active_test: false } });
    let id = f[0]?.id as number | undefined;
    if (!id) {
      const cid = await this.countryId(l.country); const sid = await this.stateId(cid, l.state);
      const vals: Record<string, unknown> = { name: `${l.city}, ${l.state || l.country || ""}`.replace(/, $/, ""), ref, type: "other", is_company: false, city: l.city, comment: "Auto-created city location for claimable festival listings (no street address)." };
      if (cid) vals.country_id = cid; if (sid) vals.state_id = sid;
      const r = await this.o.call<number[] | number>("res.partner", "create", { vals_list: [vals] });
      id = Array.isArray(r) ? r[0] : r;
    }
    this.venue.set(ref, id!); return id!;
  }
  /** Reusable public attachment per type x state thumbnail (uploaded once, reused by every event of that combo). */
  async thumbId(key: string | undefined, thumbs: Record<string, string>): Promise<number | null> {
    if (!key) return null; if (this.thumb.has(key)) return this.thumb.get(key)!;
    const name = `pj-listing-${key}.png`;
    const f = await this.o.call<any[]>("ir.attachment", "search_read", { domain: [["name", "=", name], ["public", "=", true]], fields: ["id"], limit: 1 });
    let id: number | null = f[0]?.id ?? null;
    if (!id && thumbs[key]) {
      const r = await this.o.call<number[] | number>("ir.attachment", "create", { vals_list: [{ name, raw: thumbs[key].replace(/^data:[^,]+,/, ""), mimetype: "image/png", public: true, res_model: "event.event", res_id: Number(this.env.ODOO_TEMPLATE_EVENT_ID || 14) }] });
      id = Array.isArray(r) ? r[0] : r;
    }
    this.thumb.set(key, id); return id;
  }
}

/** Exactly one free ticket, no auto-emails for unconfirmed listings, no template vendor booth. Idempotent. */
async function normalizeCopy(o: OdooClient, eventId: number) {
  {
    const tickets = await o.call<any[]>("event.event.ticket", "search_read", { domain: [["event_id", "=", eventId]], fields: ["id"], order: "id asc" });
    if (!tickets.length) throw new Error("template copy carried no ticket");
    await o.call("event.event.ticket", "write", { ids: [tickets[0].id], vals: { name: "Free Registration", description: "Free RSVP — shows the organizer there is demand.", price: 0, seats_limited: false, seats_max: 0 } });
    if (tickets.length > 1) await o.call("event.event.ticket", "unlink", { ids: tickets.slice(1).map((t) => t.id) });
    const mails = await o.call<any[]>("event.mail", "search_read", { domain: [["event_id", "=", eventId]], fields: ["id"] });
    if (mails.length) await o.call("event.mail", "unlink", { ids: mails.map((m) => m.id) });
    const booths = await o.call<any[]>("event.booth", "search_read", { domain: [["event_id", "=", eventId]], fields: ["id"] });
    if (booths.length) await o.call("event.booth", "unlink", { ids: booths.map((m) => m.id) });
  }
}

/** Archive (never delete) half-built listing copies. Only unpublished events named "... (copy)" or carrying the listing marker. */
export async function archiveListingOrphans(env: Env, req: Request, b: { event_ids?: number[] }) {
  const ids = (b.event_ids ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 23);
  if (!ids.length || ids.length > 50) throw new HttpError(400, "event_ids[] (1-50, ids > 23)", "invalid_input");
  const o = odoo(env); const done: number[] = [];
  const rows = await o.call<any[]>("event.event", "search_read", { domain: [["id", "in", ids]], fields: ["id", "name", "note", "website_published"], context: { active_test: false } });
  const ok = rows.filter((r) => !r.website_published && (/\(copy\)$/.test(r.name) || String(r.note || "").includes("PJ-LISTING-ID=")));
  if (ok.length) await o.call("event.event", "write", { ids: ok.map((r) => r.id), vals: { active: false, is_published: false, website_published: false } });
  for (const r of ok) { done.push(r.id); await audit(env, { action: "listing.orphan_archived", odooModel: "event.event", odooId: r.id, odooEventId: r.id, ip: clientIp(req) }); }
  return { ok: true, archived: done, skipped: ids.filter((i) => !done.includes(i)) };
}

export async function upsertListings(env: Env, req: Request, b: { records?: ListingInput[]; thumbs?: Record<string, string>; dry_run?: boolean; update?: boolean }) {
  const recs = b.records ?? [];
  if (!Array.isArray(recs) || !recs.length) throw new HttpError(400, "records[] required", "invalid_input");
  if (recs.length > MAX_BATCH) throw new HttpError(400, `max ${MAX_BATCH} records per request (rate limit)`, "invalid_input");
  const real = odoo(env); let calls = 0;
  const o: OdooClient = { keyName: real.keyName, call: (m: string, me: string, bd?: Record<string, unknown>) => { calls++; return real.call(m, me, bd) as any; } } as OdooClient;
  const L = new Lookups(o, env); const out: any[] = [];
  const tpl = TEMPLATE_ID(env);
  for (const l of recs) {
    validate(l);
    // Workers cap subrequests per invocation (50 on the free plan): never start a record that might not finish.
    if (calls > 22) { out.push({ festival_id: l.festival_id, status: "deferred", note: "subrequest budget; resend" }); continue; }
    let step = "lookup";
    try {
      const marker = `PJ-LISTING-ID=${l.festival_id};`;
      const ex = await o.call<any[]>("event.event", "search_read", { domain: [["note", "ilike", marker]], fields: ["id", "is_published", "website_published"], limit: 1, context: { active_test: false } });
      if (ex.length && !b.update) { out.push({ festival_id: l.festival_id, status: "exists", odoo_event_id: ex[0].id, published: !!ex[0].website_published }); continue; }
      if (b.dry_run) { out.push({ festival_id: l.festival_id, status: ex.length ? "would_update" : "would_create" }); continue; }

      step = "tags/venue/thumb"; const tz = l.timezone;
      const dateBegin = parseEventDate(`${l.start}T10:00`, tz, "start");
      const dateEnd = parseEventDate(`${l.end}T22:00`, tz, "end");
      const tagNames = ["Festival", l.type_label, ...(l.state_name || l.country ? [l.state_name || l.country!] : []), "Unclaimed Listing"];
      const tagIds: number[] = []; for (const t of tagNames) tagIds.push(await L.tagId(t));
      const venue = await L.venueId(l);
      const thumb = await L.thumbId(l.thumb_key, b.thumbs ?? {});
      const vals: Record<string, unknown> = {
        name: l.name, date_begin: dateBegin, date_end: dateEnd, date_tz: tz, website_id: LISTING_WEBSITE_ID, company_id: 1,
        stage_id: 3, seats_limited: false, seats_max: 0, subtitle: `Unclaimed listing${l.city ? ` · ${l.city}${l.state ? ", " + l.state : ""}` : ""}`.slice(0, 200),
        description: listingDescription(l), tag_ids: [[6, 0, tagIds]], note: privateNote(l), is_published: false, website_published: false,
      };
      if (venue) vals.address_id = venue;
      if (thumb) vals.cover_properties = JSON.stringify({ "background-image": `url('/web/image/${thumb}/pj-listing-${l.thumb_key}.png')`, "background_color_class": "o_cc o_cc5", "background_color_style": "", "opacity": "0", "resize_class": "o_record_has_cover o_half_screen_height", "text_align_class": "" });

      if (ex.length) {
        await o.call("event.event", "write", { ids: [ex[0].id], vals: (({ website_published, is_published, ...rest }) => rest)(vals as any) });
        await normalizeCopy(o, ex[0].id);
        out.push({ festival_id: l.festival_id, status: "updated", odoo_event_id: ex[0].id }); continue;
      }
      step = "copy"; const copied = await o.call<number[] | number>("event.event", "copy", { ids: [tpl], default: { name: l.name, website_published: false } });
      const eventId = Array.isArray(copied) ? copied[0] : copied;
      try {
        step = "write"; await o.call("event.event", "write", { ids: [eventId], vals: { note: vals.note, name: l.name } });
        await o.call("event.event", "write", { ids: [eventId], vals });
        step = "tickets";
        await normalizeCopy(o, eventId);
      } catch (e) {
        await o.call("event.event", "write", { ids: [eventId], vals: { active: false, is_published: false, website_published: false } }).catch(() => undefined);
        throw e;
      }
      await audit(env, { action: "listing.created", odooModel: "event.event", odooId: eventId, odooEventId: eventId, detail: { festival_id: l.festival_id, name: l.name, published: false }, ip: clientIp(req) });
      out.push({ festival_id: l.festival_id, status: "created", odoo_event_id: eventId, ticket_id: undefined, thumb_attachment_id: thumb, venue_partner_id: venue, published: false });
    } catch (e) {
      out.push({ festival_id: l.festival_id, status: "error", error: `[${step}] ` + (e instanceof Error ? e.message : String(e)).slice(0, 300), odoo_status: e instanceof OdooError ? e.status : undefined });
    }
  }
  return { ok: true, results: out };
}

// ---------------------------------------------------------------------------------------------
// Lean bulk path (≈0.2 Odoo calls/event): resolve shared lookups once, then create up to 10 events per request.
// ---------------------------------------------------------------------------------------------

/** Publish listing events (explicit step). Only events carrying the listing marker. */
export async function publishListings(env: Env, req: Request, b: { event_ids?: number[]; published?: boolean }) {
  const ids = (b.event_ids ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 23);
  if (!ids.length || ids.length > 50) throw new HttpError(400, "event_ids[] (1-50, ids > 23)", "invalid_input");
  const o = odoo(env); const pub = b.published !== false;
  const rows = await o.call<any[]>("event.event", "search_read", { domain: [["id", "in", ids], ["note", "ilike", "PJ-LISTING-ID="]], fields: ["id"], context: { active_test: false } });
  const okIds = rows.map((r) => r.id);
  if (okIds.length) await o.call("event.event", "write", { ids: okIds, vals: { website_published: pub } });
  await audit(env, { action: pub ? "listing.published" : "listing.unpublished", detail: { ids: okIds }, ip: clientIp(req) });
  return { ok: true, changed: okIds, skipped: ids.filter((i) => !okIds.includes(i)) };
}

/** Resolve tag / city-venue / thumbnail ids once so the bulk path needs no lookups. */
export async function resolveListingLookups(env: Env, req: Request, b: { tags?: string[]; venues?: { country?: string; state?: string; city: string }[]; thumbs?: Record<string, string> }) {
  const o = odoo(env); const L = new Lookups(o, env);
  const tags: Record<string, number> = {}; for (const t of (b.tags ?? []).slice(0, 40)) tags[t] = await L.tagId(t);
  const venues: Record<string, number> = {};
  const vs = (b.venues ?? []).slice(0, 60);
  const refOf = (v: any) => `PJL-CITY:${v.country || ""}:${v.state || ""}:${String(v.city).toLowerCase()}`.slice(0, 120);
  if (vs.length) {
    const have = await o.call<any[]>("res.partner", "search_read", { domain: [["ref", "in", vs.map(refOf)]], fields: ["id", "ref"], context: { active_test: false } });
    const m = new Map(have.map((h) => [h.ref, h.id as number]));
    const missing = vs.filter((v) => !m.has(refOf(v)));
    const toCreate: Record<string, unknown>[] = [];
    for (const v of missing) {
      const cid = await L.countryId(v.country); const sid = await L.stateId(cid, v.state);
      const vals: Record<string, unknown> = { name: `${v.city}, ${v.state || v.country || ""}`.replace(/, $/, ""), ref: refOf(v), type: "other", is_company: false, city: v.city, comment: "Auto-created city location for claimable festival listings (no street address)." };
      if (cid) vals.country_id = cid; if (sid) vals.state_id = sid; toCreate.push(vals);
    }
    if (toCreate.length) {
      const ids = await o.call<number[]>("res.partner", "create", { vals_list: toCreate });
      missing.forEach((v, i) => m.set(refOf(v), ids[i]));
    }
    for (const v of vs) venues[refOf(v)] = m.get(refOf(v))!;
  }
  const thumbs: Record<string, number | null> = {};
  for (const k of Object.keys(b.thumbs ?? {}).slice(0, 15)) thumbs[k] = await L.thumbId(k, b.thumbs!);
  return { ok: true, tags, venues, thumbs };
}

export interface BulkRecord extends ListingInput { tag_ids: number[]; venue_id: number | null; thumb_id: number | null }

/** Direct create (no Testival copy): 1 search + 1 create per request of <=10 events. Idempotent via the note marker. */
export async function bulkCreateListings(env: Env, req: Request, b: { records?: BulkRecord[]; publish?: boolean; ticket_product_id?: number }) {
  const recs = b.records ?? [];
  if (!recs.length || recs.length > 10) throw new HttpError(400, "records[] 1-10", "invalid_input");
  recs.forEach(validate);
  const o = odoo(env);
  const markers = recs.map((r) => `PJ-LISTING-ID=${r.festival_id};`);
  const domain: unknown[] = [];
  for (let i = 1; i < markers.length; i++) domain.push("|");
  for (const m of markers) domain.push(["note", "ilike", m]);
  const ex = await o.call<any[]>("event.event", "search_read", { domain, fields: ["id", "note"], context: { active_test: false } });
  const have = new Map<string, number>();
  for (const e of ex) { const mm = /PJ-LISTING-ID=(PJL-\d{5});/.exec(String(e.note || "")); if (mm) have.set(mm[1], e.id); }
  const todo = recs.filter((r) => !have.has(r.festival_id));
  const productId = Number(b.ticket_product_id || env.ODOO_TICKET_PRODUCT_ID || 36);
  const results: any[] = recs.filter((r) => have.has(r.festival_id)).map((r) => ({ festival_id: r.festival_id, status: "exists", odoo_event_id: have.get(r.festival_id) }));
  if (todo.length) {
    const vals_list = todo.map((l) => {
      const v: Record<string, unknown> = {
        name: l.name, date_begin: parseEventDate(`${l.start}T10:00`, l.timezone, "start"), date_end: parseEventDate(`${l.end}T22:00`, l.timezone, "end"), date_tz: l.timezone,
        website_id: LISTING_WEBSITE_ID, company_id: 1, stage_id: 3, seats_limited: false, seats_max: 0,
        subtitle: `Unclaimed listing${l.city ? ` · ${l.city}${l.state ? ", " + l.state : ""}` : ""}`.slice(0, 200),
        description: listingDescription(l), tag_ids: [[6, 0, l.tag_ids]], note: privateNote(l), website_published: !!b.publish,
        event_ticket_ids: [[0, 0, { name: "Free Registration", description: "Free RSVP — shows the organizer there is demand.", price: 0, seats_limited: false, seats_max: 0, product_id: productId }]],
        organizer_id: 1, user_id: 2, lang: "en_US", event_mail_ids: [[5, 0, 0]],
      };
      if (l.venue_id) v.address_id = l.venue_id;
      if (l.thumb_id) v.cover_properties = JSON.stringify({ "background-image": `url('/web/image/${l.thumb_id}/pj-listing-${l.thumb_key}.png')`, "background_color_class": "o_cc o_cc5", "background_color_style": "", "opacity": "0", "resize_class": "o_record_has_cover o_half_screen_height", "text_align_class": "" });
      return v;
    });
    const ids = await o.call<number[]>("event.event", "create", { vals_list });
    todo.forEach((r, i) => results.push({ festival_id: r.festival_id, status: "created", odoo_event_id: ids[i], published: !!b.publish }));
    await audit(env, { action: "listing.bulk_created", detail: { n: ids.length, first: ids[0], published: !!b.publish }, ip: clientIp(req) });
  }
  return { ok: true, results };
}

/** Remove auto-email schedulers from listing events (no reminders for unconfirmed dates). Idempotent. */
export async function stripListingMails(env: Env, req: Request, b: { event_ids?: number[] }) {
  const ids = (b.event_ids ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 23);
  if (!ids.length || ids.length > 200) throw new HttpError(400, "event_ids[] (1-200, ids > 23)", "invalid_input");
  const o = odoo(env);
  const ev = await o.call<any[]>("event.event", "search_read", { domain: [["id", "in", ids], ["note", "ilike", "PJ-LISTING-ID="]], fields: ["id"], context: { active_test: false } });
  const mails = ev.length ? await o.call<any[]>("event.mail", "search_read", { domain: [["event_id", "in", ev.map((e) => e.id)]], fields: ["id"] }) : [];
  if (mails.length) await o.call("event.mail", "unlink", { ids: mails.map((m) => m.id) });
  await audit(env, { action: "listing.mails_stripped", detail: { events: ev.length, mails: mails.length }, ip: clientIp(req) });
  return { ok: true, events: ev.length, mails_removed: mails.length };
}

// ---------------------------------------------------------------------------------------------
// Targeted edits of existing claimable listings (dates / public description / name / subtitle).
// Only events carrying the PJ-LISTING-ID marker on website 1; never touches note, publish state or blog.
// ---------------------------------------------------------------------------------------------
export async function editListings(env: Env, req: Request, b: { edits?: { event_id: number; vals: Record<string, unknown> }[] }) {
  const edits = b.edits ?? [];
  if (!Array.isArray(edits) || !edits.length || edits.length > 3) throw new HttpError(400, "edits[] (1-3)", "invalid_input");
  const ALLOWED = new Set(["name", "subtitle", "date_begin", "date_end", "date_tz", "description"]);
  const o = odoo(env); const out: any[] = [];
  for (const e of edits) {
    const id = Number(e?.event_id);
    const vals = e?.vals ?? {};
    if (!Number.isInteger(id) || id <= 23) throw new HttpError(400, "event_id must be an integer > 23", "invalid_input");
    const bad = Object.keys(vals).filter((k) => !ALLOWED.has(k));
    if (bad.length || !Object.keys(vals).length) throw new HttpError(400, `vals may only contain ${[...ALLOWED].join(", ")}`, "invalid_input");
    for (const k of ["date_begin", "date_end"]) if (k in vals && !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(String(vals[k]))) throw new HttpError(400, `${k} must be 'YYYY-MM-DD HH:MM:SS' (UTC)`, "invalid_input");
    const rows = await o.call<any[]>("event.event", "search_read", { domain: [["id", "=", id], ["note", "ilike", "PJ-LISTING-ID="], ["website_id", "=", LISTING_WEBSITE_ID]], fields: ["id", "name", "date_begin", "date_end"], context: { active_test: false } });
    if (!rows.length) { out.push({ event_id: id, status: "skipped", reason: "not a website-1 listing" }); continue; }
    await o.call("event.event", "write", { ids: [id], vals });
    await audit(env, { action: "listing.edited", odooModel: "event.event", odooId: id, odooEventId: id, detail: { fields: Object.keys(vals), before: { name: rows[0].name, date_begin: rows[0].date_begin, date_end: rows[0].date_end } }, ip: clientIp(req) });
    const after = (await o.call<any[]>("event.event", "read", { ids: [id], fields: ["id", "name", "subtitle", "date_begin", "date_end", "date_tz", "website_published", "website_url"] }))[0];
    out.push({ event_id: id, status: "updated", after });
  }
  return { ok: true, results: out };
}
