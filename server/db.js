require('dotenv').config();
const { createClient } = require('@libsql/client');
const path = require('path');

if (process.env.SSL_INSECURE === 'true') process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

let db;

if (process.env.TURSO_URL && process.env.TURSO_TOKEN) {
  db = createClient({ url: process.env.TURSO_URL, authToken: process.env.TURSO_TOKEN });
} else {
  db = createClient({ url: `file:${path.join(__dirname, '..', 'shero.db')}` });
}

async function init() {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS manual_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL,
      entry_date TEXT NOT NULL,
      revenue REAL NOT NULL DEFAULT 0,
      orders INTEGER NOT NULL DEFAULT 0,
      notes TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(channel, entry_date)
    )
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS cached_data (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL,
      entry_date TEXT NOT NULL,
      revenue REAL NOT NULL DEFAULT 0,
      orders INTEGER NOT NULL DEFAULT 0,
      ad_spend REAL DEFAULT 0,
      fetched_at TEXT DEFAULT (datetime('now')),
      UNIQUE(channel, entry_date)
    )
  `);

  // Shopify extended metrics columns
  const shopifyCols = [
    'gross_sales REAL', 'discounts REAL', 'returns REAL', 'net_sales REAL',
    'shipping_charges REAL', 'return_fees REAL', 'taxes REAL',
    'orders_fulfilled INTEGER', 'avg_order_value REAL',
    'sessions INTEGER', 'conversion_rate REAL', 'returning_customer_rate REAL'
  ];
  for (const col of shopifyCols) {
    try { await db.execute(`ALTER TABLE cached_data ADD COLUMN ${col}`); } catch (_) {}
  }

  // Shopee extended metrics columns
  const shopeeCols = ['clicks INTEGER', 'roas REAL'];
  for (const col of shopeeCols) {
    try { await db.execute(`ALTER TABLE cached_data ADD COLUMN ${col}`); } catch (_) {}
  }

  await db.execute(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now'))
    )
  `);

  // Per-product daily units-sold rankings (one row per channel/date/rank).
  // Populated by the scrapers' productRankings output; top N per channel per day.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS product_rankings (
      channel TEXT NOT NULL,
      entry_date TEXT NOT NULL,
      rank INTEGER NOT NULL,
      product_name TEXT NOT NULL,
      units INTEGER,
      revenue REAL,
      sku TEXT,
      fetched_at TEXT DEFAULT (datetime('now')),
      UNIQUE(channel, entry_date, rank)
    )
  `);
  await db.execute(`
    CREATE INDEX IF NOT EXISTS idx_product_rankings_lookup
      ON product_rankings (channel, entry_date)
  `);

  // ── Sales analysis (2026-12) ────────────────────────────────────────────
  // One row per Flybear order, from the "Every order" CSV (server/lib/flybear-csv.js).
  // Every channel in one place; no buyer details exist in the source and none are kept.
  // Money is REAL ringgit like the rest of this app; NULL = Flybear had no amount yet.
  await db.execute(`
    CREATE TABLE IF NOT EXISTS fb_orders (
      order_id TEXT PRIMARY KEY,
      added_at TEXT NOT NULL,
      added_date TEXT NOT NULL,
      added_hour INTEGER NOT NULL,
      channel TEXT NOT NULL,
      mkt_order TEXT,
      reference TEXT,
      seller TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT,
      returned TEXT,
      items TEXT,
      units INTEGER NOT NULL DEFAULT 0,
      currency TEXT,
      product_price REAL,
      your_discounts REAL,
      product_sales REAL,
      platform_vouchers REAL,
      shipping REAL,
      tax REAL,
      buyer_paid REAL,
      discount_pct REAL,
      free_gift INTEGER DEFAULT 0,
      first_seen TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )
  `);
  await db.execute(`CREATE INDEX IF NOT EXISTS idx_fb_orders_date ON fb_orders (added_date, channel)`);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS fb_imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filename TEXT,
      rows INTEGER, inserted INTEGER, updated INTEGER,
      first_date TEXT, last_date TEXT,
      imported_at TEXT DEFAULT (datetime('now'))
    )
  `);

  // SHERO's monthly invoices to its resellers, copied from shero-invoicing by
  // scripts/sync-resellers.js. billed = what SHERO charged (after the reseller's
  // commission); gross = the same goods at the selling price (before commission).
  await db.execute(`
    CREATE TABLE IF NOT EXISTS reseller_invoices (
      invoice_number TEXT PRIMARY KEY,
      seller TEXT NOT NULL,
      issue_date TEXT NOT NULL,
      month TEXT NOT NULL,
      gross REAL NOT NULL,
      billed REAL NOT NULL,
      units INTEGER,
      free_units INTEGER,
      orders INTEGER,
      note TEXT,
      synced_at TEXT DEFAULT (datetime('now'))
    )
  `);
}

module.exports = { db, init };
