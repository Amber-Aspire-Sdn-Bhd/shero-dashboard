// node scripts/test-flybear-csv.js — checks the Flybear CSV parser against planted cases.
const assert = require('assert');
const f = require('../server/lib/flybear-csv');
const H = f.HEADER.join(',');
let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; };

// 1. A wrong file is refused, not half-read.
assert.throws(() => f.parseFlybearCsv('a,b,c\n1,2,3'), /not Flybear/); n++;
assert.throws(() => f.parseFlybearCsv(''), /empty/); n++;

// 2. Marketplace orders are SHERO's own sales; amounts parse; a blank amount stays null (not 0).
const csv = [H,
  '2026-12-19 17:23,FB-1,LAZADA,5180,,Pending,,1x A + 2x B,3,MYR,263.34,38.18,225.16,21.33,0,0,203.83,14,',
  '2026-12-19 22:04,FB-2,SHOPEE,2612,,Pending,,1x A,1,,,,,,,,,,',
  '2026-11-06 14:34,FB-3,SHOPIFY,1898,SH14565,Handed Over,,1x C,1,MYR,254.1,264.1,"\'-10",0,0,0,0,104,',
  '2026-12-18 22:01,FB-4,N/A,N/A,SH-HYY181226-7,Packed,,2x D,4,,,,,,,,,,',
  '2026-12-18 22:01,FB-5,N/A,N/A,SH-HYY141226-23-RESEND,Packed,,1x D,1,,,,,,,,,,',
  '2026-10-28 10:00,FB-6,N/A,N/A,SH-INHOME281026-3-SEND2,Packed,,1x D,1,,,,,,,,,,',
  '2026-11-11 10:00,FB-7,N/A,N/A,SH-ACD111126-1,Packed,,1x D,1,,,,,,,,,,',
  '2026-11-02 23:31,FB-8,SHOPEE,2611,,Handed Over,,1x E,1,SGD,43.24,20.74,22.5,0,0,0,22.5,48,',
  'garbage line,,,',
].join('\r\n');
const { rows, problems } = f.parseFlybearCsv(csv);
const by = Object.fromEntries(rows.map(r => [r.order_id, r]));
ok(rows.length === 8 && problems.length === 1, 'eight orders, one unreadable line reported');
ok(by['FB-1'].channel === 'lazada' && by['FB-1'].seller === 'shero' && by['FB-1'].kind === 'sale', 'lazada = own sale');
ok(by['FB-1'].product_sales === 225.16 && by['FB-1'].added_hour === 17 && by['FB-1'].added_date === '2026-12-19', 'amount, hour, date');
ok(by['FB-2'].product_sales === null && by['FB-2'].currency === null, 'pending order: amount is null, not 0');
ok(by['FB-3'].product_sales === -10, "spreadsheet-escaped \"'-10\" reads as -10");
ok(by['FB-4'].channel === 'direct' && by['FB-4'].seller === 'hoyiyo' && by['FB-4'].kind === 'sale', 'Hoyiyo order');
ok(by['FB-5'].kind === 'resend', 'RESEND is not a sale');
ok(by['FB-6'].seller === 'other' && by['FB-6'].kind === 'send', 'SEND2 is a re-send, unnamed sender stays "other"');
ok(by['FB-7'].seller === 'other', 'SH-ACD is NOT assumed to be Ample Couture');
ok(by['FB-8'].currency === 'SGD', 'Shopee SG keeps its currency');
ok(f.refPrefix('SH-BAOMA201026-1') === 'SH-BAOMA' && f.refPrefix('MSG051026-002') === 'MSG', 'reference prefix');
ok(JSON.stringify(f.parseItems('2x A + 1x B-C')) === JSON.stringify([{ sku: 'A', qty: 2 }, { sku: 'B-C', qty: 1 }]), 'items split');

// 3. No column that identifies a person can sneak in.
const keys = Object.keys(rows[0]);
ok(!keys.some(k => /name|phone|address|email|postcode/i.test(k)), 'no personal fields');

console.log(`flybear-csv: ${n} checks passed`);
