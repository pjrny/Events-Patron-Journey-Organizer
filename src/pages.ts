// One Odoo website page: /tools on website 2 (pjrny.com) that embeds this Worker's /tools index in an iframe.
// Admin-only. Only this exact url + website is ever created/updated; arch is generated here (no caller HTML).
import type { Env } from "./env";
import { HttpError, clientIp } from "./http";
import { odoo } from "./odoo";
import { audit } from "./db";

const PAGE_URL = "/tools";
const PAGE_WEBSITE_ID = 2;
const PAGE_KEY = "website.pjrny_organizer_tools";

function arch(workerOrigin: string): string {
  return `<t name="Organizer Tools" t-name="${PAGE_KEY}">
  <t t-call="website.layout">
    <div id="wrap" class="oe_structure">
      <section class="s_text_block pt48 pb24" data-snippet="s_text_block">
        <div class="container">
          <h1>Free tools for event organizers</h1>
          <p class="lead">Quick, free calculators and checklists for festival and event organizers. New tools are added as we publish them. No login needed.</p>
        </div>
      </section>
      <section class="pb48">
        <div class="container">
          <iframe src="${workerOrigin}/tools" title="Patron Journey free organizer tools" loading="lazy" style="width:100%;min-height:900px;border:0;" referrerpolicy="strict-origin-when-cross-origin"></iframe>
          <p class="mt-3"><a href="https://www.pjrny.com/organizers" class="btn btn-primary">Sign up at PJRNY.com/organizers</a></p>
        </div>
      </section>
    </div>
  </t>
</t>`;
}

export async function ensureToolsPage(env: Env, req: Request, b: any) {
  const o = odoo(env);
  const origin = new URL(req.url).origin;
  if (!/^https:\/\/[a-z0-9.-]+\.workers\.dev$/.test(origin)) throw new HttpError(400, "must be called on the workers.dev origin", "invalid_input");
  const published = b?.published === true;
  const found = await o.call<any[]>("website.page", "search_read", { domain: [["url", "=", PAGE_URL], ["website_id", "=", PAGE_WEBSITE_ID]], fields: ["id", "name", "url", "website_id", "is_published", "view_id", "key"] });
  let id: number; let created = false;
  if (found[0]) {
    if (found[0].key && found[0].key !== PAGE_KEY) throw new HttpError(409, `a different /tools page already exists on website 2 (id ${found[0].id}, key ${found[0].key}); not overwriting`, "conflict");
    id = found[0].id;
    await o.call("website.page", "write", { ids: [id], vals: { arch: arch(origin), is_published: published } });
  } else {
    const r = await o.call<number[] | number>("website.page", "create", { vals_list: [{ name: "Organizer Tools", type: "qweb", key: PAGE_KEY, arch: arch(origin), url: PAGE_URL, website_id: PAGE_WEBSITE_ID, is_published: published, website_indexed: true }] });
    id = Array.isArray(r) ? r[0] : r; created = true;
  }
  await audit(env, { action: created ? "website.page_created" : "website.page_updated", odooModel: "website.page", odooId: id, detail: { url: PAGE_URL, website_id: PAGE_WEBSITE_ID, published }, ip: clientIp(req) });
  const page = (await o.call<any[]>("website.page", "read", { ids: [id], fields: ["id", "name", "url", "website_id", "is_published", "view_id", "key"] }))[0];
  return { ok: true, created, page, public_url: "https://www.pjrny.com" + PAGE_URL };
}
