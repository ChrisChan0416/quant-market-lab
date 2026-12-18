// Offline tests for period.js (v2.8 period analytics). Run: node tests/period.test.js
const assert = require('assert');
const P = require('../period.js');

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const day = (d) => Date.parse(`${d}T00:00:00Z`);
const mk = (rows) => rows.map(([d, v, extra]) => ({ t: day(d), d, v, a: v, h: v, l: v, vol: 0, ...(extra || {}) }));

// ---------------------------------------------------------------- windows
assert.deepStrictEqual(P.resolveWindow('7d', '2026-12-10'), { from: '2026-12-03', to: '2026-12-10', days: 7 });
assert.strictEqual(P.resolveWindow('1m', '2026-03-31').from, '2026-02-28');          // month-end clamp
assert.strictEqual(P.resolveWindow('3m', '2026-12-10').from, '2026-09-10');
assert.strictEqual(P.resolveWindow('1y', '2026-02-28').from, '2025-02-28');
assert.strictEqual(P.resolveWindow('ytd', '2026-12-10').from, '2025-12-31');
// custom: base is the day before the chosen start; reversed dates are swapped; end is clamped to the data
assert.deepStrictEqual(P.resolveWindow('custom', '2026-12-10', { from: '2026-11-30', to: '2026-11-01' }), { from: '2026-10-31', to: '2026-11-30', days: 30 });
assert.strictEqual(P.resolveWindow('custom', '2026-12-10', { from: '2026-12-01', to: '2027-01-31' }).to, '2026-12-10');

const pts = mk([['2026-11-27', 100], ['2026-11-30', 110], ['2026-12-01', 99], ['2026-12-02', 104.5], ['2026-12-03', 95], ['2026-12-04', 114], ['2026-12-07', 120]]);
let s = P.sliceWindow(pts, '2026-11-29', '2026-12-07');
assert.deepStrictEqual([s.b, s.e, s.baseMissing, s.ok], [0, 6, false, true]);                 // Sat -> Friday's close is the base
s = P.sliceWindow(pts, '2026-11-01', '2026-12-01');
assert.ok(s.baseMissing && s.b === 0 && s.e === 2);
assert.ok(!P.sliceWindow(pts, '2026-12-07', '2026-12-31').ok);                                // nothing after the base

// ---------------------------------------------------------------- price metrics
const m = P.priceMetrics(pts, { bpy: 252 });
near(m.ret, 0.2); near(m.change, 20);
assert.strictEqual(m.bars, 6); assert.strictEqual(m.up, 4); assert.strictEqual(m.down, 2);
near(m.maxDD.value, 95 / 110 - 1); assert.strictEqual(m.maxDD.peak.d, '2026-11-30'); assert.strictEqual(m.maxDD.trough.d, '2026-12-03');
near(m.maxUp.value, 120 / 95 - 1); assert.strictEqual(m.maxUp.trough.d, '2026-12-03');
near(m.best.r, 114 / 95 - 1); assert.strictEqual(m.best.p.d, '2026-12-04');
near(m.worst.r, 99 / 110 - 1);
near(m.amplitude, (120 - 95) / 100);
assert.strictEqual(m.var95, null);                                                           // < 20 observations
assert.strictEqual(m.annRet, null);                                                          // < 60 days
const rets = [0.1, 99 / 110 - 1, 104.5 / 99 - 1, 95 / 104.5 - 1, 114 / 95 - 1, 120 / 114 - 1];
const mu = rets.reduce((a, b) => a + b) / 6; const sd = Math.sqrt(rets.reduce((a, r) => a + (r - mu) ** 2, 0) / 5);
near(m.vol, sd * Math.sqrt(252));
// intrabar highs / lows drive the high, low and amplitude; adjusted closes drive returns
const withBars = pts.map((p, i) => ({ ...p, h: p.v + 2, l: p.v - 3, a: p.v * (i < 3 ? 0.98 : 1) }));
const mb = P.priceMetrics(withBars);
near(mb.high.v, 122); near(mb.low.v, 92); near(mb.ret, 120 / 98 - 1); near(mb.change, 20);

// ---------------------------------------------------------------- level metrics (ratio %, mood score)
const lv = P.levelMetrics(mk([['2026-01-02', 1.10], ['2026-01-05', 1.25], ['2026-01-06', 1.05], ['2026-01-07', 1.18]]));
near(lv.change, 0.08); near(lv.rel, 1.18 / 1.10 - 1); near(lv.maxDD.value, -0.2); near(lv.maxUp.value, 0.15);
assert.strictEqual(lv.high.p.d, '2026-01-05'); assert.strictEqual(lv.low.p.d, '2026-01-06');

