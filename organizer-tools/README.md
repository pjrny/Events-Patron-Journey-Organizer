# Organizer tools — daily "Organizer Tool.html" files from Drive Folder A

Archive of the interactive organizer tools that the daily events roundup drops into Drive Folder A (subfolders \`YYYY-MM-DD\`, file \`YYYY-MM-DD - Organizer Tool.html\`), together with an Organizer Post. Files are the Drive originals, byte for byte. They were checked for contact details and keys: none found. Nothing here is deployed; publishing stays on the existing \`/tools\` flow (D1 \`tools\` table, admin upload/publish).

Why this repo: \`Events-Patron-Journey-Organizer\` is the organizer platform. It already serves the public tools pages (\`/tools\`, \`/tools/<slug>\`, sandboxed; embedded on pjrny.com/tools) and already has a \`tools/\` folder. \`forecast_sim_event\` is the Festival Forecaster only.

## Index

| Date | Folder | Tool | What it does | Quality | Fit | Duplicates | Live |
|---|---|---|---|---|---|---|---|
| 2026-12-13 | [2026-12-13_texas-all-in-check](2026-12-13_texas-all-in-check/) | Texas All-In Check (SB 42) | Face and fee sliders; toggle "Old drip" vs "SB 42 all-in" to show what the fan sees first; AEG spend bar; QR registration checklist | OK. Works in headless Chrome. Simple (3.5 KB). The Drive copy says "SB 42 would ban"; the published copy softens it to "if passed". Recommends flofriday/event-registration, a contact-tracing QR app, which is a weak fit | Independent organizer page | Overlaps with the 2026-12-15 fee calculator (both are about all-in pricing) | Published: [/tools/2026-12-13-texas-all-in-check](https://events-patronjourney.message-0ad.workers.dev/tools/2026-12-13-texas-all-in-check) |
| 2026-12-14 | [2026-12-14_california-ab1349-real-ticket-checker](2026-12-14_california-ab1349-real-ticket-checker/) | California AB 1349 — Real Ticket Checker | Speculative vs owned listing toggle; face-value slider showing the all-in total; "Reset to Real" trend stats; Hi.Events mention; checklist | OK. Works. Mostly static text; the interactive part is small. Headline "California Just Killed The Fake Ticket" is punchy but fine | Independent organizer page | Partly overlaps the all-in theme; the resale/speculative angle is new | Published: [/tools/2026-12-14-california-ab-1349-real-ticket-checker](https://events-patronjourney.message-0ad.workers.dev/tools/2026-12-14-california-ab-1349-real-ticket-checker) |
| 2026-12-15 | [2026-12-15_what-you-actually-keep-calculator](2026-12-15_what-you-actually-keep-calculator/) | What You Actually Keep — All-In Pricing Calculator | Ticket price slider, order size (1/2/4/6), buyer-pays vs organizer-absorbs; marketplace (Eventbrite-style 3.7% + $1.79 + 2.9%) vs PJRNY free ticketing, per ticket and per order; PA law notes; sources | Best of the three. Polished, sourced, has a disclaimer ("not legal advice", illustrative rates). Works | Independent organizer page; could also feed the forecaster as an optional "platform fees" line | Third all-in pricing tool in three days; best candidate to become the one canonical fee calculator | Published: [/tools/2026-12-15-what-you-actually-keep-all-in-pricing-calculator](https://events-patronjourney.message-0ad.workers.dev/tools/2026-12-15-what-you-actually-keep-all-in-pricing-calculator) |

Existing tools/apps pages:
- Worker \`/tools\`: https://events-patronjourney.message-0ad.workers.dev/tools lists all three (checked 2026-12-16).
- pjrny.com/tools: https://www.pjrny.com/tools ("Free tools for event organizers"; embeds the Worker list).
- pjrny.com/apps: https://www.pjrny.com/apps, which serves the Template Library (Event Bible and planning templates).
- Forecaster tools: /forecaster, /weather, /competitors, /talent, /rfid on the Worker.

Folder A had no Organizer Tool files for 2026-12-08 to 2026-12-12. Two Google Docs named "Organizer Tool HTML" (Dec 13, Dec 14) hold the same code pasted into a Doc and are not copied here.

## Recommendations
1. Keep publishing through \`/tools\` as now. Use this folder as the versioned source copy.
2. Merge the three all-in pricing tools into one "All-in price & fees calculator" (Dec 15 base, plus the Dec 13 drip vs all-in toggle and the Dec 14 speculative-listing check as tabs).
3. Forecaster add-on idea (off by default, changes nothing when off): a "Platform fees" comparison line using the Dec 15 fee math.
4. Before featuring third-party tools (flofriday/event-registration, Hi.Events), check their licence and fit.
