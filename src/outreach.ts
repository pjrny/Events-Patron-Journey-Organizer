// Outreach mailings (Odoo Email Marketing) — tightly scoped, admin-only (Bearer ADMIN_TOKEN).
//
// What this can do, and nothing else:
//   POST /api/admin/outreach/create-drafts  one mailing.list + contacts + DRAFT mailing.mailing per festival (idempotent)
//   POST /api/admin/outreach/test-send      Odoo "Send Test" wizard for ONE draft mailing, only to an allow-listed address
//   POST /api/admin/outreach/blacklist      add addresses (unsubscribe replies, hard bounces) to Odoo mail.blacklist (add-only)
//   POST /api/admin/outreach/send           action_launch for ONLY the mailing ids passed, after hard safety checks
//
// Guard rails (enforced here, not just by convention):
//   * From / Reply-To are fixed constants; a request cannot choose another sender.
//   * Only mailings in the campaign whose name starts with "PJ " are touched; only state=draft can be tested/sent.
//   * Test sends go only to TEST_RECIPIENTS.
//   * Real send needs confirm:"SEND", <= MAX_SEND_IDS ids, <= MAX_RECIPIENTS per mailing, a body with no template
//     placeholders, valid recipient syntax, and an unsubscribe link in the body.
//   * Mailings are always created in state draft with schedule_type=now (never scheduled/launched by create).
import type { Env } from "./env";
import { HttpError, clientIp } from "./http";
import { odoo, type OdooClient } from "./odoo";
import { audit } from "./db";

export const OUTREACH_FROM = "Oscar Voigt <oscar@pjrny.com>";
export const OUTREACH_REPLY_TO = "oscar@pjrny.com";
const TEST_RECIPIENTS = new Set(["message@pjrny.com", "oscar@pjrny.com"]);
const CAMPAIGN_PREFIX = "PJ ";
const MAX_MAILINGS_PER_CREATE = 4; // keeps each request under the Worker subrequest limit
const MAX_CONTACTS_PER_MAILING = 10;
const MAX_SEND_IDS = 3; // Worker subrequest cap: ~12 Odoo calls per id
const MAX_RECIPIENTS = 10;
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
const backendUrl = (id: number) => `https://patronjourney.odoo.com/odoo/action-mass_mailing.mailing_mailing_action_mail/${id}`;
const m2o = (v: unknown): number | null => (Array.isArray(v) ? Number(v[0]) : typeof v === "number" ? v : null);

export interface OutreachContact { name?: string; email: string; company_name?: string }
export interface OutreachMailing {
  festival: string; list_name: string; subject: string; preview?: string; body_html: string; contacts: OutreachContact[];
}

function bodyChecks(html: string) {
  if (/\{\{|\}\}|t-out=|t-esc=|POSTAL_|CAN-SPAM|LINKEDIN_URL/i.test(html)) throw new HttpError(400, "Body contains an unresolved placeholder or template expression", "invalid_input");
  // Odoo's generic /unsubscribe_from_list link is NOT substituted on this database (it lands on a login page), so the body must carry the mailto opt-out.
  if (!/mailto:oscar@pjrny\.com\?subject=unsubscribe/i.test(html)) throw new HttpError(400, "Body must contain a mailto:oscar@pjrny.com?subject=unsubscribe opt-out link", "invalid_input");
  if (html.length > 200_000) throw new HttpError(400, "Body too large", "invalid_input");
}

async function modelId(o: OdooClient, model: string): Promise<number> {
  const r = await o.call<any[]>("ir.model", "search_read", { domain: [["model", "=", model]], fields: ["id"], limit: 1 });
  if (!r[0]) throw new HttpError(500, `ir.model ${model} not found`, "odoo_missing");
  return r[0].id;
}

