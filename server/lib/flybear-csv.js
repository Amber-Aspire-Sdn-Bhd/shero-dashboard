// Flybear "Every order" CSV (hub.cubcore.com → Sales → Orders → Download CSV) → order rows.
//
// The export carries NO buyer names, addresses or phones — only the order, its channel, the
// products and the money. Keep it that way: never add a column here that identifies a person.
//
// Flybear is the one place that sees EVERY channel's orders (Shopee, Lazada, Shopify, TikTok and
// the orders keyed straight into its warehouse system, "Direct"). Direct orders are NOT SHERO's
// own buyers: they are resellers' customers (Hoyiyo's and Oasis's own Lives, Ample Couture's
// counter), Watsons restocks, and resends/gifts. They have no ringgit in Flybear; the money is
// SHERO's monthly invoice to the reseller (see scripts/sync-resellers.js).

const HEADER = [
  'Date added (MYT)', 'Order', 'Marketplace', 'Marketplace order', 'Reference', 'Status', 'Returned',
  'Items', 'Units', 'Currency', 'Product price', 'Your discounts', 'Product sales', 'Platform vouchers',
  'Shipping', 'Tax', 'What buyer paid', 'Your discount %', 'Free gift',
];

const CHANNELS = { SHOPEE: 'shopee', LAZADA: 'lazada', SHOPIFY: 'shopify', TIKTOK_SHOP: 'tiktok', 'N/A': 'direct', '': 'direct' };

// Minimal RFC 4180 parser: quoted fields, doubled quotes, CRLF or LF.
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', i = 0, q = false;
  const s = String(text || '').replace(/^﻿/, '');
  while (i < s.length) {
    const c = s[i];
    if (q) {
      if (c === '"') { if (s[i + 1] === '"') { field += '"'; i += 2; continue; } q = false; i++; continue; }
      field += c; i++; continue;
    }
    if (c === '"') { q = true; i++; continue; }
    if (c === ',') { row.push(field); field = ''; i++; continue; }
    if (c === '\r') { i++; continue; }
    if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; i++; continue; }
    field += c; i++;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.length > 1 || (r[0] || '').trim() !== '');
}

// Money: '' → null (Flybear has no amount yet: pending, or before it started recording amounts).
// Spreadsheet-escaped values arrive as "'-10" — strip the leading apostrophe.
function num(v) {
  const t = String(v == null ? '' : v).trim().replace(/^'/, '').replace(/,/g, '');
  if (t === '') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

// Who the order belongs to. Marketplace orders are SHERO's own buyers.
// Direct orders are told apart by the warehouse reference SHERO's team keys in.
function sellerFor(channel, reference) {
  if (channel !== 'direct') return 'shero';
  const r = String(reference || '').toUpperCase();
  if (r.includes('HYY')) return 'hoyiyo';
  if (r.includes('OASIS')) return 'oasis';
  if (r.includes('AMPLE')) return 'ample_couture';             // SH-ACD… is NOT assumed to be Ample Couture
  if (r.includes('WATSONS')) return 'watsons';
  if (/^SH-?(SHOP)?\d{4,}/.test(r)) return 'shero';      // a website order sent again (SH14664-SEND)
  return 'other';                                        // BAOMA, INHOME, TNGO, MSG … — ask before naming
}

// "SH-BAOMA201026-1" → "SH-BAOMA", "MSG051026-002" → "MSG": how an unnamed Direct sender is shown.
function refPrefix(reference) {
  const m = String(reference || '').toUpperCase().match(/^[A-Z][A-Z-]*?(?=-?\d)/);
  return m ? m[0].replace(/-$/, '') : (reference ? String(reference).toUpperCase() : '');
}

// What kind of shipment it is. Only 'sale' counts as a sale.
function kindFor(channel, reference) {
  if (channel !== 'direct') return 'sale';
  const r = String(reference || '').toUpperCase();
  if (r.includes('RESEND')) return 'resend';
  if (r.includes('GIFT')) return 'gift';
  if (/-ADD\b|-ADD$/.test(r)) return 'add';
  if (/-SEND\d*$/.test(r)) return 'send';                     // -SEND, -SEND2: a parcel sent again
  const s = sellerFor(channel, reference);
  return s === 'shero' ? 'send' : 'sale';
}

// "2x 9913202615006 + 1x SHPSB-E05" → [{sku, qty}]
function parseItems(items) {
  return String(items || '').split('+').map(p => p.trim()).filter(Boolean).map(p => {
    const m = p.match(/^(\d+)\s*x\s+(.+)$/i);
    return m ? { sku: m[2].trim(), qty: +m[1] } : { sku: p, qty: 1 };
  });
}

function parseFlybearCsv(text) {
  const rows = parseCsv(text);
  if (!rows.length) throw new Error('The file is empty.');
  const head = rows[0].map(h => h.trim());
  const missing = HEADER.filter(h => !head.includes(h));
  if (missing.length) {
    throw new Error(`This is not Flybear's "Every order" CSV — missing column(s): ${missing.join(', ')}`);
  }
  const ix = Object.fromEntries(HEADER.map(h => [h, head.indexOf(h)]));
  const g = (r, h) => (r[ix[h]] == null ? '' : String(r[ix[h]]).trim());
  const out = [], problems = [];
  rows.slice(1).forEach((r, n) => {
    const orderId = g(r, 'Order');
    const addedAt = g(r, 'Date added (MYT)');
    if (!/^FB-\d+$/.test(orderId) || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(addedAt)) {
      problems.push(`row ${n + 2}: unreadable order or date`);
      return;
    }
    const mk = g(r, 'Marketplace').toUpperCase();
    const channel = CHANNELS[mk] || mk.toLowerCase();
    const reference = g(r, 'Reference');
    out.push({
      order_id: orderId,
      added_at: addedAt.slice(0, 16),
      added_date: addedAt.slice(0, 10),
      added_hour: +addedAt.slice(11, 13),
      channel,
      mkt_order: g(r, 'Marketplace order') === 'N/A' ? null : (g(r, 'Marketplace order') || null),
      reference: reference || null,
      seller: sellerFor(channel, reference),
      kind: kindFor(channel, reference),
      status: g(r, 'Status') || null,
      returned: g(r, 'Returned') || null,
      items: g(r, 'Items') || null,
      units: num(g(r, 'Units')) || 0,
      currency: g(r, 'Currency') || null,
      product_price: num(g(r, 'Product price')),
      your_discounts: num(g(r, 'Your discounts')),
      product_sales: num(g(r, 'Product sales')),
      platform_vouchers: num(g(r, 'Platform vouchers')),
      shipping: num(g(r, 'Shipping')),
      tax: num(g(r, 'Tax')),
      buyer_paid: num(g(r, 'What buyer paid')),
      discount_pct: num(g(r, 'Your discount %')),
      free_gift: g(r, 'Free gift') ? 1 : 0,
    });
  });
  return { rows: out, problems };
}

module.exports = { HEADER, parseCsv, parseFlybearCsv, parseItems, sellerFor, kindFor, refPrefix, num };
