// Sales analysis over Flybear's order export + SHERO's reseller invoices.
//
//   POST /api/orders/import      body = the Flybear "Every order" CSV (text/csv)
//   GET  /api/orders/status      what is loaded, last imports
//   GET  /api/orders/analysis    ?start=YYYY-MM-DD&end=YYYY-MM-DD
//   GET  /api/orders/live        ?date=YYYY-MM-DD&from=20&to=24&weeks=4
//
// "Own channels" = Shopee, Lazada, Shopify, TikTok: SHERO's own buyers. Direct orders are resellers'
// customers, restocks and resends, so they are reported apart and NEVER mixed into own-channel
// figures or a Live-night test. Ringgit sums use MYR orders only (Shopee SG orders are in SGD).
const express = require('express');
const router = express.Router();
const { db } = require('../db');
const { parseItems, refPrefix } = require('../lib/flybear-csv');
const { importOrders } = require('../lib/import-orders');

const OWN = ['shopee', 'lazada', 'shopify', 'tiktok'];
const r2 = n => Math.round((+n || 0) * 100) / 100;
const isoDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const fileName = h => { try { return decodeURIComponent(String(h || '')).slice(0, 200) || null; } catch (_) { return String(h || '').slice(0, 200) || null; } };

// ── Import ─────────────────────────────────────────────────────────────────
router.post('/import', express.text({ type: () => true, limit: '25mb' }), async (req, res) => {
  try {
    const summary = await importOrders(db, req.body, fileName(req.get('x-filename')));
    res.json({ ok: true, ...summary });
  } catch (e) {
    res.status(e.userError ? 400 : 500).json({ error: e.message, problems: e.problems });
  }
});

// ── Status ─────────────────────────────────────────────────────────────────
router.get('/status', async (req, res) => {
  const cov = await db.execute(`SELECT COUNT(*) n, MIN(added_date) first, MAX(added_date) last FROM fb_orders`);
  const amt = await db.execute(`SELECT channel, MIN(added_date) first FROM fb_orders WHERE product_sales IS NOT NULL GROUP BY channel`);
  const imp = await db.execute(`SELECT * FROM fb_imports ORDER BY id DESC LIMIT 5`);
  const rs = await db.execute(`SELECT COUNT(*) n, MIN(month) first, MAX(month) last, MAX(synced_at) synced FROM reseller_invoices`);
  res.json({
    orders: cov.rows[0], amounts_from: Object.fromEntries(amt.rows.map(r => [r.channel, r.first])),
    imports: imp.rows, resellers: rs.rows[0],
  });
});

async function ordersBetween(start, end) {
  const q = await db.execute({ sql: `SELECT * FROM fb_orders WHERE added_date >= ? AND added_date <= ?`, args: [start, end] });
  return q.rows;
}

function blank() { return { orders: 0, units: 0, priced: 0, sales: 0, paid: 0, sgd_orders: 0 }; }
function add(acc, o) {
  acc.orders++; acc.units += +o.units || 0;
  if (o.currency === 'SGD') acc.sgd_orders++;
  if (o.currency === 'MYR' && o.product_sales != null) {
    acc.priced++; acc.sales += +o.product_sales; acc.paid += +(o.buyer_paid || 0);
  }
}
function finish(acc) {
  return { ...acc, sales: r2(acc.sales), paid: r2(acc.paid), basket: acc.priced ? r2(acc.sales / acc.priced) : null };
}

