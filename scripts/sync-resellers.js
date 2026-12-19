// Copy SHERO's monthly reseller invoices from shero-invoicing into this dashboard's
// reseller_invoices table. Run on Sher Min's PC (like the scrapers): `npm run sync:resellers`.
//
// READ ONLY on the invoicing side: SELECT statements only. It reads the invoicing app's own
// database credentials from INVOICING_ENV (default: ../shero-invoicing/.env) and writes into
// this app's database (Turso when TURSO_URL is set, else the local shero.db).
//
// Rules (Sher Min, 2026-12-19):
//  - An invoice total is AFTER the reseller's commission. The sales value BEFORE commission is the
//    invoice lines at their selling price: SUM(quantity × unit price). Free gifts are RM0 lines.
//  - Skip void invoices and any invoice that another invoice corrects (the replacement counts).
//  - Orders: only where the invoice states them ("71 customer orders" on Oasis invoices).
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { createClient } = require('@libsql/client');
const { db, init } = require('../server/db');

const SELLERS = { HSI: 'hoyiyo', AC: 'ample_couture', OS: 'oasis' };

function readEnv(file) {
  const env = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m) env[m[1]] = m[2].trim().replace(/^"|"$/g, '');
  }
  return env;
}

(async () => {
  const envFile = process.env.INVOICING_ENV || path.join(__dirname, '..', '..', 'shero-invoicing', '.env');
  const ienv = readEnv(envFile);
  if (!ienv.TURSO_URL || !ienv.TURSO_TOKEN) throw new Error(`No TURSO_URL/TURSO_TOKEN in ${envFile}`);
  const inv = createClient({ url: ienv.TURSO_URL, authToken: ienv.TURSO_TOKEN });

  const codes = Object.keys(SELLERS);
  const q = await inv.execute({
    sql: `SELECT i.id, i.invoice_number, i.issue_date, i.total_cents, i.notes, cl.short_code,
            SUM(ii.quantity * ii.unit_price_cents) AS gross_cents,
            SUM(ii.quantity) AS units,
            SUM(CASE WHEN ii.unit_price_cents = 0 THEN ii.quantity ELSE 0 END) AS free_units
          FROM invoices i
          JOIN clients cl ON cl.id = i.client_id
          JOIN invoice_items ii ON ii.invoice_id = i.id
          WHERE cl.short_code IN (${codes.map(() => '?').join(',')})
            AND i.status NOT IN ('void', 'draft')
            AND i.invoice_number IS NOT NULL
            AND i.id NOT IN (SELECT corrects_invoice_id FROM invoices WHERE corrects_invoice_id IS NOT NULL)
          GROUP BY i.id
          ORDER BY i.issue_date`,
    args: codes,
  });

  // A re-issued invoice keeps the month of the invoice it replaces: Oasis's 23 Aug Live was
  // re-issued on 22 Sep and is still August's sale. Invoices are dated the last day of the
  // month they cover, so the first invoice in a correction chain names the month.
  const chain = await inv.execute({
    sql: `SELECT i.id, i.corrects_invoice_id, i.issue_date FROM invoices i JOIN clients cl ON cl.id = i.client_id
          WHERE cl.short_code IN (${codes.map(() => '?').join(',')})`, args: codes });
  const byId = new Map(chain.rows.map(r => [Number(r.id), r]));
  const monthOf = r => {
    let cur = byId.get(Number(r.id)) || r;
    for (let hops = 0; cur.corrects_invoice_id != null && byId.has(Number(cur.corrects_invoice_id)) && hops < 20; hops++) {
      cur = byId.get(Number(cur.corrects_invoice_id));
    }
    return String(cur.issue_date).slice(0, 7);
  };

  await init();
  let n = 0;
  for (const r of q.rows) {
    const m = String(r.notes || '').match(/(\d[\d,]*)\s+customer orders/i);
    const orders = m ? +m[1].replace(/,/g, '') : null;
    await db.execute({
      sql: `INSERT INTO reseller_invoices (invoice_number, seller, issue_date, month, gross, billed, units, free_units, orders, note, synced_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
            ON CONFLICT(invoice_number) DO UPDATE SET seller=excluded.seller, issue_date=excluded.issue_date,
              month=excluded.month, gross=excluded.gross, billed=excluded.billed, units=excluded.units,
              free_units=excluded.free_units, orders=excluded.orders, note=excluded.note, synced_at=datetime('now')`,
      args: [r.invoice_number, SELLERS[r.short_code], r.issue_date, monthOf(r),
        Math.round(+r.gross_cents) / 100, +r.total_cents / 100, Math.round(+r.units), Math.round(+r.free_units),
        orders, String(r.notes || '').split('\n')[0].slice(0, 300)],
    });
    n++;
  }
  // An invoice voided or corrected since the last sync must leave the dashboard too.
  const keep = q.rows.map(r => r.invoice_number);
  const gone = await db.execute(`SELECT invoice_number FROM reseller_invoices`);
  const stale = gone.rows.map(r => r.invoice_number).filter(x => !keep.includes(x));
  for (const s of stale) await db.execute({ sql: `DELETE FROM reseller_invoices WHERE invoice_number = ?`, args: [s] });
  console.log(`[sync-resellers] ${n} invoice(s) synced, ${stale.length} removed (void or corrected since).`);
  process.exit(0);
})().catch(e => { console.error('[sync-resellers] FAILED:', e.message); process.exit(1); });
