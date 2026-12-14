// Consumer blog posts on patronjourney.com (website 1 / company 1) via Odoo blog.blog / blog.post.
// Admin-only (Bearer ADMIN_TOKEN). Posts are ALWAYS written unpublished by upsertBlogPost. Publishing is a separate, explicit /api/admin/blog/publish step, limited to website 1.
// Allowed blogs (everything else is refused, blog 60 "News PJRNY" ALWAYS):
//   blog 61 "News Patron Journey" on website 1 (patronjourney.com)
//   the blog named "Organizer Insights" on website 2 (pjrny.com) - organizer posts mirror; created once via /api/admin/blog/create-organizer-blog
import type { Env } from "./env";
import { HttpError, clientIp } from "./http";
import { odoo, type OdooClient } from "./odoo";
import { audit } from "./db";

export const BLOG_WEBSITE_ID = 1;
export const FORBIDDEN_BLOG_IDS = new Set([60]);
export const ORGANIZER_BLOG_NAME = "Organizer Insights";
export const ORGANIZER_BLOG_WEBSITE_ID = 2;
const FIXED_BLOGS: Record<number, number> = { 61: 1 };   // blog id -> website id
const SITE_DOMAIN: Record<number, string> = { 1: "https://www.patronjourney.com", 2: "https://www.pjrny.com" };

/** Returns the website id the blog is allowed on, or throws. */
async function allowedBlogWebsite(o: OdooClient, blogId: number): Promise<number> {
  if (FORBIDDEN_BLOG_IDS.has(blogId)) throw new HttpError(400, `blog ${blogId} is off limits`, "invalid_input");
  const blog = (await o.call<any[]>("blog.blog", "read", { ids: [blogId], fields: ["name", "website_id"] }))[0];
  const site = m2o(blog?.website_id);
  if (blog && FIXED_BLOGS[blogId] !== undefined && site === FIXED_BLOGS[blogId]) return site!;
  if (blog && site === ORGANIZER_BLOG_WEBSITE_ID && String(blog.name).trim() === ORGANIZER_BLOG_NAME) return site;
  throw new HttpError(400, `blog ${blogId} is not an allowed blog (61 on website 1, or "${ORGANIZER_BLOG_NAME}" on website 2)`, "invalid_input");
}

/** Idempotently creates the "Organizer Insights" blog on website 2 (pjrny.com). Never touches any other blog. */
export async function createOrganizerBlog(env: Env, req: Request) {
  const o = odoo(env);
  const found = await o.call<any[]>("blog.blog", "search_read", { domain: [["name", "=", ORGANIZER_BLOG_NAME], ["website_id", "=", ORGANIZER_BLOG_WEBSITE_ID]], fields: ["id", "name", "website_id", "active"], context: { active_test: false } });
  if (found[0]) return { ok: true, created: false, blog: found[0] };
  const r = await o.call<number[] | number>("blog.blog", "create", { vals_list: [{ name: ORGANIZER_BLOG_NAME, subtitle: "Practical insights and free tools for event organizers", website_id: ORGANIZER_BLOG_WEBSITE_ID }] });
  const id = Array.isArray(r) ? r[0] : r;
  await audit(env, { action: "blog.blog_created", odooModel: "blog.blog", odooId: id, detail: { name: ORGANIZER_BLOG_NAME, website_id: ORGANIZER_BLOG_WEBSITE_ID }, ip: clientIp(req) });
  return { ok: true, created: true, blog: (await o.call<any[]>("blog.blog", "read", { ids: [id], fields: ["id", "name", "website_id", "active"] }))[0] };
}
const POST_FIELDS = ["name", "subtitle", "blog_id", "website_id", "tag_ids", "is_published", "website_published", "published_date", "author_id", "cover_properties", "website_meta_title", "website_meta_description", "website_meta_keywords", "teaser_manual", "teaser", "seo_name", "website_url", "visits", "create_date", "write_date"];
const m2o = (v: unknown): number | null => (Array.isArray(v) ? Number(v[0]) : typeof v === "number" ? v : null);

/** Every blog.blog with the website it belongs to (false = shared across websites). */
export async function listBlogs(env: Env) {
  const o = odoo(env);
  const blogs = await o.call<any[]>("blog.blog", "search_read", { domain: [], fields: ["name", "subtitle", "website_id", "active"], context: { active_test: false } }).catch((e) => ({ error: String(e?.message ?? e) }));
  return { ok: true, blogs, target_website_id: BLOG_WEBSITE_ID };
}

async function tagIds(o: OdooClient, names: string[]): Promise<number[]> {
  const out: number[] = [];
  for (const raw of names) {
    const name = String(raw).trim().slice(0, 60);
    if (!name) continue;
    const f = await o.call<any[]>("blog.tag", "search_read", { domain: [["name", "=", name]], fields: ["id"], limit: 1 });
    if (f[0]) out.push(f[0].id);
    else { const r = await o.call<number[] | number>("blog.tag", "create", { vals_list: [{ name }] }); out.push(Array.isArray(r) ? r[0] : r); }
  }
  return out;
}

