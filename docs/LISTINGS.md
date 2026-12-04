# Claimable festival listings (admin importer)
`POST /api/admin/listings/upsert` (Bearer ADMIN_TOKEN) body `{records:[ListingInput<=3], thumbs:{"music-TX":"<base64 png>"}, dry_run?, update?}`.
- Creates ONE unpublished `event.event` on website 1 (patronjourney.com, company 1) by copying Testival (14), then: one $0 "Free Registration" ticket, no auto-emails (event.mail removed), vendor booth removed, stage Announced, city-level venue partner (ref `PJL-CITY:<cc>:<st>:<city>`), tags Festival + type + state + "Unclaimed Listing", reusable public thumbnail attachment `pj-listing-<type>-<ST>.png`.
- Idempotency key: `PJ-LISTING-ID=PJL-00012;` in the event's INTERNAL `note` (not rendered on the website). Private source contacts also live only in that note.
- Self-limiting: stops starting new records after ~22 Odoo calls (Workers free plan = 50 subrequests) -> `status:"deferred"`, resend.
- `POST /api/admin/listings/archive-orphans {event_ids:[..]}` archives (never deletes) half-built copies.
- Attachments: Odoo 19.3+ rejects `datas`; use `raw` (base64 string works via JSON-2). Also fixed in events.ts setImage.