// ── Analysis ───────────────────────────────────────────────────────────────
router.get('/analysis', async (req, res) => {
  const { start, end } = req.query;
  if (!isoDate(start) || !isoDate(end) || start > end) return res.status(400).json({ error: 'start and end (YYYY-MM-DD) required' });
  const rows = await ordersBetween(start, end);
  const own = rows.filter(o => OWN.includes(o.channel) && o.kind === 'sale');
  const direct = rows.filter(o => o.channel === 'direct');

  // By channel + total
  const byCh = Object.fromEntries(OWN.map(c => [c, blank()]));
  const total = blank();
  own.forEach(o => { add(byCh[o.channel], o); add(total, o); });

  // Per day, per channel (own) + direct sale orders
  const days = {};
  for (let d = new Date(start + 'T00:00:00Z'); d <= new Date(end + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) {
    const k = d.toISOString().slice(0, 10);
    days[k] = { date: k, direct: 0, ...Object.fromEntries(OWN.map(c => [c, { orders: 0, sales: 0 }])) };
  }
  own.forEach(o => { const d = days[o.added_date]; if (!d) return; d[o.channel].orders++; if (o.currency === 'MYR' && o.product_sales != null) d[o.channel].sales += +o.product_sales; });
  direct.forEach(o => { if (o.kind === 'sale' && days[o.added_date]) days[o.added_date].direct++; });
  const daily = Object.values(days).map(d => { OWN.forEach(c => { d[c].sales = r2(d[c].sales); }); return d; });

  // Hour of day and weekday (own channels)
  const hourly = Array.from({ length: 24 }, (_, h) => ({ hour: h, orders: 0, sales: 0 }));
  own.forEach(o => { const h = hourly[o.added_hour]; if (!h) return; h.orders++; if (o.currency === 'MYR' && o.product_sales != null) h.sales += +o.product_sales; });
  hourly.forEach(h => { h.sales = r2(h.sales); });
  const wd = Array.from({ length: 7 }, (_, i) => ({ weekday: i, days: 0, orders: 0, sales: 0 }));
  Object.keys(days).forEach(k => { wd[new Date(k + 'T00:00:00Z').getUTCDay()].days++; });
  own.forEach(o => { const w = wd[new Date(o.added_date + 'T00:00:00Z').getUTCDay()]; w.orders++; if (o.currency === 'MYR' && o.product_sales != null) w.sales += +o.product_sales; });
  const weekday = wd.map(w => ({ weekday: w.weekday, days: w.days, avg_orders: w.days ? r2(w.orders / w.days) : 0, avg_sales: w.days ? r2(w.sales / w.days) : 0 }));

  // Top products by units (own channels). SKU only: Flybear's export has no product names.
  const sku = {};
  own.forEach(o => parseItems(o.items).forEach(({ sku: s, qty }) => {
    const k = sku[s] || (sku[s] = { sku: s, qty: 0, orders: 0, ...Object.fromEntries(OWN.map(c => [c, 0])) });
    k.qty += qty; k.orders++; k[o.channel] += qty;
  }));
  const topSkus = Object.values(sku).sort((a, b) => b.qty - a.qty).slice(0, 20);

  // Direct orders by who they belong to (unnamed senders shown by their reference prefix)
  const ds = {};
  direct.forEach(o => {
    const key = o.seller === 'other' ? `other:${refPrefix(o.reference)}` : o.seller;
    const d = ds[key] || (ds[key] = { key, seller: o.seller, prefix: o.seller === 'other' ? refPrefix(o.reference) : null, sale_orders: 0, units: 0, resend: 0, gift: 0, send: 0, add: 0 });
    if (o.kind === 'sale') { d.sale_orders++; d.units += +o.units || 0; } else d[o.kind] = (d[o.kind] || 0) + 1;
  });
  const directBySeller = Object.values(ds).sort((a, b) => b.sale_orders - a.sale_orders);

  // Resellers: invoices in the months this range touches, and Flybear's order count per seller-month
  const m0 = start.slice(0, 7), m1 = end.slice(0, 7);
  const inv = await db.execute({ sql: `SELECT * FROM reseller_invoices WHERE month >= ? AND month <= ? ORDER BY month, seller`, args: [m0, m1] });
  const fbMonth = await db.execute({
    sql: `SELECT seller, substr(added_date,1,7) month, COUNT(*) n, SUM(units) u FROM fb_orders
          WHERE channel='direct' AND kind='sale' AND substr(added_date,1,7) >= ? AND substr(added_date,1,7) <= ?
          GROUP BY seller, month`, args: [m0, m1] });
  const fbm = Object.fromEntries(fbMonth.rows.map(r => [`${r.seller}|${r.month}`, r]));
  const span = (await db.execute(`SELECT MIN(added_date) first, MAX(added_date) last FROM fb_orders`)).rows[0] || {};
  const lastOf = mo => { const [y, m] = mo.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
  const resellers = inv.rows.map(r => {
    // Flybear's count is the month's only when the loaded orders cover the whole month.
    const f = span.first && span.first <= `${r.month}-01` && span.last >= lastOf(r.month) ? fbm[`${r.seller}|${r.month}`] : null;
    // Orders: the invoice's own count where it states one (Oasis), else Flybear's (Hoyiyo ships each order).
    const orders = r.orders != null ? +r.orders : (r.seller === 'hoyiyo' && f ? +f.n : null);
    return { ...r, gross: r2(r.gross), billed: r2(r.billed), commission: r2(r.gross - r.billed),
      orders, orders_source: r.orders != null ? 'invoice' : (orders != null ? 'flybear' : null),
      basket: orders ? r2(r.gross / orders) : null };
  });

  res.json({
    start, end,
    total: finish(total),
    channels: OWN.map(c => ({ channel: c, ...finish(byCh[c]) })),
    daily, hourly, weekday, topSkus, directBySeller, resellers,
    notes: [
      'Time is when the order reached Flybear\'s warehouse system, which is usually within minutes of the buyer paying.',
      'Ringgit figures count MYR orders that already carry an amount; pending orders get their amount on a later import.',
    ],
  });
});

// ── All sales by month ─────────────────────────────────────────────────────
// Own channels from Flybear + resellers from their month-end invoices, before AND after commission.
// Every own-channel cell says which days of its month carry amounts, so a part month is never read
// as a whole one (Flybear has ringgit only from late Oct / early Nov 2026).
const RESELLERS = ['hoyiyo', 'ample_couture', 'oasis'];
router.get('/monthly', async (req, res) => {
  const ph = OWN.map(() => '?').join(',');
  const [own, cov, amt, inv, dir] = await Promise.all([
    db.execute({ sql: `SELECT substr(added_date,1,7) month, channel, COUNT(*) orders,
        SUM(CASE WHEN currency='MYR' AND product_sales IS NOT NULL THEN 1 ELSE 0 END) priced,
        SUM(CASE WHEN currency='MYR' AND product_sales IS NOT NULL THEN product_sales ELSE 0 END) sales,
        SUM(CASE WHEN currency='SGD' THEN 1 ELSE 0 END) sgd_orders
      FROM fb_orders WHERE kind='sale' AND channel IN (${ph}) GROUP BY month, channel`, args: OWN }),
    db.execute(`SELECT MIN(added_date) first, MAX(added_date) last FROM fb_orders`),
    db.execute(`SELECT channel, MIN(added_date) first FROM fb_orders WHERE product_sales IS NOT NULL GROUP BY channel`),
    db.execute(`SELECT month, seller, COUNT(*) invoices, SUM(gross) gross, SUM(billed) billed,
        SUM(orders) orders, COUNT(orders) orders_n, GROUP_CONCAT(invoice_number, ', ') numbers
      FROM reseller_invoices GROUP BY month, seller`),
    db.execute(`SELECT substr(added_date,1,7) month, seller, COUNT(*) n FROM fb_orders
      WHERE channel='direct' AND kind='sale' GROUP BY month, seller`),
  ]);
  const loaded = cov.rows[0] || {};
  const amountsFrom = Object.fromEntries(amt.rows.map(r => [r.channel, r.first]));
  const ownBy = Object.fromEntries(own.rows.map(r => [`${r.month}|${r.channel}`, r]));
  const invBy = Object.fromEntries(inv.rows.map(r => [`${r.month}|${r.seller}`, r]));
  const dirBy = Object.fromEntries(dir.rows.map(r => [`${r.month}|${r.seller}`, +r.n]));

  const ms = [...own.rows.map(r => r.month), ...inv.rows.map(r => r.month)].filter(Boolean).sort();
  if (!ms.length) return res.json({ months: [], amounts_from: amountsFrom, loaded });
  const list = [];
  for (let [y, m] = ms[0].split('-').map(Number); `${y}-${String(m).padStart(2, '0')}` <= ms[ms.length - 1]; m === 12 ? (y++, m = 1) : m++) {
    list.push(`${y}-${String(m).padStart(2, '0')}`);
  }
  const lastDay = mo => { const [y, m] = mo.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
  const thisMonth = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 7);   // MYT

  const months = list.map(month => {
    const mStart = `${month}-01`, mEnd = lastDay(month);
    const channels = {};
    let sales = 0, orders = 0;
    const covers = [];
    for (const c of OWN) {
      const r = ownBy[`${month}|${c}`] || { orders: 0, priced: 0, sales: 0, sgd_orders: 0 };
      let cover, from = null, to = null;
      if (!loaded.first || loaded.last < mStart || loaded.first > mEnd) cover = 'none';
      else {
        const af = amountsFrom[c];
        from = [mStart, loaded.first, af || '9999-12-31'].sort().pop();
        to = [mEnd, loaded.last].sort()[0];
        cover = !af || from > to ? 'no_amounts' : (from > mStart || to < mEnd ? 'part' : 'full');
      }
      const x = { orders: +r.orders, priced: +r.priced, sales: r2(r.sales), sgd_orders: +r.sgd_orders, cover, from, to };
      channels[c] = x; covers.push(cover);
      if (cover === 'full' || cover === 'part') sales += x.sales;
      orders += x.orders;
    }
    const ownCover = covers.every(c => c === 'none') ? 'none'
      : covers.every(c => c === 'none' || c === 'no_amounts') ? 'no_amounts'
      : covers.every(c => c === 'full') ? 'full' : 'part';
    const resellers = {};
    for (const s of RESELLERS) {
      const i = invBy[`${month}|${s}`], fb = dirBy[`${month}|${s}`] || 0;
      // Flybear's count is the month's only when the loaded orders cover the whole month.
      const fbWhole = loaded.first && loaded.first <= mStart && loaded.last >= mEnd;
      if (i) {
        // Orders: the invoice's own count where it states one (Oasis), else Flybear's (Hoyiyo ships each order).
        const ords = +i.orders_n > 0 ? +i.orders : (s === 'hoyiyo' && fb && fbWhole ? fb : null);
        resellers[s] = { invoiced: true, gross: r2(i.gross), billed: r2(i.billed), commission: r2(i.gross - i.billed),
          orders: ords, orders_source: +i.orders_n > 0 ? 'invoice' : (ords != null ? 'flybear' : null),
          invoices: +i.invoices, numbers: i.numbers };
      } else if (fb) resellers[s] = { invoiced: false, flybear_orders: fb };
    }
    return { month, in_progress: month >= thisMonth,
      own: { cover: ownCover, sales: r2(sales), orders, channels }, resellers };
  }).reverse();

  res.json({ months, amounts_from: amountsFrom, loaded });
});

// ── Live night vs normal nights ────────────────────────────────────────────
// The same hours on the same weekday in the N weeks before, own channels only.
router.get('/live', async (req, res) => {
  const date = req.query.date;
  const from = Math.max(0, Math.min(23, parseInt(req.query.from ?? '20', 10)));
  const to = Math.max(from + 1, Math.min(24, parseInt(req.query.to ?? '24', 10)));
  const weeks = Math.max(1, Math.min(8, parseInt(req.query.weeks ?? '4', 10)));
  if (!isoDate(date)) return res.status(400).json({ error: 'date (YYYY-MM-DD) required' });
  const shift = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  const base = Array.from({ length: weeks }, (_, i) => shift(date, -7 * (i + 1)));
  const q = await db.execute({
    sql: `SELECT * FROM fb_orders WHERE added_date IN (${[date, ...base].map(() => '?').join(',')})
          AND added_hour >= ? AND added_hour < ? AND kind = 'sale'`,
    args: [date, ...base, from, to] });
  const own = q.rows.filter(o => OWN.includes(o.channel));
  const night = Object.fromEntries(OWN.map(c => [c, blank()]));
  const usual = Object.fromEntries(OWN.map(c => [c, blank()]));
  const nightT = blank(), usualT = blank();
  const hours = Array.from({ length: to - from }, (_, i) => ({ hour: from + i, night: 0, usual: 0 }));
  own.forEach(o => {
    const isNight = o.added_date === date;
    add((isNight ? night : usual)[o.channel], o); add(isNight ? nightT : usualT, o);
    const h = hours[o.added_hour - from]; if (h) h[isNight ? 'night' : 'usual']++;
  });
  const avg = a => { const f = finish(a); return { ...f, orders: r2(f.orders / weeks), units: r2(f.units / weeks), sales: r2(f.sales / weeks), paid: r2(f.paid / weeks) }; };
  const haveBase = await db.execute({ sql: `SELECT COUNT(DISTINCT added_date) n FROM fb_orders WHERE added_date IN (${base.map(() => '?').join(',')})`, args: base });
  hours.forEach(h => { h.usual = r2(h.usual / weeks); });
  res.json({
    date, from, to, weeks, baseline_dates: base, baseline_days_loaded: +haveBase.rows[0].n,
    night: { total: finish(nightT), channels: OWN.map(c => ({ channel: c, ...finish(night[c]) })) },
    usual: { total: avg(usualT), channels: OWN.map(c => ({ channel: c, ...avg(usual[c]) })) },
    hours,
  });
});

module.exports = router;
