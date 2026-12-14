-- Organizer tools (Muse/Meta AI generated single-file HTML tools), served at /tools and /tools/<slug>.
-- Draft tools are never listed or served publicly; only status='published' rows are.
CREATE TABLE IF NOT EXISTS tools (
  slug          TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  one_line      TEXT,
  html          TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'draft',
  source        TEXT,
  links         TEXT,
  lint          TEXT,
  preview_key   TEXT,
  created_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  published_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_tools_status ON tools (status, published_at);
