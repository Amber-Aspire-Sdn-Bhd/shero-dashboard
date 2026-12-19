// Load a Flybear "Every order" CSV into fb_orders. Shared by the Analysis tab's upload
// (POST /api/orders/import) and the command line (scripts/import-flybear.js), so both
// follow the same rules:
//  - one row per Flybear order (FB- id); a re-upload of overlapping dates updates, never duplicates;
//  - merge, never clobber: a money column a later export leaves blank keeps the stored value
//    (a pending order has no amount yet; blank is not zero).
const { parseFlybearCsv } = require('./flybear-csv');

const COLS = ['order_id', 'added_at', 'added_date', 'added_hour', 'channel', 'mkt_order', 'reference', 'seller',
  'kind', 'status', 'returned', 'items', 'units', 'currency', 'product_price', 'your_discounts', 'product_sales',
  'platform_vouchers', 'shipping', 'tax', 'buyer_paid', 'discount_pct', 'free_gift'];
const KEEP_IF_NULL = new Set(['product_price', 'your_discounts', 'product_sales', 'platform_vouchers', 'shipping',
  'tax', 'buyer_paid', 'discount_pct', 'currency']);

function userError(message, problems) {
  const e = new Error(message); e.userError = true; e.problems = problems; return e;
}

async function importOrders(db, text, filename) {
  let parsed;
  try { parsed = parseFlybearCsv(text); } catch (e) { throw userError(e.message); }
  const { rows, problems } = parsed;
  if (!rows.length) throw userError('No orders found in the file.', problems);

  const existing = new Set();
  for (let i = 0; i < rows.length; i += 400) {
    const ids = rows.slice(i, i + 400).map(r => r.order_id);
    const q = await db.execute({ sql: `SELECT order_id FROM fb_orders WHERE order_id IN (${ids.map(() => '?').join(',')})`, args: ids });
    q.rows.forEach(r => existing.add(r.order_id));
  }

  const set = COLS.filter(c => c !== 'order_id').map(c =>
    KEEP_IF_NULL.has(c) ? `${c} = COALESCE(excluded.${c}, fb_orders.${c})` : `${c} = excluded.${c}`).join(', ');
  const sql = `INSERT INTO fb_orders (${COLS.join(', ')}) VALUES (${COLS.map(() => '?').join(', ')})
               ON CONFLICT(order_id) DO UPDATE SET ${set}, updated_at = datetime('now')`;
  for (let i = 0; i < rows.length; i += 200) {
    await db.batch(rows.slice(i, i + 200).map(r => ({ sql, args: COLS.map(c => r[c] ?? null) })), 'write');
  }

  const dates = rows.map(r => r.added_date).sort();
  const inserted = rows.filter(r => !existing.has(r.order_id)).length;
  const summary = {
    rows: rows.length, inserted, updated: rows.length - inserted,
    first_date: dates[0], last_date: dates[dates.length - 1], problems: problems.slice(0, 20),
  };
  await db.execute({
    sql: `INSERT INTO fb_imports (filename, rows, inserted, updated, first_date, last_date) VALUES (?, ?, ?, ?, ?, ?)`,
    args: [filename || null, summary.rows, inserted, summary.updated, summary.first_date, summary.last_date],
  });
  return summary;
}

module.exports = { importOrders };