// ---------------------------------------------------------------- benchmark: target = 2x benchmark returns
const bench = []; const tgt = []; let b = 100; let t = 50;
for (let i = 0; i < 30; i += 1) {
  const d = new Date(day('2026-10-01') + i * 864e5).toISOString().slice(0, 10);
  const r = Math.sin(i) * 0.01; if (i) { b *= 1 + r; t *= 1 + 2 * r; }
  bench.push({ t: day(d), d, v: b, a: b }); tgt.push({ t: day(d), d, v: t, a: t });
}
const w = { from: '2026-10-05', to: '2026-10-30', days: 25 };
const sl = P.sliceWindow(tgt, w.from, w.to);
const bs = P.benchStats(tgt.slice(sl.b, sl.e + 1), bench, w, false);
near(bs.beta, 2, 1e-9); near(bs.corr, 1, 1e-9); near(bs.rel[0].t, 100); near(bs.rel[0].b, 100);
assert.strictEqual(bs.rel.length, sl.e - sl.b + 1);
const bi = P.benchStats(tgt.slice(sl.b, sl.e + 1), bench, w, true);
assert.ok(bi.beta === null && bi.rel.length === 0 && Number.isFinite(bi.ret));                // intraday: no look-ahead curve

// ---------------------------------------------------------------- buckets
const bd = P.buckets(pts);
assert.strictEqual(bd.mode, 'day'); assert.strictEqual(bd.items.length, 6); near(bd.items[0].value, 0.1);
const long = []; for (let i = 0; i < 60; i += 1) { const d = new Date(day('2026-09-01') + i * 864e5).toISOString().slice(0, 10); long.push({ t: day(d), d, v: 100 + i, a: 100 + i }); }
const bw = P.buckets(long);
assert.strictEqual(bw.mode, 'week'); assert.strictEqual(bw.items[0].k, '2026-08-31');           // ISO week starts Monday
near(bw.items.reduce((acc, it) => acc * (1 + it.value), 1), 159 / 100);                       // buckets chain to the total

// ---------------------------------------------------------------- net creation (value based)
const fp = mk([['2026-11-03', 1, { aum: 1000, idx: 4000 }], ['2026-11-04', 1, { aum: 1010, idx: 4040 }], ['2026-11-05', 1, { aum: 1060, idx: 4040 }]]);
near(P.netCreation(fp), 50, 1e-9);                                                            // +1% index move is not a subscription

// ---------------------------------------------------------------- adapters
const raw = { chart: { result: [{ meta: { gmtoffset: 28800 }, timestamp: [1765330200, 1765330200, 1765416600],          // 2025-12-10 01:30Z twice, next day
  indicators: { quote: [{ close: [10, 10.5, null], high: [11, 11, 1], low: [9, 9, 1], volume: [100, 200, 0] }], adjclose: [{ adjclose: [9.5, 10, null] }] } }] } };
const ch = P.fromChart(raw);
assert.strictEqual(ch.length, 1); assert.strictEqual(ch[0].d, '2025-12-10'); assert.strictEqual(ch[0].v, 10.5); assert.strictEqual(ch[0].a, 10);
const us = P.fromChart({ chart: { result: [{ meta: { gmtoffset: -18000 }, timestamp: [1765377000], indicators: { quote: [{ close: [5] }] } }] } }); // 14:30Z = 09:30 New York
assert.strictEqual(us[0].d, '2025-12-10');
const hourly = []; ['2026-12-08', '2026-12-09', '2026-12-10'].forEach((d) => { for (let k = 0; k < 4; k += 1) hourly.push({ d }); });
assert.strictEqual(P.barsPerYear(hourly, true, '600519.SS'), 1008);
assert.strictEqual(P.barsPerYear([], false, 'BTC-USD'), 365);

// ---------------------------------------------------------------- analyze: previous equal window
const series = []; for (let i = 0; i < 40; i += 1) { const d = new Date(day('2026-11-01') + i * 864e5).toISOString().slice(0, 10); series.push({ t: day(d), d, v: 100 + i, a: 100 + i }); }
const res = P.analyze({ kind: 'price', points: series }, P.resolveWindow('7d', series.at(-1).d), { bpy: 252 });
near(res.m.ret, 139 / 132 - 1); near(res.m.prev, 132 / 125 - 1); assert.strictEqual(res.pts.length, 8);
const resL = P.analyze({ kind: 'level', points: series, percentileOver: true }, P.resolveWindow('7d', series.at(-1).d));
near(resL.m.change, 7); near(resL.m.prev, 7); near(resL.m.pct, 100);

console.log('period analytics tests passed');
