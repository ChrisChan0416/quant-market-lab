// Offline tests for compare.js (v2.9 multi-asset comparison). Run: node tests/compare.test.js
const assert = require('assert');
const C = require('../compare.js');
const P = require('../period.js');

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const day = (d) => Date.parse(`${d}T00:00:00Z`);
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);

// three synthetic assets on weekdays: B = 2x A's daily return, Z moves opposite to A, plus a weekend-trading crypto
const A = []; const B = []; const Z = []; const X = [];
let a = 100; let b = 50; let z = 80; let x = 1000;
for (let i = 0; i < 400; i += 1) {
  const d = iso(day('2025-06-02') + i * 864e5); const wd = new Date(`${d}T00:00:00Z`).getUTCDay();
  const r = Math.sin(i * 0.7) * 0.01 + 0.0004;
  x *= 1 + Math.cos(i) * 0.02; X.push({ t: day(d), d, v: x, a: x });
  if (wd === 0 || wd === 6) continue;
  a *= 1 + r; b *= 1 + 2 * r; z *= 1 - r;
  A.push({ t: day(d), d, v: a, a }); B.push({ t: day(d), d, v: b, a: b }); Z.push({ t: day(d), d, v: z, a: z });
}

// ---------------------------------------------------------------- windows
assert.strictEqual(C.compareWindow('6m', '2026-06-30').from, '2025-12-30');
assert.strictEqual(C.compareWindow('3y', '2026-06-30').from, '2023-06-30');
assert.strictEqual(C.compareWindow('all', '2026-06-30', '2025-06-03').from, '2025-06-03');
assert.strictEqual(C.compareWindow('1y', '2026-06-30').from, '2025-06-30');

// ---------------------------------------------------------------- common returns (weekend crypto bars are skipped)
const w = { from: '2025-09-30', to: '2026-03-31', days: 182 };
const cr = C.commonReturns([{ points: A }, { points: X }], w);
assert.ok(cr.dates.every((d) => ![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay())));
assert.ok(cr.dates[0] <= w.from && cr.dates.at(-1) <= w.to && cr.rets[0].length === cr.dates.length - 1);

// ---------------------------------------------------------------- correlation / covariance
const crAB = C.commonReturns([{ points: A }, { points: B }, { points: Z }], w);
const corr = C.corrMatrix(crAB.rets);
near(corr[0][1], 1, 1e-9); near(corr[0][2], -1, 1e-9); near(corr[1][1], 1, 1e-12);
const cov = C.covMatrix(crAB.rets, 252);
near(cov[1][1], 4 * cov[0][0], 1e-12); near(cov[0][2], -cov[0][0], 1e-12);

// ---------------------------------------------------------------- weight grid
let count = 0; for (const c of C.compositions(3, 20)) { assert.strictEqual(c.reduce((s, k) => s + k, 0), 20); count += 1; }
assert.strictEqual(count, 231);                                             // C(22, 2)
count = 0; for (const _ of C.compositions(6, 20)) count += 1;               // eslint-disable-line no-unused-vars
assert.strictEqual(count, 53130);                                           // C(25, 5): still exhaustive at 6 assets

// ---------------------------------------------------------------- portfolios
// A and Z are perfectly negatively correlated with equal volatility: 50/50 is riskless, minimum variance finds it
const pAZ = C.portfolios([crAB.rets[0], crAB.rets[2]], 0);
const mv = pAZ.portfolios.find((p) => p.key === 'minvar');
near(mv.w[0], 0.5); near(mv.w[1], 0.5); near(mv.vol, 0, 1e-9);
const ew = pAZ.portfolios.find((p) => p.key === 'equal'); near(ew.w[0], 0.5);
// independent assets with known moments: min-variance weights ∝ 1/σ² (σ = 1 % and 2 % daily -> 80 / 20)
const r1 = []; const r2 = [];
for (let t = 0; t < 400; t += 1) { r1.push((t % 2 ? 1 : -1) * 0.01); r2.push((Math.floor(t / 2) % 2 ? 1 : -1) * 0.02); }
const p12 = C.portfolios([r1, r2], 0);
const mv12 = p12.portfolios.find((p) => p.key === 'minvar');
near(mv12.w[0], 0.8, 1e-9); near(mv12.w[1], 0.2, 1e-9);
assert.ok(p12.frontier.length >= 1 && p12.frontier.every((f, i, arr) => i === 0 || (f.vol >= arr[i - 1].vol && f.ret > arr[i - 1].ret)));
// max Sharpe picks the asset with the better return per unit of risk
const up = r1.map((r) => r + 0.001); const p3 = C.portfolios([up, r2], 0);
assert.ok(p3.portfolios.find((p) => p.key === 'maxsharpe').w[0] >= 0.8);
assert.strictEqual(C.portfolios([r1.slice(0, 10), r2.slice(0, 10)], 0), null);   // < 20 common days: not computed

// path statistics: daily rebalanced 100 % in one asset equals that asset's own path
const ps = C.pathStats([crAB.rets[0], crAB.rets[1]], [1, 0]);
const sl = P.sliceWindow(A, w.from, w.to); const own = A.slice(sl.b, sl.e + 1);
near(ps.total, own.at(-1).a / own[0].a - 1, 1e-9);

// ---------------------------------------------------------------- full analysis
const series = [{ symbol: 'AAA', points: A }, { symbol: 'BBB', points: B }, { symbol: 'ZZZ', points: Z }, { symbol: 'BTC-USD', points: X }];
const res = C.compareAnalyze(series, w, { rf: 0.03, bench: 'AAA' });
assert.strictEqual(res.okIdx.length, 4);
const rb = res.rows[1];
near(rb.beta, 2, 1e-6); near(rb.corr, 1, 1e-6);
near(res.rows[2].beta, -1, 1e-6);
near(rb.index[0].v, 100); near(rb.index.at(-1).v, 100 * (1 + rb.m.ret), 1e-9);
assert.strictEqual(res.rows[0].beta, undefined);                            // the benchmark itself
assert.ok(res.port && res.port.portfolios.length === 3 && res.corr.length === 4);
{ // crypto keeps its own 365-day calendar (weekend bars included) for volatility
  const r = res.rows[3].m.rets; const mu = r.reduce((s2, v) => s2 + v, 0) / r.length;
  const sd = Math.sqrt(r.reduce((s2, v) => s2 + (v - mu) ** 2, 0) / (r.length - 1));
  near(res.rows[3].m.vol, sd * Math.sqrt(365), 1e-12);
  assert.ok(res.rows[3].pts.some((p) => [0, 6].includes(new Date(p.t).getUTCDay())));
}
// a symbol with no data inside the window is reported, not silently dropped
const res2 = C.compareAnalyze([{ symbol: 'AAA', points: A }, { symbol: 'OLD', points: A.slice(0, 20) }], { from: '2026-01-01', to: '2026-03-31', days: 89 }, {});
assert.ok(res2.rows[1].error && res2.okIdx.length === 1 && res2.port === null);

console.log('compare tests passed');
