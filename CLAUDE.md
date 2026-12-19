# SHERO Dashboard (SHERO OPS) — Context for Claude Code

Consolidated **sales dashboard** for SHERO Cosmetics (Amber Aspire Sdn Bhd) — one screen showing
revenue + orders across **7 sales channels**, plus the daily morning review. Sister app to SHERO POS
(`Claude/shero-pos/bloom-pos`), Invoicing, HR, CRM, and Inventory.

**Core idea: this app does NOT own any sales data.** It is a read/aggregation layer. Each night a set
of headless-browser scrapers pull yesterday's numbers from each platform into a local cache
(`cached_data`); the web server just reads that cache and sums it. Channels with no scrape are entered
by hand (`manual_entries`).

## The 7 channels
| Channel | How it's collected | Notes |
|---|---|---|
| **Shopify** | Admin API + scraper | richest metrics (sessions, conversion, AOV, returns…) |
| **Shopee** | Playwright scraper | authoritative gross via Business Insights "By Month" API; needs `SHOPEE_FINANCE_PIN` |
| **Lazada** | Playwright scraper | date-accurate gross from BA `overviewV2` payAmount; **falls back to manual** if login expired |
| **TikTok Shop** | Playwright scraper | **falls back to manual** if not live |
| **SHERO POS** | POS API pull | `GET {POS_API_URL}/api/sales/summary?start&end`; falls back to `manual_entries` |
| **Parkson** | **manual only** | physical counter — keyed in on the Manual tab |
| **Watsons** | **manual only** | physical counter — keyed in on the Manual tab |

## Stack
- **Backend**: Node.js + Express (`server/`). Entry `server/index.js`, mounts routes + serves the SPA.
- **DB**: Turso (hosted libsql / SQLite) via `@libsql/client`. Falls back to local `file:shero.db`
  when `TURSO_URL`/`TURSO_TOKEN` aren't set.
- **Frontend**: single-file vanilla HTML/JS/CSS at `client/public/index.html`. No build step, no framework.
- **Scrapers**: Playwright + `playwright-extra` + `puppeteer-extra-plugin-stealth`, driven over CDP
  against a **persistent Chrome profile** (`scrapers/profiles/`, sessions in `scrapers/sessions/`).
  Run out-of-process by a Windows Scheduled Task — **not** by the web server (see Scraping below).
- **Deploy**: Render, auto-deploy. ⚠️ **Deploy branch is `master`, not `main`** (see `render.yaml` /
  `origin/HEAD → master`). Node ≥ 20.

## Running Locally
```bash
npm install
npm run dev          # nodemon, serves http://localhost:3200
```
`.env.example` defaults `PORT=3200` — **this collides with SHERO Invoicing (also 3200)**; set a
different `PORT` if you run both at once. No Turso needed locally (file-backed `shero.db`).

Scraper commands (run on the machine that holds the logged-in Chrome profile — i.e. Sher Min's PC,
not Render):
```bash
npm run login            # opens Chrome, log in to each platform, press ENTER to save the session
npm run login:tiktok     # TikTok-only login
npm run scrape           # self-healing scrape (see below)
npm run install-startup  # register the nightly Windows Scheduled Task
```

## Data Model (`server/db.js#init`)
- **`cached_data`** — one row per `(channel, entry_date)`. `revenue` + `orders` core, plus scaffolded
  Shopify columns (`gross_sales, discounts, returns, net_sales, shipping_charges, return_fees, taxes,
  orders_fulfilled, avg_order_value, sessions, conversion_rate, returning_customer_rate`) and Shopee
  columns (`clicks, roas`). Added as idempotent `ALTER TABLE` in `init()`.
- **`manual_entries`** — hand-keyed numbers, one row per `(channel, entry_date)`. Source for
  Parkson/Watsons and the fallback for POS/Lazada/TikTok.
- **`product_rankings`** — top-N units-sold per `(channel, entry_date, rank)`. Replaced atomically per
  day by the scrapers.
- **`settings`** — key/value single rows (e.g. `last_scrape` heartbeat, `pos_api_url`).

> ⚠️ **Money is stored as `REAL` ringgit here**, not cents. This deviates from the rest of the SHERO
> suite (cents/INTEGER). Don't "fix" it silently — a migration would have to rewrite every cached row.

## Scraping architecture (read this before touching the scrapers)
- **Scheduled out-of-process.** The nightly run is the Windows task *"Shero Dashboard - Daily Scrape"*
  (`scrapers/run-daily.ps1`, installed via `install-startup.ps1`). The old in-process `setTimeout`
  cron in `index.js` is **intentionally disabled** — it didn't survive reboot/sleep and caused the
  May 30–Jun 2 2026 data gap. Don't re-enable it.
