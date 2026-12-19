// Load a Flybear "Every order" CSV from disk: `npm run import:flybear -- <file.csv>`.
// Same code as the Analysis tab's Upload button (server/lib/import-orders.js). Writes into this
// app's database: Turso when TURSO_URL is set (the live one, from .env), else the local shero.db.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { db, init } = require('../server/db');
const { importOrders } = require('../server/lib/import-orders');

(async () => {
  const file = process.argv[2];
  if (!file) throw new Error('Usage: npm run import:flybear -- <flybear-orders.csv>');
  await init();
  const s = await importOrders(db, fs.readFileSync(file, 'utf8'), path.basename(file));
  console.log(`[import-flybear] ${s.rows} orders read (${s.first_date} → ${s.last_date}): ${s.inserted} new, ${s.updated} updated.` +
    (s.problems.length ? ` ${s.problems.length} unreadable line(s): ${s.problems.join('; ')}` : ''));
  process.exit(0);
})().catch(e => { console.error('[import-flybear] FAILED:', e.message); process.exit(1); });