export async function createDrafts(env: Env, req: Request, b: any) {
  const o = odoo(env);
  const campaignName = String(b?.campaign ?? "");
  if (!campaignName.startsWith(CAMPAIGN_PREFIX)) throw new HttpError(400, `campaign must start with "${CAMPAIGN_PREFIX}"`, "invalid_input");
  const items: OutreachMailing[] = b?.mailings;
  if (!Array.isArray(items) || !items.length || items.length > MAX_MAILINGS_PER_CREATE) throw new HttpError(400, `mailings: 1..${MAX_MAILINGS_PER_CREATE} required`, "invalid_input");
  for (const m of items) {
    if (!m.festival || !m.list_name?.startsWith(CAMPAIGN_PREFIX) || !m.subject || !m.body_html) throw new HttpError(400, "each mailing needs festival, list_name (PJ …), subject, body_html", "invalid_input");
    if (!Array.isArray(m.contacts) || !m.contacts.length || m.contacts.length > MAX_CONTACTS_PER_MAILING) throw new HttpError(400, `contacts: 1..${MAX_CONTACTS_PER_MAILING} per mailing`, "invalid_input");
    for (const c of m.contacts) if (!EMAIL_RE.test(String(c.email ?? "").trim())) throw new HttpError(400, `Invalid email for ${m.festival}: ${c.email}`, "invalid_input");
    if (/\{\{|t-out=|t-esc=/.test(m.subject)) throw new HttpError(400, "Subject must be literal text", "invalid_input");
    bodyChecks(m.body_html);
  }

  // utm campaign groups the day's mailings (also what Odoo's click/open reports roll up under)
  let camp = await o.call<any[]>("utm.campaign", "search_read", { domain: [["name", "=", campaignName]], fields: ["id"], limit: 1 });
  let campaignId: number;
  if (camp[0]) campaignId = camp[0].id;
  else campaignId = (await o.call<number[]>("utm.campaign", "create", { vals_list: [{ name: campaignName }] }))[0];
  const listModelId = await modelId(o, "mailing.list");

  const out: any[] = [];
  for (const m of items) {
    // list
    const lname = m.list_name.trim();
    const ls = await o.call<any[]>("mailing.list", "search_read", { domain: [["name", "=", lname]], fields: ["id"], limit: 1 });
    const listId = ls[0]?.id ?? (await o.call<number[]>("mailing.list", "create", { vals_list: [{ name: lname, is_public: false }] }))[0];
    // contacts (reuse by email, add to list)
    const contactIds: number[] = [];
    for (const c of m.contacts) {
      const email = c.email.trim().toLowerCase();
      const ex = await o.call<any[]>("mailing.contact", "search_read", { domain: [["email", "=ilike", email]], fields: ["id", "list_ids"], limit: 1, context: { active_test: false } });
      let id: number;
      if (ex[0]) {
        id = ex[0].id;
        if (!(ex[0].list_ids ?? []).includes(listId)) await o.call("mailing.contact", "write", { ids: [id], vals: { list_ids: [[4, listId]] } });
      } else {
        id = (await o.call<number[]>("mailing.contact", "create", { vals_list: [{ name: (c.name || m.festival).slice(0, 120), email, company_name: (c.company_name || m.festival).slice(0, 120), list_ids: [[6, 0, [listId]]] }] }))[0];
      }
      contactIds.push(id);
    }
    // mailing — always draft
    const vals: Record<string, unknown> = {
      subject: m.subject, preview: m.preview ?? "", body_arch: m.body_html, body_html: m.body_html,
      email_from: OUTREACH_FROM, reply_to_mode: "new", reply_to: OUTREACH_REPLY_TO,
      mailing_type: "mail", mailing_model_id: listModelId, contact_list_ids: [[6, 0, [listId]]],
      schedule_type: "now", keep_archives: true, use_exclusion_list: true, campaign_id: campaignId,
      // Odoo defaults mass mailings to the dedicated Mailjet server (from_filter patronjourney.com), which rejects/blocks oscar@pjrny.com.
      // False = let Odoo pick by From address (pjrny.com has Odoo SPF + DKIM).
      mail_server_id: false,
    };
    const exm = await o.call<any[]>("mailing.mailing", "search_read", { domain: [["campaign_id", "=", campaignId], ["contact_list_ids", "in", [listId]]], fields: ["id", "state"], limit: 1, context: { active_test: false } });
    let mailingId: number, reused = false;
    if (exm[0]) {
      if (exm[0].state !== "draft") throw new HttpError(409, `Mailing ${exm[0].id} for ${m.festival} is ${exm[0].state}, not draft; refusing to modify`, "not_draft");
      mailingId = exm[0].id; reused = true;
      await o.call("mailing.mailing", "write", { ids: [mailingId], vals });
    } else {
      mailingId = (await o.call<number[]>("mailing.mailing", "create", { vals_list: [{ ...vals, state: "draft" }] }))[0];
    }
    const chk = await o.call<any[]>("mailing.mailing", "read", { ids: [mailingId], fields: ["state", "email_from", "reply_to", "schedule_type", "subject", "contact_list_ids", "mail_server_id"] });
    out.push({ festival: m.festival, mailing_id: mailingId, list_id: listId, contact_ids: contactIds, reused, state: chk[0].state, email_from: chk[0].email_from, reply_to: chk[0].reply_to, schedule_type: chk[0].schedule_type, mail_server_id: chk[0].mail_server_id, backend_url: backendUrl(mailingId) });
  }
  await audit(env, { action: "outreach.drafts_created", odooModel: "mailing.mailing", detail: { campaign: campaignName, campaign_id: campaignId, mailings: out.map((x) => ({ id: x.mailing_id, list: x.list_id, festival: x.festival })) }, ip: clientIp(req) });
  return { ok: true, campaign_id: campaignId, mailings: out };
}

async function loadDraft(o: OdooClient, id: number) {
  const r = await o.call<any[]>("mailing.mailing", "read", { ids: [id], fields: ["state", "email_from", "reply_to", "reply_to_mode", "subject", "body_html", "contact_list_ids", "campaign_id", "mailing_model_id", "schedule_type"] });
  const m = r[0];
  if (!m) throw new HttpError(404, `mailing ${id} not found`, "not_found");
  const camp = m2o(m.campaign_id);
  const cn = camp ? (await o.call<any[]>("utm.campaign", "read", { ids: [camp], fields: ["name"] }))[0]?.name : "";
  if (!String(cn).startsWith(CAMPAIGN_PREFIX)) throw new HttpError(403, `mailing ${id} is not in a "${CAMPAIGN_PREFIX}…" campaign`, "forbidden");
  if (m.email_from !== OUTREACH_FROM || m.reply_to !== OUTREACH_REPLY_TO || m.reply_to_mode !== "new") throw new HttpError(409, `mailing ${id} has unexpected From/Reply-To`, "unexpected_sender");
  return { m, campaign: cn as string };
}

export async function testSend(env: Env, req: Request, b: any) {
  const o = odoo(env);
  const id = Number(b?.mailing_id);
  const to = String(b?.to ?? "").trim().toLowerCase();
  if (!Number.isInteger(id)) throw new HttpError(400, "mailing_id required", "invalid_input");
  if (!TEST_RECIPIENTS.has(to)) throw new HttpError(403, `test address must be one of: ${[...TEST_RECIPIENTS].join(", ")}`, "forbidden");
  const { m } = await loadDraft(o, id);
  if (m.state !== "draft") throw new HttpError(409, `mailing ${id} is ${m.state}; tests only run on drafts`, "not_draft");
  const wiz = (await o.call<number[]>("mailing.mailing.test", "create", { vals_list: [{ email_to: to, mass_mailing_id: id }] }))[0];
  let method = "send_mail_test";
  try {
    await o.call("mailing.mailing.test", method, { ids: [wiz] });
  } catch (e: any) {
    if (!/does not exist|no attribute|has no method|not found/i.test(String(e?.message))) throw e;
    method = "action_send_mail";
    await o.call("mailing.mailing.test", method, { ids: [wiz] });
  }
  await audit(env, { action: "outreach.test_sent", odooModel: "mailing.mailing", odooId: id, detail: { to, wizard: wiz, method }, ip: clientIp(req) });
  return { ok: true, mailing_id: id, to, wizard_id: wiz, method };
}

export async function sendNow(env: Env, req: Request, b: any) {
  const o = odoo(env);
  if (b?.confirm !== "SEND") throw new HttpError(400, 'confirm:"SEND" required', "confirm_required");
  const ids: number[] = b?.mailing_ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_SEND_IDS || ids.some((x) => !Number.isInteger(x)) || new Set(ids).size !== ids.length) throw new HttpError(400, `mailing_ids: 1..${MAX_SEND_IDS} unique integers`, "invalid_input");
  // validate ALL before launching ANY
  const plan: { id: number; recipients: number }[] = [];
  for (const id of ids) {
    const { m } = await loadDraft(o, id);
    if (m.state !== "draft") throw new HttpError(409, `mailing ${id} is ${m.state}, not draft`, "not_draft");
    bodyChecks(String(m.body_html ?? ""));
    const lists: number[] = m.contact_list_ids ?? [];
    if (lists.length !== 1) throw new HttpError(409, `mailing ${id} must target exactly one list`, "unexpected_lists");
    const subs = await o.call<any[]>("mailing.subscription", "search_read", { domain: [["list_id", "=", lists[0]]], fields: ["contact_id", "opt_out", "is_blacklisted"] });
    const contactIds = subs.filter((s) => !s.opt_out && !s.is_blacklisted).map((s) => m2o(s.contact_id)!);
    const contacts = contactIds.length ? await o.call<any[]>("mailing.contact", "read", { ids: contactIds, fields: ["email"] }) : [];
    if (!contacts.length || contacts.length > MAX_RECIPIENTS) throw new HttpError(409, `mailing ${id} has ${contacts.length} eligible recipients (allowed 1..${MAX_RECIPIENTS})`, "recipient_limit");
    for (const c of contacts) if (!EMAIL_RE.test(String(c.email ?? ""))) throw new HttpError(409, `mailing ${id} has an invalid recipient address`, "invalid_recipient");
    plan.push({ id, recipients: contacts.length });
  }
  const results: any[] = [];
  for (const p of plan) {
    await o.call("mailing.mailing", "action_launch", { ids: [p.id] });
    const st = (await o.call<any[]>("mailing.mailing", "read", { ids: [p.id], fields: ["state", "schedule_type", "schedule_date"] }))[0];
    results.push({ mailing_id: p.id, recipients: p.recipients, state: st.state, schedule_type: st.schedule_type });
    await audit(env, { action: "outreach.launched", odooModel: "mailing.mailing", odooId: p.id, detail: { recipients: p.recipients, state: st.state }, ip: clientIp(req) });
  }
  return { ok: true, launched: results };
}

/** Read-only: outgoing mail servers (no credentials) and the server a mailing would use. */
export async function mailServers(env: Env) {
  const o = odoo(env);
  const servers = await o.call<any[]>("ir.mail_server", "search_read", { domain: [], fields: ["name", "smtp_host", "smtp_port", "smtp_encryption", "from_filter", "sequence", "active"], context: { active_test: false } });
  return { ok: true, servers };
}

/** Add-only suppression: unsubscribe replies and hard bounces go on Odoo's mail.blacklist (Odoo then skips them in every mailing). */
export async function blacklistEmails(env: Env, req: Request, b: any) {
  const o = odoo(env);
  const raw: unknown = b?.emails;
  if (!Array.isArray(raw) || !raw.length || raw.length > 20) throw new HttpError(400, "emails: 1..20 required", "invalid_input");
  const emails = [...new Set(raw.map((e) => String(e ?? "").trim().toLowerCase()))];
  for (const e of emails) if (!EMAIL_RE.test(e)) throw new HttpError(400, `Invalid email: ${e}`, "invalid_input");
  const reason = String(b?.reason ?? "").slice(0, 80);
  const ex = await o.call<any[]>("mail.blacklist", "search_read", { domain: [["email", "in", emails]], fields: ["email", "active"], context: { active_test: false } });
  const have = new Map(ex.map((r) => [String(r.email).toLowerCase(), r]));
  const added: string[] = [], reactivated: string[] = [], already: string[] = [];
  const toCreate: string[] = [];
  for (const e of emails) {
    const r = have.get(e);
    if (!r) toCreate.push(e);
    else if (!r.active) { await o.call("mail.blacklist", "write", { ids: [r.id], vals: { active: true } }); reactivated.push(e); }
    else already.push(e);
  }
  if (toCreate.length) { await o.call("mail.blacklist", "create", { vals_list: toCreate.map((email) => ({ email })) }); added.push(...toCreate); }
  await audit(env, { action: "outreach.blacklisted", odooModel: "mail.blacklist", detail: { added, reactivated, already, reason }, ip: clientIp(req) });
  return { ok: true, added, reactivated, already };
}