- **Self-healing** (`scrapers/run.js`): with no args it backfills from `(last cached day + 1)` through
  MYT-yesterday **and** always re-scrapes the trailing 3 days (marketplace income settles 1–2 days
  late), capped at `MAX_SPAN=14`. Args: `run.js 2026-06-01` (single day) or `run.js 2026-05-30 2026-06-02`
  (inclusive range). `ONLY=lazada,tiktok` env filters channels.
- **Merge, never clobber.** `upsertCache` keeps the existing value whenever a re-scrape returns 0/null,
  so a partially-failed scrape can't overwrite good data with zeros. `upsertRankings` skips entirely on
  an empty result rather than wiping the day's rows.
- **Auto-relogin.** On `NOT_LOGGED_IN`, `scrapers/auto-login.js` retries an unattended login using the
  platform creds in `.env` (known-device profile skips OTP); if OTP/captcha appears, fall back to
  `npm run login`.
- **Heartbeat / staleness.** A successful run writes `settings.last_scrape`. If *every* channel fails,
  the heartbeat is **left untouched on purpose** so the dashboard's per-channel "no data for Nd — login
  may have expired" warning surfaces instead of a falsely-green badge.
- **All dates are MYT (UTC+8).** "Today" on the dashboard is really *yesterday* (data lags a day).
- Always let the browser **close gracefully** (`cdp.closeBrowser()`) — it flushes cookies/session back
  to the profile. Hard-killing Chrome drops the logins.

## Key API Endpoints
- `GET /api/summary?period=today|mtd|ytd|<start>:<end>` — the main aggregate; fans out to every channel
  route in parallel and sums. `today` = yesterday MYT.
- `GET /api/{shopify,pos,shopee,lazada,tiktok}?start=&end=` — per-channel figure (`{revenue, orders, live}`).
- `GET /api/rankings?channel=&date=` — product rankings.
- `GET /api/manual` (CRUD) + `GET /api/manual/aggregate?channels=parkson,watsons&start=&end=` — manual entries.
- `GET /api/settings` / `POST` — key/value; **secret/token/password keys are redacted** on read.
- `GET /api/health` — **CORS-open** (`Access-Control-Allow-Origin: *`) so the SHERO Portal can read
  true status cross-origin.

## Environment Variables
`TURSO_URL`, `TURSO_TOKEN`, `SHOPIFY_STORE`, `SHOPIFY_TOKEN` (Admin API — note `render.yaml` uses the
OAuth `SHOPIFY_CLIENT_ID`/`SHOPIFY_CLIENT_SECRET` pair instead), `POS_API_URL`, `SHOPEE_FINANCE_PIN`,
and optional auto-login creds (`LAZADA_/TIKTOK_/SHOPEE_/SHOPIFY_ EMAIL`+`PASSWORD`). `PORT` (default 3200).

## Conventions
- Commit style: `feat:`, `fix:`, `style:` — short, imperative, no trailing period. Channel-scoped is
  common here (`feat(lazada): …`, `fix(shopee): …`).
- No TypeScript, no bundler. Keep the frontend a single HTML file.
- Migrations = idempotent `ALTER TABLE` in `server/db.js#init()`, wrapped in try/catch. Never destructive.
- Money = **REAL ringgit** in this app (see Data Model note); display `RM x.xx`. Dates ISO `YYYY-MM-DD`, MYT.
- Brand: SHERO red **`#B62726`** (ruled by Sher Min 2026-12-20), ink and cream — see **Design** below. Not `#DA0046`.

## Guardrails
- **Don't re-enable the in-process cron.** Scraping runs via the Windows Scheduled Task only.
- **Don't overwrite good data with zeros** — preserve the merge semantics in `upsertCache`/`upsertRankings`.
- **Don't hard-kill the scraper Chrome** — graceful close only, or the platform logins are lost.
- **Don't touch the heartbeat when a run produced no data** — it's how stale-data surfaces.
- Never log or expose platform passwords, finance PINs, or tokens; `/api/settings` already redacts them.
- Render auto-deploys **`master`** — verify before pushing.