async function uploadCover(o: OdooClient, b64: string, filename: string, mimetype: string, resId?: number): Promise<number> {
  const name = filename.replace(/[^\w.\-]+/g, "-").slice(0, 80);
  const vals: Record<string, unknown> = { name, raw: b64.replace(/^data:[^,]+,/, ""), mimetype, public: true, res_model: "blog.post" };
  if (resId) vals.res_id = resId;
  const r = await o.call<number[] | number>("ir.attachment", "create", { vals_list: [vals] });
  return Array.isArray(r) ? r[0] : r;
}

export interface BlogPostInput {
  id?: number; name?: string; subtitle?: string; content?: string; blog_id?: number; tags?: string[];
  meta_title?: string; meta_description?: string; meta_keywords?: string; teaser?: string;
  cover_attachment_id?: number; cover_image_base64?: string; cover_filename?: string; cover_mimetype?: string;
  published?: boolean;
}

export async function upsertBlogPost(env: Env, req: Request, b: BlogPostInput) {
  if (b.published) throw new HttpError(400, "This route only writes unpublished posts", "invalid_input");
  const o = odoo(env);
  let blogId = b.blog_id;
  if (b.id && !blogId) blogId = m2o((await o.call<any[]>("blog.post", "read", { ids: [b.id], fields: ["blog_id"] }))[0]?.blog_id) ?? undefined;
  if (!blogId) throw new HttpError(400, "blog_id required", "invalid_input");
  const siteId = await allowedBlogWebsite(o, blogId);

  const vals: Record<string, unknown> = { is_published: false, blog_id: blogId };
  if (b.name !== undefined) vals.name = String(b.name).slice(0, 200);
  if (b.subtitle !== undefined) vals.subtitle = String(b.subtitle).slice(0, 300);
  if (b.content !== undefined) vals.content = b.content;
  if (b.meta_title !== undefined) vals.website_meta_title = b.meta_title;
  if (b.meta_description !== undefined) vals.website_meta_description = b.meta_description;
  if (b.meta_keywords !== undefined) vals.website_meta_keywords = b.meta_keywords;
  if (b.teaser !== undefined) vals.teaser_manual = b.teaser;
  if (b.tags) vals.tag_ids = [[6, 0, await tagIds(o, b.tags)]];
  let cover = b.cover_attachment_id;
  if (!cover && b.cover_image_base64) cover = await uploadCover(o, b.cover_image_base64, b.cover_filename || "cover.jpg", b.cover_mimetype || "image/jpeg", b.id);
  if (cover) {
    vals.cover_properties = JSON.stringify({ "background-image": `url(/web/image/${cover})`, "background_color_class": "o_cc3 o_cc", "opacity": "0.2", "resize_class": "o_record_has_cover o_half_screen_height", "text_align_class": "" });
    vals.website_meta_og_img = `/web/image/${cover}`;
  }

  let id = b.id;
  if (id) await o.call("blog.post", "write", { ids: [id], vals });
  else {
    if (!vals.name) throw new HttpError(400, "name required", "invalid_input");
    const r = await o.call<number[] | number>("blog.post", "create", { vals_list: [vals] });
    id = Array.isArray(r) ? r[0] : r;
  }
  await audit(env, { action: b.id ? "blog.post_updated" : "blog.post_created", odooModel: "blog.post", odooId: id!, detail: { blog_id: blogId, website_id: siteId, published: false }, ip: clientIp(req) });
  return { ok: true, ...(await readBlogPost(env, id!)) };
}

export async function readBlogPost(env: Env, id: number, withContent = false) {
  const o = odoo(env);
  const fields = withContent ? [...POST_FIELDS, "content"] : POST_FIELDS;
  const r = (await o.call<any[]>("blog.post", "read", { ids: [id], fields }))[0];
  if (!r) throw new HttpError(404, "No such blog.post", "not_found");
  const base = env.ODOO_URL.replace(/\/+$/, "");
  return {
    post: r,
    backend_url: `${base}/odoo/action-website_blog.action_blog_post/${id}`,
    preview_url: r.website_url ? `${SITE_DOMAIN[m2o(r.website_id) ?? 1] ?? SITE_DOMAIN[1]}${r.website_url}` : null,
    note: "Unpublished posts are only visible to logged-in website editors on the preview URL.",
  };
}

/** Publish or unpublish a post in an allowed blog (61 on website 1, Organizer Insights on website 2). Does not create or edit content. */
export async function publishBlogPost(env: Env, req: Request, b: { id?: number; published?: boolean }) {
  const id = Number(b?.id);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, "id required", "invalid_input");
  const published = b.published !== false;
  const o = odoo(env);
  const r = (await o.call<any[]>("blog.post", "read", { ids: [id], fields: ["name", "blog_id", "website_id", "is_published"] }))[0];
  if (!r) throw new HttpError(404, "No such blog.post", "not_found");
  const siteId = await allowedBlogWebsite(o, m2o(r.blog_id) ?? 0);
  if (m2o(r.website_id) !== siteId) throw new HttpError(400, `post ${id} website mismatch`, "invalid_input");
  await o.call("blog.post", "write", { ids: [id], vals: { is_published: published } });
  await audit(env, { action: published ? "blog.post_published" : "blog.post_unpublished", odooModel: "blog.post", odooId: id, detail: { website_id: siteId, blog_id: m2o(r.blog_id), published }, ip: clientIp(req) });
  return { ok: true, ...(await readBlogPost(env, id)) };
}
