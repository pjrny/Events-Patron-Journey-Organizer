// Organizer tools: single-file HTML tools (generated daily by Muse/Meta AI) stored in D1 and served by the Worker.
//   Admin (Bearer ADMIN_TOKEN):  POST /api/admin/tools/upsert   {slug,title,one_line,html,source?,links?}  -> lint, store as DRAFT (never publishes)
//                                POST /api/admin/tools/publish  {slug, published:boolean}
//                                GET  /api/admin/tools          list (drafts included, no html)
//                                POST /api/admin/tools/lint     {html} -> lint only
//   Public:                      GET  /tools                    index of PUBLISHED tools only
//                                GET  /tools/<slug>             a PUBLISHED tool (or a draft with ?k=<preview_key>), served with a sandbox CSP
// The sandbox CSP (no allow-same-origin) gives the tool an opaque origin, so its script cannot read the organizer
// session cookie / storage of this Worker origin, and connect-src 'none' blocks any network calls.
import type { Env } from "./env";
import { HttpError, FRAME_ANCESTORS, clientIp } from "./http";
import { audit } from "./db";

const MAX_BYTES = 150_000;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{2,80}$/;

export interface LintResult { ok: boolean; bytes: number; errors: string[]; warnings: string[] }

const BLOCK: [RegExp, string][] = [
  [/<script[^>]*\bsrc\s*=/i, "external <script src>"],
  [/<link[^>]+href\s*=\s*["']?(https?:)?\/\//i, "external <link href> (stylesheet/font/preload)"],
  [/@import/i, "CSS @import"],
  [/\bfetch\s*\(/, "fetch()"],
  [/XMLHttpRequest/, "XMLHttpRequest"],
  [/\bWebSocket\b|\bEventSource\b/, "WebSocket/EventSource"],
  [/sendBeacon/, "navigator.sendBeacon"],
  [/document\.cookie/, "document.cookie"],
  [/\b(localStorage|sessionStorage|indexedDB)\b/, "browser storage"],
  [/\beval\s*\(|new\s+Function\s*\(|setTimeout\s*\(\s*["']|setInterval\s*\(\s*["']/, "eval / string code"],
  [/\bimport\s*\(/, "dynamic import()"],
  [/<(iframe|object|embed|frame|frameset|applet)\b/i, "nested frame/object/embed"],
  [/<form\b[^>]*\baction\s*=/i, "<form action>"],
  [/<meta[^>]+http-equiv\s*=\s*["']?refresh/i, "meta refresh"],
  [/\b(window\.)?(top|parent|opener)\s*\.\s*(location|document|postMessage)/, "access to top/parent/opener"],
  [/javascript:/i, "javascript: URL"],
];

export function lintToolHtml(src: string): LintResult {
  const errors: string[] = [], warnings: string[] = [];
  const bytes = new TextEncoder().encode(src || "").length;
  if (!src || !src.trim()) errors.push("empty html");
  if (bytes > MAX_BYTES) errors.push(`html is ${bytes} bytes (max ${MAX_BYTES})`);
  if (!/<html[\s>]/i.test(src) && !/<body[\s>]/i.test(src)) errors.push("not a full HTML document (no <html>/<body>)");
  for (const [re, label] of BLOCK) if (re.test(src)) errors.push(label);
  const ext = [...src.matchAll(/\b(?:src|href)\s*=\s*["']?(https?:\/\/[^"'\s>]+)/gi)].map((m) => m[1]);
  const offsite = ext.filter((u) => !/^https:\/\/(www\.)?(pjrny\.com|patronjourney\.com)(\/|$)/i.test(u));
  if (offsite.length) warnings.push("off-site links/resources: " + [...new Set(offsite)].slice(0, 10).join(", "));
  if (/<img\b/i.test(src) && /src\s*=\s*["']?https?:/i.test(src)) warnings.push("remote images (allowed by CSP img-src https:)");
  if (/innerHTML/.test(src)) warnings.push("uses innerHTML (sandboxed; review text)");
  if (/[\w.+-]+@[\w-]+\.[\w.]+/.test(src.replace(/<script[\s\S]*?<\/script>/gi, ""))) warnings.push("contains an email address - check no personal contact is public");
  if (/\(?\+?1?[\s.-]?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/.test(src)) warnings.push("contains something that looks like a phone number");
  return { ok: errors.length === 0, bytes, errors, warnings };
}

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

function randomKey(): string {
  const b = new Uint8Array(16); crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export async function upsertTool(env: Env, req: Request, b: any) {
  const slug = String(b?.slug ?? "").trim().toLowerCase();
  if (!SLUG_RE.test(slug)) throw new HttpError(400, "slug must match " + SLUG_RE.source, "invalid_input");
  const title = String(b?.title ?? "").trim().slice(0, 140);
  if (!title) throw new HttpError(400, "title required", "invalid_input");
  const html = String(b?.html ?? "");
  const lint = lintToolHtml(html);
  if (!lint.ok) return { ok: false, error: "lint_failed", slug, lint };
  const one = String(b?.one_line ?? "").trim().slice(0, 300);
  const links = b?.links ? JSON.stringify(b.links).slice(0, 4000) : null;
  const prev = await env.DB.prepare("SELECT status, preview_key FROM tools WHERE slug = ?").bind(slug).first<{ status: string; preview_key: string }>();
  const key = prev?.preview_key || randomKey();
  if (prev) {
    // Content updates never change the publish status.
    await env.DB.prepare("UPDATE tools SET title=?, one_line=?, html=?, source=?, links=COALESCE(?, links), lint=?, updated_at=CURRENT_TIMESTAMP WHERE slug=?")
      .bind(title, one, html, String(b?.source ?? "").slice(0, 300), links, JSON.stringify(lint), slug).run();
  } else {
    await env.DB.prepare("INSERT INTO tools (slug, title, one_line, html, status, source, links, lint, preview_key) VALUES (?,?,?,?,'draft',?,?,?,?)")
      .bind(slug, title, one, html, String(b?.source ?? "").slice(0, 300), links, JSON.stringify(lint), key).run();
  }
  await audit(env, { action: prev ? "tool.updated" : "tool.created", detail: { slug, bytes: lint.bytes, warnings: lint.warnings.length }, ip: clientIp(req) });
  const base = new URL(req.url).origin;
  return { ok: true, slug, status: prev?.status ?? "draft", url: `${base}/tools/${slug}`, preview_url: `${base}/tools/${slug}?k=${key}`, lint };
}

export async function publishTool(env: Env, req: Request, b: any) {
  const slug = String(b?.slug ?? "").trim().toLowerCase();
  const published = b?.published !== false;
  const row = await env.DB.prepare("SELECT slug, status FROM tools WHERE slug = ?").bind(slug).first();
  if (!row) throw new HttpError(404, "No such tool", "not_found");
  await env.DB.prepare(`UPDATE tools SET status=?, published_at=${published ? "COALESCE(published_at, CURRENT_TIMESTAMP)" : "published_at"}, updated_at=CURRENT_TIMESTAMP WHERE slug=?`)
    .bind(published ? "published" : "draft", slug).run();
  await audit(env, { action: published ? "tool.published" : "tool.unpublished", detail: { slug }, ip: clientIp(req) });
  return { ok: true, slug, status: published ? "published" : "draft", url: `${new URL(req.url).origin}/tools/${slug}` };
}

export async function listTools(env: Env) {
  const r = await env.DB.prepare("SELECT slug, title, one_line, status, source, links, created_at, updated_at, published_at, length(html) AS bytes FROM tools ORDER BY created_at DESC LIMIT 500").all();
  return { ok: true, tools: r.results };
}

function toolHeaders(): HeadersInit {
  return {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "public, max-age=120",
    "content-security-policy": [
      "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox",
      "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", "img-src data: https:", "font-src data:",
      "connect-src 'none'", "form-action 'none'", "frame-src 'none'", "frame-ancestors " + FRAME_ANCESTORS.join(" "),
    ].join("; "),
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
  };
}

/** Links inside the framed tool open in a new tab (outside the sandbox) instead of inside the iframe. */
function withBaseTarget(src: string): string {
  if (/<base\b/i.test(src)) return src;
  return /<head[^>]*>/i.test(src) ? src.replace(/<head[^>]*>/i, (m) => m + '<base target="_blank">') : '<base target="_blank">' + src;
}

export async function serveTool(env: Env, slug: string, key: string | null): Promise<Response> {
  const row = await env.DB.prepare("SELECT html, status, preview_key FROM tools WHERE slug = ?").bind(slug).first<{ html: string; status: string; preview_key: string }>();
  const ok = row && (row.status === "published" || (key && row.preview_key && key === row.preview_key));
  if (!ok) return new Response("<!doctype html><title>Not found</title><p>This tool is not available.</p>", { status: 404, headers: toolHeaders() });
  const h = new Headers(toolHeaders());
  if (row!.status !== "published") { h.set("cache-control", "no-store"); h.set("x-robots-tag", "noindex"); }
  return new Response(withBaseTarget(row!.html), { headers: h });
}

export async function toolsIndex(env: Env, origin: string): Promise<Response> {
  const r = await env.DB.prepare("SELECT slug, title, one_line, links, published_at FROM tools WHERE status = 'published' ORDER BY published_at DESC, slug DESC LIMIT 200").all<any>();
  const items = (r.results || []).map((t: any) => {
    let read = "";
    try { const l = t.links ? JSON.parse(t.links) : {}; const u = l.post_pjrny || l.post_pj; if (u && /^https:\/\/(www\.)?(pjrny|patronjourney)\.com\//.test(u)) read = ` &middot; <a href="${esc(u)}" target="_top">Read the article</a>`; } catch { /* ignore */ }
    return `<li class="card"><h2><a href="${origin}/tools/${esc(t.slug)}" target="_blank" rel="noopener">${esc(t.title)}</a></h2><p>${esc(t.one_line)}</p><p class="meta">${esc(String(t.published_at || "").slice(0, 10))} &middot; <a href="${origin}/tools/${esc(t.slug)}" target="_blank" rel="noopener">Open the tool</a>${read}</p></li>`;
  }).join("");
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Free tools for event organizers</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;margin:0;padding:16px;color:#2B2620;background:#fff}ul{list-style:none;padding:0;margin:0;display:grid;gap:14px;grid-template-columns:repeat(auto-fill,minmax(260px,1fr))}.card{border:1px solid #E6DCC6;border-radius:14px;padding:14px 16px;background:#FFFDF8}.card h2{font-size:18px;margin:0 0 6px}.card p{margin:0 0 8px;line-height:1.45}a{color:#8a6a12}.meta{font-size:13px;color:#6B6257}.empty{color:#6B6257}.cta{margin-top:18px;font-size:15px}</style></head><body>
${items ? `<ul>${items}</ul>` : `<p class="empty">New free organizer tools are on the way. Check back soon.</p>`}
<p class="cta"><a href="https://www.pjrny.com/organizers" target="_top">Sign up at PJRNY.com/organizers</a> for a free event: registration, staff, emails, notifications, scan-in and register at the door.</p></body></html>`;
  return new Response(body, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=120", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data: https:; frame-ancestors " + FRAME_ANCESTORS.join(" "), "referrer-policy": "strict-origin-when-cross-origin" } });
}