## Design — the SHERO brand (2026-12-19)
Restyled with the `shero-brand` skill (Sher Min's ask: "the skill we used to make JUNG Pictures"). Every value comes
from that skill's `references/BRAND-LOCK.md`; change the lock first, then the tokens at the top of `index.html`.
- **Colours:** store cream `#FAF3EE`, ink `#181614`, SHERO red `#B62726`, gold `#D5B68C` on dark only. The lock's
  "one red" was RULED `#B62726` on 2026-12-20; the other SHERO apps still use `#DA0046` and move over one at a time.
- **Dark mode:** red text on near-black fails (2.8:1), so `--accent` turns gold; button backgrounds use `--fill`,
  which stays red in both (white on it 6.3:1). Never put a button on `--accent`.
- **Type:** Cormorant Garamond (headings, big numbers), Poppins (text, tables), Jost wide capitals (labels; the
  token is still called `--mono`). Cormorant's default figures are old-style, so `body` sets `lining-nums`.
- **Logo:** `client/public/brand/shero-wordmark-white.png`, a 600 px scale of `Shero Brand/logo/SHERO-wordmark_white.png`
  (never redrawn or retyped), shown 120 px wide — the lock's smallest on screen — on the black header and sign-in.
- Every text colour passes 4.5:1 on `--bg` and `--paper` in both themes (computed 2026-12-19); re-check when changing one.

## Sales analysis — the Analysis tab (2026-12)
Order-level analysis of **every** channel, built because the scrapers only give daily totals and
only see SHERO's own marketplaces. Two sources:
- **Flybear's "Every order" CSV** (hub.cubcore.com → Sales → Orders → Download CSV). Flybear is the
  warehouse for ALL channels, so one file holds Shopee, Lazada, Shopify, TikTok and the orders keyed
  straight into its system ("Direct"). Uploaded on the Analysis tab → `POST /api/orders/import`
  → `fb_orders` (one row per Flybear order, upsert by `FB-` id; also `npm run import:flybear -- <file>`,
  same code: `server/lib/import-orders.js`). Parser: `server/lib/flybear-csv.js`,
  test: `npm run test:flybear`. Flybear has no API and signs in by an emailed code, so there is no
  scraper: a person downloads and uploads (weekly is enough; re-uploading overlaps is safe).
- **Reseller invoices** from shero-invoicing → `reseller_invoices`, via `npm run sync:resellers`
  (`scripts/sync-resellers.js`, run on Sher Min's PC; SELECT-only on the invoicing database).

Rules that are easy to get wrong:
- **Direct orders are NOT SHERO's own buyers.** They are resellers' customers (Hoyiyo `SH-HYY…`, Oasis
  `SH-OASIS…` — both sell on their own Lives), Watsons restocks, and resends/gifts (`-RESEND`, `-GIFT`,
  `-SEND2`). They are never added to own-channel figures or a Live-night comparison. Unknown prefixes
  (`SH-ACD`, `SH-BAOMA`, `SH-INHOME`, `SH-TNGO`, `MSG`) show as "who is this?" until Sher Min names
  them — do not guess (`SH-ACD` is NOT assumed to be Ample Couture).
- **An invoice total is AFTER the reseller's commission.** Sales value / basket size uses the lines
  at selling price, SUM(quantity × unit price) (Sher Min, 2026-12-19). Void invoices and any invoice
  another one `corrects_invoice_id`s are skipped; drafts are skipped. The "All sales by month" table
  shows resellers before OR after commission (her ask, 2026-12-19), switch remembered per browser.
- **An invoice's month = the month it covers.** Invoices are dated the last day of that month
  ("settlement for 1–30 November", "HOYIYO November DO"). A re-issued invoice keeps the month of the
  one it `corrects_invoice_id`s — Oasis's 23 Aug Live was re-issued 22 Sep and is still August.
- **A month total needs nearly complete own-channel amounts.** "All sales" and the resellers' share
  show only when ≥90% of the month's ringgit own orders carry an amount (Oct 2026: 7%, so none).
  A Flybear order count stands in for a reseller's orders only when the loaded file covers the whole
  month (the first file starts 21 Sep, so September's 221 Hoyiyo orders are not the month's 552).
- **Merge, never clobber** (same rule as `upsertCache`): an export with a blank amount keeps the
  stored one. Blank ≠ 0 — a pending order has no amount yet.
- Ringgit sums count **MYR** orders that carry an amount; Shopee SG (SGD) is counted in orders only.
  Flybear has amounts only from Shopee/Lazada 27 Oct 2026, Shopify 5 Nov, TikTok 7 Nov.
- Time = when the order reached Flybear's system (`Date added (MYT)`), not when the buyer paid.
- The CSV carries no buyer names, addresses or phones. Keep it that way.

Endpoints: `POST /api/orders/import` (text/csv), `GET /api/orders/status`,
`GET /api/orders/analysis?start&end`, `GET /api/orders/monthly` (all sales by month, every cell
marked with the days it covers), `GET /api/orders/live?date&from&to&weeks` (a Live night vs the same
hours on the same weekday in the weeks before, own channels only).

## Known state / gaps (updated 2026-12-19)
- **Sign-in is live** (shared password, `DASHBOARD_PASSWORD`, PR #1 merged 2026-08-03): `/api/*` returns
  401 without the session cookie (checked on the live site 2026-12-19).
- **Lazada and TikTok have not been collected since late Jul / late Sep 2026.** Auto-login fails every
  night (`scrapers/logs/auto-login-*-failed-*.png`) while the run still logs "Scrape finished OK
  (exit 0)". Shopee still comes through. The Analysis tab reads Lazada/TikTok from Flybear instead.
- `render.yaml` still points `repo:` at the old `ai-shero/shero-dashboard`; the live remote is
  `Amber-Aspire-Sdn-Bhd/shero-dashboard`.
- Shopify is collected two ways (Admin API route + scraper) — know which path you're editing.
