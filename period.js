/*
 * QuantScope v2.8 — period analytics: how one target moved over a chosen window (7 days, 1 month, 3 months,
 * year-to-date, 1 year or custom dates). Targets: the stock / asset being analysed, any other symbol, the
 * "national team" footprint series (/api/etf-footprint) and the US / HK / A-share mood scores (/api/market-sentiment).
 *
 * Window convention: a window is (from, to]. The base (起点) is the last bar ON OR BEFORE `from`, so "近 7 天"
 * compares today's close with the close 7 calendar days ago, and a custom range starting on day S uses the close
 * of the trading day before S as its base (S's own move is inside the window).
 *
 * The compute functions are pure and exported for tests/period.test.js; the DOM part runs only in the browser.
 */
(function (root) {
  'use strict';
  const DAY = 864e5;
  const isNum = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
  const dayMs = (d) => Date.parse(`${d}T00:00:00Z`);
  const addDays = (d, n) => isoDay(dayMs(d) + n * DAY);
  function addMonths(d, n) {
    const t = new Date(`${d}T00:00:00Z`); const day = t.getUTCDate();
    t.setUTCDate(1); t.setUTCMonth(t.getUTCMonth() + n);
    const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
    t.setUTCDate(Math.min(day, last)); return isoDay(t.getTime());
  }
  const mean = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
  function std(xs) {
    if (xs.length < 2) return null; const m = mean(xs);
    return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
  }
  function quantile(xs, q) {
    if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const pos = (s.length - 1) * q;
    const lo = Math.floor(pos); const hi = Math.ceil(pos); return s[lo] + (s[hi] - s[lo]) * (pos - lo);
  }

  // ------------------------------------------------------------------ data adapters -> [{t, d, v, a, h, l, vol}]
  // t: epoch ms (UTC); d: exchange-local date; v: displayed value; a: value used for returns (adjusted close)
  function fromChart(raw) {
    const r = raw?.chart?.result?.[0]; if (!r) throw new Error('没有可用行情');
    const q = r.indicators?.quote?.[0] || {}; const adj = r.indicators?.adjclose?.[0]?.adjclose || [];
    return fromArrays(r.timestamp || [], q.close || [], adj, q.high || [], q.low || [], q.volume || [], r.meta || {});
  }
  function fromPayload(p) { return fromArrays(p.timestamps, p.closes, p.adj, p.highs, p.lows, p.volumes, p.meta || {}); }
  function fromArrays(ts, closes, adj, highs, lows, vols, meta) {
    const off = (Number(meta.gmtoffset) || 0) * 1000; const seen = new Map();
    ts.forEach((s, i) => {
      const v = Number(closes[i]); if (!isNum(closes[i]) || v <= 0) return;
      const t = Number(s) * 1000; const a = isNum(adj[i]) && adj[i] > 0 ? Number(adj[i]) : v;
      seen.set(t, { t, o: off, d: isoDay(t + off), v, a, h: isNum(highs[i]) ? Number(highs[i]) : v, l: isNum(lows[i]) ? Number(lows[i]) : v, vol: isNum(vols[i]) ? Number(vols[i]) : 0 });
    });
    return [...seen.values()].sort((x, y) => x.t - y.t);
  }
  function fromDated(rows, valueKey, extra) {
    return rows.filter((r) => r && r.d && isNum(r[valueKey])).map((r) => ({ t: dayMs(r.d), d: r.d, v: Number(r[valueKey]), a: Number(r[valueKey]), ...(extra ? extra(r) : {}) }));
  }

  // ------------------------------------------------------------------ windows
  function resolveWindow(range, lastDate, custom = {}) {
    let to = lastDate; let from;
    if (range === 'custom') {
      let s = custom.from || addMonths(lastDate, -1); let e = custom.to && custom.to < lastDate ? custom.to : lastDate;
      if (s > e) [s, e] = [e, s];
      to = e; from = addDays(s, -1);
    } else if (range === '7d') from = addDays(to, -7);
    else if (range === '1m') from = addMonths(to, -1);
    else if (range === '3m') from = addMonths(to, -3);
    else if (range === '1y') from = addMonths(to, -12);
    else if (range === 'ytd') from = `${Number(to.slice(0, 4)) - 1}-12-31`;
    else from = addMonths(to, -1);
    return { from, to, days: Math.round((dayMs(to) - dayMs(from)) / DAY) };
  }
  /** base = last point with d <= from; window = points with from < d <= to. Returns indices into pts. */
  function sliceWindow(pts, from, to) {
    let b = -1; let e = -1;
    for (let i = 0; i < pts.length; i += 1) { if (pts[i].d <= from) b = i; if (pts[i].d <= to) e = i; }
    const baseMissing = b < 0; const start = baseMissing ? 0 : b;
    return { b: start, e, baseMissing, ok: e > start };
  }
  function previousWindow(pts, w) {
    const prevFrom = addDays(w.from, -w.days); const s = sliceWindow(pts, prevFrom, w.from);
    return s.ok && !s.baseMissing ? { from: prevFrom, ...s } : null;
  }
  function barsPerYear(pts, intraday, symbol = '') {
    const days = /-USD$/i.test(symbol) ? 365 : /=X$/i.test(symbol) ? 260 : 252;
    if (!intraday) return days;
    const per = {}; pts.forEach((p) => { per[p.d] = (per[p.d] || 0) + 1; });
    const counts = Object.values(per).slice(1, -1);   // first / last day can be partial
    return days * (quantile(counts.length ? counts : Object.values(per), 0.5) || 1);
  }

  // ------------------------------------------------------------------ metrics
  function drawdowns(vals, relative = true) {
    let peak = 0; let trough = 0; let dd = { value: 0, from: 0, to: 0 }; let up = { value: 0, from: 0, to: 0 };
    for (let i = 1; i < vals.length; i += 1) {
      if (vals[i] > vals[peak]) peak = i; if (vals[i] < vals[trough]) trough = i;
      const fall = relative ? vals[i] / vals[peak] - 1 : vals[i] - vals[peak];
      const rise = relative ? vals[i] / vals[trough] - 1 : vals[i] - vals[trough];
      if (fall < dd.value) dd = { value: fall, from: peak, to: i };
      if (rise > up.value) up = { value: rise, from: trough, to: i };
    }
    return { dd, up };
  }
  function extremes(pts, useBars = true) {
    let hi = null; let lo = null;
    pts.slice(1).forEach((p, j) => {
      const h = useBars ? p.h ?? p.v : p.v; const l = useBars ? p.l ?? p.v : p.v;
      if (!hi || h > hi.v) hi = { v: h, i: j + 1 }; if (!lo || l < lo.v) lo = { v: l, i: j + 1 };
    });
    return { hi, lo };
  }
  function trendR2(vals) {
    const n = vals.length; if (n < 5 || vals.some((v) => !(v > 0))) return null;
    const y = vals.map(Math.log); const xm = (n - 1) / 2; const ym = mean(y);
    let sxy = 0; let sxx = 0; let syy = 0;
    y.forEach((v, i) => { sxy += (i - xm) * (v - ym); sxx += (i - xm) ** 2; syy += (v - ym) ** 2; });
    return syy ? (sxy * sxy) / (sxx * syy) : null;
  }

  /** Returns-based metrics for prices and positive quantities (fund size, share count). */
  function priceMetrics(pts, opts = {}) {
    const a = pts.map((p) => p.a); const v = pts.map((p) => p.v);
    const rets = a.slice(1).map((x, i) => x / a[i] - 1);
    const ret = a.at(-1) / a[0] - 1; const days = (pts.at(-1).t - pts[0].t) / DAY;
    const { hi, lo } = extremes(pts, !opts.closeOnly);
    const sd = std(rets); const bpy = opts.bpy || 252;
    const neg = rets.map((r) => Math.min(r, 0));
    const { dd, up } = drawdowns(a, true);
    const bestI = rets.length ? rets.indexOf(Math.max(...rets)) : -1; const worstI = rets.length ? rets.indexOf(Math.min(...rets)) : -1;
    const annRet = days >= 60 ? (1 + ret) ** (365 / days) - 1 : null;
    const vol = isNum(sd) ? sd * Math.sqrt(bpy) : null;
    const volBars = pts.slice(1).map((p) => p.vol || 0); const volSum = volBars.reduce((s, x) => s + x, 0);
    return {
      bars: rets.length, days, start: v[0], end: v.at(-1), change: v.at(-1) - v[0], ret,
      high: hi && { v: hi.v, p: pts[hi.i] }, low: lo && { v: lo.v, p: pts[lo.i] },
      amplitude: hi && lo ? (hi.v - lo.v) / v[0] : null,
      vol, downVol: rets.length >= 2 ? Math.sqrt(mean(neg.map((x) => x * x))) * Math.sqrt(bpy) : null,
      maxDD: { value: dd.value, peak: pts[dd.from], trough: pts[dd.to] }, maxUp: { value: up.value, trough: pts[up.from], peak: pts[up.to] },
      up: rets.filter((r) => r > 0).length, down: rets.filter((r) => r < 0).length,
      winRate: rets.length ? rets.filter((r) => r > 0).length / rets.length : null,
      avg: mean(rets), best: bestI >= 0 ? { r: rets[bestI], p: pts[bestI + 1] } : null, worst: worstI >= 0 ? { r: rets[worstI], p: pts[worstI + 1] } : null,
      var95: rets.length >= 20 ? -quantile(rets, 0.05) : null,
      annRet, sharpe: isNum(annRet) && vol > 0 ? (annRet - (opts.rf || 0)) / vol : null,
      r2: trendR2(a), volSum: volSum > 0 ? volSum : null, volAvg: volSum > 0 && rets.length ? volSum / rets.length : null,
      rets,
    };
  }

  /** Level metrics (ratio in %, mood score 0–100): changes are differences, not returns. */
  function levelMetrics(pts) {
    const v = pts.map((p) => p.v); const diffs = v.slice(1).map((x, i) => x - v[i]);
    const { hi, lo } = extremes(pts, false); const { dd, up } = drawdowns(v, false);
    return {
      bars: diffs.length, days: (pts.at(-1).t - pts[0].t) / DAY, start: v[0], end: v.at(-1), change: v.at(-1) - v[0],
      rel: v[0] ? v.at(-1) / v[0] - 1 : null, high: hi && { v: hi.v, p: pts[hi.i] }, low: lo && { v: lo.v, p: pts[lo.i] },
      avgLevel: mean(v.slice(1)), sdChange: std(diffs), avgAbs: mean(diffs.map(Math.abs)),
      maxDD: { value: dd.value, peak: pts[dd.from], trough: pts[dd.to] }, maxUp: { value: up.value, trough: pts[up.from], peak: pts[up.to] },
      up: diffs.filter((x) => x > 0).length, down: diffs.filter((x) => x < 0).length, diffs,
    };
  }

  function percentileOf(all, x) { if (!all.length || !isNum(x)) return null; return (100 * all.filter((y) => y <= x).length) / all.length; }

  /** Value-based net creation over the window (亿元): Σ AUM_t − AUM_{t−1} × CSI300_t / CSI300_{t−1}. */
  function netCreation(pts) {
    let s = 0; let n = 0;
    for (let i = 1; i < pts.length; i += 1) {
      const p = pts[i]; const q = pts[i - 1];
      if (isNum(p.aum) && isNum(q.aum) && p.idx > 0 && q.idx > 0) { s += p.aum - q.aum * (p.idx / q.idx); n += 1; }
    }
    return n ? s : null;
  }

  /** Target vs benchmark over the same dates. Beta / correlation need daily bars on common dates. */
  function benchStats(pts, benchPts, w, intraday) {
    if (!benchPts?.length) return null;
    const s = sliceWindow(benchPts, w.from, w.to); if (!s.ok || s.baseMissing) return null;
    const bw = benchPts.slice(s.b, s.e + 1); const out = { ret: bw.at(-1).a / bw[0].a - 1, beta: null, corr: null, n: 0 };
    const byDay = new Map(benchPts.map((p) => [p.d, p.a]));
    // relative curve: benchmark at the last bench date <= each target date, both indexed to 100 at the base
    out.rel = [];
    if (!intraday) {   // intraday bars would see the benchmark's same-day close before it happened: no curve, no beta
      let j = 0; const raw = [];
      pts.forEach((p, i) => { while (j + 1 < benchPts.length && benchPts[j + 1].d <= p.d) j += 1; if (benchPts[j].d <= p.d) raw.push({ i, p, t: p.a, b: benchPts[j].a }); });
      if (raw.length > 1) out.rel = raw.map((r) => ({ ...r, t: (100 * r.t) / raw[0].t, b: (100 * r.b) / raw[0].b }));
      const common = pts.filter((p) => byDay.has(p.d)); const x = []; const y = [];
      for (let i = 1; i < common.length; i += 1) { x.push(byDay.get(common[i].d) / byDay.get(common[i - 1].d) - 1); y.push(common[i].a / common[i - 1].a - 1); }
      out.n = x.length;
      if (x.length >= 5) {
        const mx = mean(x); const my = mean(y); let cxy = 0; let cxx = 0; let cyy = 0;
        x.forEach((xi, i) => { cxy += (xi - mx) * (y[i] - my); cxx += (xi - mx) ** 2; cyy += (y[i] - my) ** 2; });
        out.beta = cxx ? cxy / cxx : null; out.corr = cxx && cyy ? cxy / Math.sqrt(cxx * cyy) : null;
      }
    }
    return out;
  }

  /** Window split into days / weeks / months / years, each bucket's change from the previous bucket's close. */
  function buckets(pts, level = false) {
    const span = (pts.at(-1).t - pts[0].t) / DAY;
    const mode = span <= 14 ? 'day' : span <= 120 ? 'week' : span <= 1100 ? 'month' : 'year';
    const key = (d) => {
      if (mode === 'day') return d; if (mode === 'month') return d.slice(0, 7); if (mode === 'year') return d.slice(0, 4);
      const t = new Date(`${d}T00:00:00Z`); t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7)); return isoDay(t.getTime());
    };
    const ends = []; pts.slice(1).forEach((p, j) => { const k = key(p.d); if (ends.length && ends.at(-1).k === k) ends.at(-1).i = j + 1; else ends.push({ k, i: j + 1 }); });
    let prev = 0;
    return { mode, items: ends.map(({ k, i }) => { const x = level ? pts[i].v - pts[prev].v : pts[i].a / pts[prev].a - 1; const first = pts[prev + 1]; prev = i; return { k, value: x, from: first.d, to: pts[i].d }; }) };
  }

  function analyze(target, w, opts = {}) {
    const s = sliceWindow(target.points, w.from, w.to); if (!s.ok) return null;
    const pts = target.points.slice(s.b, s.e + 1);
    const level = target.kind === 'level';
    const m = level ? levelMetrics(pts) : priceMetrics(pts, { bpy: opts.bpy, rf: opts.rf, closeOnly: target.closeOnly });
    const prev = previousWindow(target.points, w);
    if (prev) {
      const pp = target.points.slice(prev.b, prev.e + 1);
      m.prev = level ? pp.at(-1).v - pp[0].v : pp.at(-1).a / pp[0].a - 1;
      const pv = pp.slice(1).map((p) => p.vol || 0); const sum = pv.reduce((x, y) => x + y, 0);
      m.prevVolAvg = sum > 0 ? sum / pv.length : null;
    }
    if (target.footprint) { m.net = netCreation(pts); const ix = pts.filter((p) => p.idx > 0); m.idxRet = ix.length > 1 ? ix.at(-1).idx / ix[0].idx - 1 : null; }
    if (target.percentileOver) m.pct = percentileOf(target.points.map((p) => p.v), m.end);
    return { pts, s, m, buckets: buckets(pts, level) };
  }

  const api = { resolveWindow, sliceWindow, previousWindow, priceMetrics, levelMetrics, benchStats, buckets, netCreation, analyze, barsPerYear, fromChart, fromPayload, fromDated, addMonths, addDays, trendR2 };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (!root.document) { root.QSPeriod = api; return; }

  // ================================================================== browser UI
  const $ = (s) => document.querySelector(s);
  const fmt = (x, d = 2) => (isNum(x) ? Number(x).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : '--');
  const sgn = (x, d = 2, unit = '') => { if (!isNum(x)) return '--'; const r = Number(Number(x).toFixed(d)); return `${r > 0 ? '+' : r < 0 ? '−' : ''}${fmt(Math.abs(r), d)}${unit}`; };
  const pc = (x, d = 2) => (isNum(x) ? sgn(x * 100, d, '%') : '--');
  const pcu = (x, d = 2) => (isNum(x) ? `${fmt(x * 100, d)}%` : '--');
  const cls = (x) => (!isNum(x) || Math.abs(x) < 1e-12 ? '' : x > 0 ? 'positive' : 'negative');
  const COLORS = { line: '#50e3c2', bench: '#ffb45e', up: '#50e3c2', down: '#ff6e77' };
  const RANGE_LABEL = { '7d': '近 7 天', '1m': '近 1 个月', '3m': '近 3 个月', ytd: '今年以来', '1y': '近 1 年', custom: '自定义区间' };
  const GRAN_LABEL = { '1d': '日线', '60m': '60 分钟', '30m': '30 分钟' };
  const BUCKET_LABEL = { day: '逐日', week: '逐周', month: '逐月', year: '逐年' };
  const BENCHES = { '000300.SS': '沪深300', '^HSI': '恒生指数', '^GSPC': 'S&P 500', '^IXIC': '纳斯达克', '^STI': '海峡时报指数', '^N225': '日经225', '^KS11': 'KOSPI' };
  const MOOD = { US: '美股', HK: '港股', CN: 'A股' };
  const ps = { target: 'current', symbol: '', range: '1m', gran: 'auto', bench: 'auto', sub: 'bars', custom: {}, req: 0, cache: new Map(), result: null, deps: {} };

  const setStatus = (text, warn = false) => { const el = $('#periodStatus'); if (el) { el.textContent = text; el.className = `plan-tag ${warn ? 'warn' : ''}`; } };
  const deps = () => ps.deps;
  const app = () => (deps().app ? deps().app() : {});

  async function getJson(url, ttl = 300e3) {
    const hit = ps.cache.get(url); if (hit && Date.now() - hit.at < ttl) return hit.data;
    const r = await fetch(url); const j = await r.json();
    if (!r.ok || j.error) throw new Error(j.detail || j.error || `HTTP ${r.status}`);
    ps.cache.set(url, { at: Date.now(), data: j }); return j;
  }
  function chartUrl(symbol, range, interval = '1d') {
    if (symbol === 'XAUUSD=X') return `/api/gold?range=${range}`;
    return `/api/chart?symbol=${encodeURIComponent(symbol)}&range=${range}${interval !== '1d' ? `&interval=${interval}` : ''}`;
  }
  function dailyRangeFor(from) { const years = (Date.now() - dayMs(from)) / (365.25 * DAY); return years < 4.8 ? '5y' : years < 9.8 ? '10y' : 'max'; }

  async function dailyPoints(symbol, from) {
    const a = app(); const range = dailyRangeFor(from);
    if (a.current && a.current.symbol === symbol && range === '5y') return { points: fromPayload(a.current), meta: a.current.meta || {}, demo: Boolean(a.current.demo) };
    if (a.longBenchmarks?.[symbol] && !a.longBenchmarks[symbol].demo && range === '5y') return { points: fromPayload(a.longBenchmarks[symbol]), meta: a.longBenchmarks[symbol].meta || {} };
    const raw = await getJson(chartUrl(symbol, range));
    return { points: fromChart(raw), meta: raw.chart.result[0].meta || {} };
  }

  async function loadTarget() {
    const t = ps.target;
    if (t === 'current' || t === 'symbol') {
      const symbol = t === 'current' ? app().symbol : ps.symbol;
      if (!symbol) throw new Error('请先输入代码');
      const label = deps().symbolLabel ? deps().symbolLabel(symbol) : { name: symbol, currency: 'USD' };
      // first pass with daily bars decides the window; intraday is fetched only for short windows
      let daily;
      try { daily = await dailyPoints(symbol, resolveWindow(ps.range, isoDay(Date.now()), ps.custom).from); } catch (e) { throw new Error(`${symbol} 行情读取失败（${e.message}）。请检查代码：A 股可直接输入 6 位代码，港股如 0700.HK，加密货币如 BTC-USD。`); }
      if (daily.points.length < 2) throw new Error(`${symbol} 行情不足`);
      const w = resolveWindow(ps.range, daily.points.at(-1).d, ps.custom);
      let gran = ps.gran === 'auto' ? (w.days <= 10 ? '60m' : '1d') : ps.gran; let note = '';
      if (gran !== '1d' && w.days > (gran === '30m' ? 25 : 80)) { note = `${GRAN_LABEL[gran]}线只覆盖最近 ${gran === '30m' ? '约 1 个月' : '约 3 个月'}，此窗口已改用日线`; gran = '1d'; }
      let points = daily.points; let meta = daily.meta;
      if (gran !== '1d') {
        try {
          const raw = await getJson(chartUrl(symbol, gran === '30m' || w.days <= 12 ? '1mo' : '3mo', gran), 120e3);
          const gotGran = { '1h': '60m', '60m': '60m', '30m': '30m' }[raw.chart.result[0].meta?.dataGranularity] || raw.chart.result[0].meta?.dataGranularity;
          if (gotGran && gotGran !== gran) throw new Error(`服务端返回的是 ${gotGran} 数据，请用新版 server.py 重启`);
          const ip = fromChart(raw);
          if (ip.length < 5 || ip[0].d > w.from) throw new Error('分钟线不覆盖所选区间');
          points = ip; meta = raw.chart.result[0].meta || meta;
        } catch (e) { note = `${GRAN_LABEL[gran]}线不可用（${e.message}），已改用日线`; gran = '1d'; }
      }
      const name = meta.shortName || meta.longName || label.name || symbol;
      return { kind: 'price', symbol, label: `${name}${name.includes(symbol) ? '' : ` · ${symbol}`}`, unit: '', digits: points.at(-1).v >= 1 ? 2 : 4,
        currency: meta.currency || label.currency, points, gran, note, demo: daily.demo, intraday: gran !== '1d', dailyPoints: daily.points };
    }
    if (t.startsWith('fp:')) {
      const data = root.QSFootprint?._state?.data && !root.QSFootprint._state.data.error ? root.QSFootprint._state.data : await getJson('/api/etf-footprint', 3600e3);
      const rows = data.series || []; if (!rows.length) throw new Error('国家队持仓代理暂无数据');
      const extra = (r) => ({ aum: r.aum, idx: r.idx });
      const field = t.slice(3); const etf = (data.etfs || []).find((e) => `sh:${e.code}` === field);
      const idxPts = fromDated(rows, 'idx');
      const base = { footprint: true, gran: '1d', intraday: false, note: rows[0].idx === undefined ? '需要用 v2.8 的 server.py 重启后才有净申购与份额数据' : '', closeOnly: true, bench: { name: '沪深300', points: idxPts } };
      if (field === 'r') return { ...base, kind: 'level', label: '头部沪深300 ETF 市值 ÷ 沪深300 流通市值', unit: '%', changeUnit: '个百分点', digits: 3, points: fromDated(rows, 'r', extra), percentileOver: true };
      if (field === 'aum') return { ...base, kind: 'price', quantity: true, label: '四只头部沪深300 ETF 合计规模', unit: '亿元', digits: 1, points: fromDated(rows, 'aum', extra) };
      if (etf) {
        const code = etf.code; const pts = rows.filter((r) => r.sh && isNum(r.sh[code])).map((r) => ({ t: dayMs(r.d), d: r.d, v: r.sh[code], a: r.sh[code] }));
        return { ...base, footprint: false, bench: null, kind: 'price', quantity: true, label: `${code} ${etf.name} 份额`, unit: '亿份', digits: 2, points: pts,
          note: code === '510310' ? '510310 曾在 2024 年 9 月做份额合并，跨过该日期的份额变化不代表申赎' : base.note };
      }
      throw new Error('未知的国家队持仓指标');
    }
    if (t.startsWith('mood:')) {
      const key = t.slice(5); const data = await getJson('/api/market-sentiment', 900e3);
      const region = (data.regions || []).find((r) => r.key === key); if (!region) throw new Error(`${MOOD[key]}情绪暂不可用`);
      const rows = (region.history || []).map((h) => ({ d: h.date, s: h.score }));
      return { kind: 'level', label: `${MOOD[key]}市场情绪综合值（0 极度恐惧 – 100 极度贪婪）`, unit: '分', changeUnit: '分', digits: 1, points: fromDated(rows, 's'), gran: '1d', intraday: false, percentileOver: true, closeOnly: true, mood: true };
    }
    throw new Error('未知标的');
  }

  async function loadBench(target, w) {
    if ('bench' in target) return target.bench;
    if (target.kind !== 'price' || target.quantity || ps.bench === 'none') return null;
    const sym = ps.bench === 'auto' ? (deps().primaryBenchmark ? deps().primaryBenchmark(target.symbol) : '^GSPC') : ps.bench;
    if (sym === target.symbol) return null;
    try { const d = await dailyPoints(sym, w.from); return { name: BENCHES[sym] || sym, symbol: sym, points: d.points }; } catch { return { name: BENCHES[sym] || sym, symbol: sym, points: [], error: true }; }
  }

  async function refresh() {
    const panel = $('#periodPanel'); if (!panel) return;
    const req = ++ps.req; setStatus('读取中');
    syncControls();
    try {
      const target = await loadTarget(); if (req !== ps.req) return;
      if (target.points.length < 2) throw new Error('数据不足');
      const w = resolveWindow(ps.range, target.points.at(-1).d, ps.custom);
      const bench = await loadBench(target, w); if (req !== ps.req) return;
      const rf = target.kind === 'price' && !target.quantity && deps().rfFor ? Number(deps().rfFor(target.currency)) || 0 : 0;
      const res = analyze(target, w, { bpy: barsPerYear(target.points, target.intraday, target.symbol), rf });
      if (!res) throw new Error(`所选区间（${w.from} 之后到 ${w.to}）内没有数据，请换一个区间`);
      if (bench?.points?.length) res.bench = { name: bench.name, ...benchStats(res.pts, bench.points, w, target.intraday) };
      else if (bench?.error) res.benchError = bench.name;
      ps.result = { target, w, res, rf };
      render();
    } catch (e) {
      if (req !== ps.req) return;
      ps.result = null; setStatus('无法计算', true);
      $('#periodKpis').innerHTML = `<div class="valuation-empty">${esc(e.message || e)}</div>`;
      $('#periodSummary').innerHTML = ''; $('#periodBody').hidden = true;
    }
  }

  // ------------------------------------------------------------------ rendering helpers
  function stamp(p, intraday) {
    if (!p) return '--'; if (!intraday) return p.d;
    const t = new Date(p.t + (p.o || 0)); return `${p.d.slice(5)} ${String(t.getUTCHours()).padStart(2, '0')}:${String(t.getUTCMinutes()).padStart(2, '0')}`;
  }
  const valueText = (x, tg) => (isNum(x) ? `${fmt(x, tg.digits)}${tg.unit ? (tg.unit === '%' ? '%' : ` ${tg.unit}`) : ''}` : '--');
  const changeText = (x, tg) => (tg.kind === 'level' ? sgn(x, tg.unit === '%' ? 3 : 1, ` ${tg.changeUnit}`) : `${sgn(x, tg.digits)}${tg.unit ? ` ${tg.unit}` : ''}`);

  function niceTicks(lo, hi, n = 4) {
    const span = hi - lo || Math.abs(hi) || 1; const raw = span / n; const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((s) => span / s <= n) || 10 * mag;
    const out = []; for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(+v.toFixed(10));
    return out;
  }
  /** Fewest ticks (3..8) that still give a labelled gridline besides zero, so small bar / drawdown ranges stay readable. */
  function tickCount(lo, hi) {
    for (let n = 3; n <= 8; n += 1) { const t = niceTicks(lo, hi, n); if (t.length >= 2 && t.some((v) => Math.abs(v) > 1e-12)) return n; }
    return 8;
  }
  function tickDigits(ticks) { const st = ticks.length > 1 ? Math.abs(ticks[1] - ticks[0]) : 1; return st >= 1 ? 0 : st >= 0.1 ? 1 : st >= 0.01 ? 2 : 3; }

  /** x positions: bar index for intraday (no overnight gaps), calendar time otherwise. */
  function xScale(pts, W, pad, intraday) {
    const px = W - pad.l - pad.r;
    if (intraday) { const n = Math.max(1, pts.length - 1); return (i) => pad.l + (i / n) * px; }
    const t0 = pts[0].t; const span = pts.at(-1).t - t0 || 1; return (i) => pad.l + ((pts[i].t - t0) / span) * px;
  }
  function xLabels(pts, X, H, intraday) {
    const span = (pts.at(-1).t - pts[0].t) / DAY;
    const unit = intraday || span <= 75 ? 'day' : span <= 1100 ? 'month' : 'year';
    const key = (p) => (unit === 'day' ? p.d : unit === 'month' ? p.d.slice(0, 7) : p.d.slice(0, 4));
    const label = (p) => (unit === 'day' ? `${Number(p.d.slice(5, 7))}/${Number(p.d.slice(8))}` : unit === 'month' ? (p.d.slice(5, 7) === '01' ? p.d.slice(0, 4) : `${Number(p.d.slice(5, 7))}月`) : p.d.slice(0, 4));
    const cand = []; pts.forEach((p, i) => { if (i === 0 || key(p) !== key(pts[i - 1])) cand.push(i); });
    const out = []; let last = -1e9;
    cand.forEach((i) => { const x = X(i); if (x - last >= 54) { out.push(i); last = x; } });
    return out.map((i) => `<text x="${X(i).toFixed(1)}" y="${H - 4}" text-anchor="middle" class="fp-axis">${label(pts[i])}</text>`).join('');
  }
  function hover(box, n, X, Yfn, html) {
    const svg = box.querySelector('svg'); const hit = svg.querySelector('.fp-hit'); const cross = svg.querySelector('.fp-cross');
    const dot = svg.querySelector('.fp-cross-dot'); const tip = box.querySelector('.fp-tip'); const xs = Array.from({ length: n }, (_, i) => X(i));
    const move = (ev) => {
      const r = svg.getBoundingClientRect(); const mx = (ev.touches ? ev.touches[0].clientX : ev.clientX) - r.left;
      let i = 0; let best = Infinity; xs.forEach((x, j) => { const d = Math.abs(x - mx); if (d < best) { best = d; i = j; } });
      cross.setAttribute('x1', xs[i]); cross.setAttribute('x2', xs[i]); cross.setAttribute('visibility', 'visible');
      if (Yfn && dot) { dot.setAttribute('cx', xs[i]); dot.setAttribute('cy', Yfn(i)); dot.setAttribute('visibility', 'visible'); }
      tip.innerHTML = html(i); tip.hidden = false;
      const left = xs[i] + 12 + tip.offsetWidth > r.width ? xs[i] - tip.offsetWidth - 12 : xs[i] + 12; tip.style.left = `${Math.max(0, left)}px`;
    };
    const leave = () => { cross.setAttribute('visibility', 'hidden'); dot?.setAttribute('visibility', 'hidden'); tip.hidden = true; };
    hit.addEventListener('mousemove', move); hit.addEventListener('touchmove', move, { passive: true }); hit.addEventListener('mouseleave', leave); hit.addEventListener('touchend', leave);
  }
  const shell = (W, H, pad, body, label, withDot = true) => `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" class="fp-svg" role="img" aria-label="${esc(label)}">${body}
    <line class="fp-cross" x1="0" x2="0" y1="${pad.t}" y2="${H - pad.b}" visibility="hidden"/>${withDot ? '<circle class="fp-cross-dot" r="4" visibility="hidden" fill="#50e3c2" stroke="var(--panel-strong)" stroke-width="2"/>' : ''}
    <rect x="${pad.l}" y="0" width="${Math.max(0, W - pad.l - pad.r)}" height="${H}" fill="transparent" class="fp-hit"/></svg><div class="fp-tip" hidden></div>`;
  function yAxis(lo, hi, Y, W, pad, fmtTick, n = 4) {
    const ticks = niceTicks(lo, hi, n); const dg = tickDigits(ticks);
    return ticks.map((v) => `<line x1="${pad.l}" x2="${W - pad.r}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" class="${Math.abs(v) < 1e-12 ? 'fp-zero' : 'fp-grid'}"/><text x="${pad.l - 6}" y="${(Y(v) + 3).toFixed(1)}" text-anchor="end" class="fp-axis">${fmtTick(v, dg)}</text>`).join('');
  }

  // ------------------------------------------------------------------ charts
  function mainChart(box) {
    const { target: tg, res } = ps.result; const pts = res.pts; const m = res.m; const intraday = tg.intraday;
    const W = Math.max(320, box.clientWidth); const H = W < 560 ? 220 : 270; const pad = { l: 52, r: 66, t: 18, b: 22 };
    const vals = pts.map((p) => p.v); let lo = Math.min(...vals); let hi = Math.max(...vals); const pv = (hi - lo) * 0.14 || Math.abs(hi) * 0.01 || 1; lo -= pv; hi += pv;
    const X = xScale(pts, W, pad, intraday); const Y = (v) => pad.t + (1 - (v - lo) / (hi - lo)) * (H - pad.t - pad.b);
    const line = pts.map((p, i) => `${X(i).toFixed(1)},${Y(p.v).toFixed(1)}`);
    const up = pts.at(-1).v >= pts[0].v; const color = up ? COLORS.up : COLORS.down;
    const area = `M${X(0).toFixed(1)},${Y(lo).toFixed(1)} L${line.join(' L')} L${X(pts.length - 1).toFixed(1)},${Y(lo).toFixed(1)} Z`;
    const baseY = Y(pts[0].v).toFixed(1);
    let iHi = 1; let iLo = 1; for (let i = 1; i < vals.length; i += 1) { if (vals[i] > vals[iHi]) iHi = i; if (vals[i] < vals[iLo]) iLo = i; }
    const mark = (i, above, text) => { const x = X(i); const y = Y(pts[i].v); const ty = above ? y - 8 : y + 15; const anchor = x < pad.l + 40 ? 'start' : x > W - pad.r - 40 ? 'end' : 'middle'; return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3" fill="var(--panel-strong)" stroke="${color}" stroke-width="1.5"/><text x="${x.toFixed(1)}" y="${ty.toFixed(1)}" text-anchor="${anchor}" class="pd-mark">${text}</text>`; };
    const yfmt = (v, dg) => (tg.unit === '%' ? `${v.toFixed(Math.max(dg, 1))}%` : Math.abs(v) >= 1e4 ? fmt(v, 0) : v.toFixed(dg));
    const last = pts.at(-1);
    const body = `<defs><linearGradient id="pdFill" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity=".2"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs>
      ${yAxis(lo, hi, Y, W, pad, yfmt)}
      <line x1="${pad.l}" x2="${W - pad.r}" y1="${baseY}" y2="${baseY}" class="pd-base"/><text x="${W - pad.r + 6}" y="${(Number(baseY) + 3).toFixed(1)}" class="pd-base-label">起点</text>
      <path d="${area}" fill="url(#pdFill)"/><polyline points="${line.join(' ')}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round"/>
      ${iHi > 0 && pts.length > 3 ? mark(iHi, true, `高 ${fmt(vals[iHi], tg.digits)}`) : ''}${iLo > 0 && iLo !== iHi && pts.length > 3 ? mark(iLo, false, `低 ${fmt(vals[iLo], tg.digits)}`) : ''}
      <circle cx="${X(pts.length - 1).toFixed(1)}" cy="${Y(last.v).toFixed(1)}" r="4" fill="${color}" stroke="var(--panel-strong)" stroke-width="2"/>
      <text x="${(X(pts.length - 1) + 8).toFixed(1)}" y="${(Y(last.v) - 6).toFixed(1)}" class="fp-direct">${fmt(last.v, tg.digits)}</text>
      <text x="${(X(pts.length - 1) + 8).toFixed(1)}" y="${(Y(last.v) + 9).toFixed(1)}" class="pd-direct-sub ${cls(m.change)}">${tg.kind === 'level' ? sgn(m.change, tg.unit === '%' ? 3 : 1) : pc(m.ret)}</text>
      ${xLabels(pts, X, H, intraday)}`;
    box.innerHTML = shell(W, H, pad, body, `${tg.label} 区间走势`);
    box.querySelector('.fp-cross-dot').setAttribute('fill', color);
    hover(box, pts.length, X, (i) => Y(pts[i].v), (i) => {
      const p = pts[i]; const prev = pts[i - 1];
      const vsBase = tg.kind === 'level' ? changeText(p.v - pts[0].v, tg) : pc(p.a / pts[0].a - 1);
      const step = i === 0 ? '' : tg.kind === 'level' ? changeText(p.v - prev.v, tg) : pc(p.a / prev.a - 1);
      return `<b>${esc(stamp(p, intraday))}${i === 0 ? ' · 起点' : ''}</b><span>${tg.kind === 'level' ? '读数' : '数值'} <strong>${valueText(p.v, tg)}</strong></span>${i ? `<span>较起点 <strong class="${cls(p.a - pts[0].a)}">${vsBase}</strong></span><span>本期 <strong class="${cls(p.a - prev.a)}">${step}</strong></span>` : ''}${p.vol ? `<span>成交量 ${fmtBig(p.vol)}</span>` : ''}${tg.footprint && isNum(p.idx) ? `<span>沪深300 ${fmt(p.idx, 2)}</span>` : ''}`;
    });
  }

  function subChart(box) {
    const { target: tg, res } = ps.result; const pts = res.pts; const intraday = tg.intraday; const level = tg.kind === 'level';
    const W = Math.max(320, box.clientWidth); const H = W < 560 ? 150 : 170; const pad = { l: 52, r: 66, t: 12, b: 22 };
    const X = xScale(pts, W, pad, intraday);
    const hasRel = Boolean(res.bench?.rel?.length) && !level;
    const tabText = { bars: level ? '逐期变化' : '逐期涨跌', dd: level ? '回落' : '回撤', rel: '相对基准' };
    document.querySelectorAll('#periodSubTabs button').forEach((b) => { b.textContent = tabText[b.dataset.sub]; });
    const sub = ps.sub === 'rel' && !hasRel ? 'bars' : ps.sub;
    document.querySelectorAll('#periodSubTabs button').forEach((b) => { b.classList.toggle('active', b.dataset.sub === sub); b.hidden = b.dataset.sub === 'rel' && !hasRel; });
    $('#periodLegend').innerHTML = sub === 'rel' ? `<span><i style="background:${COLORS.line}"></i>${esc(tg.label.split(' · ')[0])}</span><span><i class="dash" style="border-color:${COLORS.bench}"></i>${esc(res.bench.name)}</span><small>起点 = 100</small>` : '';
    if (sub === 'bars') {
      const vals = pts.map((p, i) => (i === 0 ? 0 : level ? p.v - pts[i - 1].v : (p.a / pts[i - 1].a - 1) * 100));
      const lo = Math.min(0, ...vals); const hi = Math.max(0, ...vals) || 1e-6; const Y = (v) => pad.t + (1 - (v - lo) / (hi - lo || 1)) * (H - pad.t - pad.b);
      const slot = (W - pad.l - pad.r) / Math.max(1, pts.length - 1); const bw = Math.max(1, Math.min(14, slot * 0.7));
      const bars = vals.slice(1).map((v, j) => { const i = j + 1; const y = Math.min(Y(0), Y(v)); const h = Math.max(1, Math.abs(Y(v) - Y(0))); return `<rect x="${(X(i) - bw / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="${Math.min(2, bw / 2)}" fill="${v >= 0 ? COLORS.up : COLORS.down}" opacity=".85"/>`; }).join('');
      const unit = level ? (tg.unit === '%' ? 'pp' : '') : '%';
      box.innerHTML = shell(W, H, pad, `${yAxis(lo, hi, Y, W, pad, (v, dg) => `${v.toFixed(dg)}${unit}`, tickCount(lo, hi))}${bars}${xLabels(pts, X, H, intraday)}`, '逐期涨跌', false);
      hover(box, pts.length, X, null, (i) => (i === 0 ? `<b>${esc(stamp(pts[0], intraday))} · 起点</b>` : `<b>${esc(stamp(pts[i], intraday))}</b><span>本期 <strong class="${cls(vals[i])}">${level ? changeText(vals[i], tg) : sgn(vals[i], 2, '%')}</strong></span>`));
    } else if (sub === 'dd') {
      let peak = pts[0][level ? 'v' : 'a']; const dd = pts.map((p) => { const x = level ? p.v : p.a; peak = Math.max(peak, x); return level ? x - peak : (x / peak - 1) * 100; });
      const lo = Math.min(...dd, level ? -0.01 : -0.1); const Y = (v) => pad.t + (1 - (v - lo) / (0 - lo || 1)) * (H - pad.t - pad.b);
      const line = dd.map((v, i) => `${X(i).toFixed(1)},${Y(v).toFixed(1)}`);
      const area = `M${X(0).toFixed(1)},${Y(0).toFixed(1)} L${line.join(' L')} L${X(pts.length - 1).toFixed(1)},${Y(0).toFixed(1)} Z`;
      const unit = level ? (tg.unit === '%' ? 'pp' : '') : '%';
      box.innerHTML = shell(W, H, pad, `${yAxis(lo, 0, Y, W, pad, (v, dg) => `${v.toFixed(dg)}${unit}`, tickCount(lo, 0))}<path d="${area}" fill="${COLORS.down}" opacity=".16"/><polyline points="${line.join(' ')}" fill="none" stroke="${COLORS.down}" stroke-width="1.6"/>${xLabels(pts, X, H, intraday)}`, '距区间高点回撤');
      box.querySelector('.fp-cross-dot').setAttribute('fill', COLORS.down);
      hover(box, pts.length, X, (i) => Y(dd[i]), (i) => `<b>${esc(stamp(pts[i], intraday))}</b><span>距区间内前高 <strong class="${cls(dd[i])}">${level ? changeText(dd[i], tg) : sgn(dd[i], 2, '%')}</strong></span>`);
    } else {
      const rel = res.bench.rel; const relX = (k) => X(rel[k].i);
      const all = rel.flatMap((r) => [r.t, r.b]); let lo = Math.min(...all); let hi = Math.max(...all); const pv = (hi - lo) * 0.12 || 1; lo -= pv; hi += pv;
      const Y = (v) => pad.t + (1 - (v - lo) / (hi - lo)) * (H - pad.t - pad.b);
      const lt = rel.map((r, k) => `${relX(k).toFixed(1)},${Y(r.t).toFixed(1)}`).join(' '); const lb = rel.map((r, k) => `${relX(k).toFixed(1)},${Y(r.b).toFixed(1)}`).join(' ');
      const last = rel.at(-1);
      const body = `${yAxis(lo, hi, Y, W, pad, (v, dg) => v.toFixed(dg), 3)}<line x1="${pad.l}" x2="${W - pad.r}" y1="${Y(100).toFixed(1)}" y2="${Y(100).toFixed(1)}" class="pd-base"/>
        <polyline points="${lb}" fill="none" stroke="${COLORS.bench}" stroke-width="1.8" stroke-dasharray="5 3"/><polyline points="${lt}" fill="none" stroke="${COLORS.line}" stroke-width="2"/>
        <text x="${(relX(rel.length - 1) + 8).toFixed(1)}" y="${(Y(last.t) + (last.t >= last.b ? -2 : 10)).toFixed(1)}" class="pd-direct-sub">${fmt(last.t, 1)}</text>
        <text x="${(relX(rel.length - 1) + 8).toFixed(1)}" y="${(Y(last.b) + (last.t >= last.b ? 10 : -2)).toFixed(1)}" class="pd-direct-sub">${fmt(last.b, 1)}</text>${xLabels(pts, X, H, intraday)}`;
      box.innerHTML = shell(W, H, pad, body, '相对基准（起点 = 100）');
      const idxOf = new Map(rel.map((r, k) => [r.i, k]));
      hover(box, pts.length, X, (i) => Y((rel[idxOf.get(i)] || rel[0]).t), (i) => { const r = rel[idxOf.get(i)]; if (!r) return `<b>${esc(stamp(pts[i], intraday))}</b>`; return `<b>${esc(stamp(pts[i], intraday))}</b><span>标的 <strong>${fmt(r.t, 2)}</strong></span><span>${esc(res.bench.name)} <strong>${fmt(r.b, 2)}</strong></span><span>相对强弱 <strong class="${cls(r.t - r.b)}">${sgn(r.t - r.b, 2)}</strong></span>`; });
    }
  }

  function fmtBig(x) { if (!isNum(x)) return '--'; const a = Math.abs(x); return a >= 1e12 ? `${fmt(x / 1e12, 2)} 万亿` : a >= 1e8 ? `${fmt(x / 1e8, 2)} 亿` : a >= 1e4 ? `${fmt(x / 1e4, 1)} 万` : fmt(x, 0); }

  // ------------------------------------------------------------------ tiles, buckets, grid
  function tiles() {
    const { target: tg, res } = ps.result; const m = res.m; const b = res.bench; const intraday = tg.intraday;
    const tile = (label, value, sub, k = '') => `<div class="fp-kpi"><span>${label}</span><strong class="${k}">${value}</strong><small>${sub}</small></div>`;
    const span = `${valueText(m.start, tg)} → ${valueText(m.end, tg)}`;
    const ddSub = (x) => (x.value ? `${esc(stamp(x.peak, intraday))} → ${esc(stamp(x.trough, intraday))}` : '区间内没有回落');
    const out = [];
    if (tg.kind === 'level') {
      const ld = tg.unit === '%' ? 3 : 1; const short = tg.unit === '%' ? 'pp' : tg.changeUnit; const pu = tg.unit === '%' ? '%' : '';
      out.push(tile('区间变化', `<b class="${cls(m.change)}">${sgn(m.change, ld)}</b><em>${tg.changeUnit}</em>`, `${span}${tg.mood ? ` · 前一等长区间 ${sgn(m.prev, ld, short)}` : ` · 相对 ${pc(m.rel)}`}`));
      out.push(tile('区间最高 / 最低', `${fmt(m.high?.v, tg.digits)}${pu}<em>/ ${fmt(m.low?.v, tg.digits)}${pu}</em>`, `高 ${esc(m.high?.p?.d || '--')} · 低 ${esc(m.low?.p?.d || '--')}`));
      out.push(tile('最大回落', `<b class="${cls(m.maxDD.value)}">${sgn(m.maxDD.value, ld)}</b><em>${tg.changeUnit}</em>`, `${ddSub(m.maxDD)} · 最大回升 ${sgn(m.maxUp.value, ld, short)}`));
      if (tg.footprint) out.push(tile('区间净申购', `<b class="${cls(m.net)}">${sgn(m.net, 1)}</b><em>亿元</em>`, `同期沪深300 <b class="${cls(m.idxRet)}">${pc(m.idxRet)}</b>`));
      else out.push(tile('当前读数 · 历史分位', `${fmt(m.end, 1)}<em>${moodLabel(m.end)}</em>`, `近一年分位 ${isNum(m.pct) ? `${Math.round(m.pct)}%` : '--'} · 区间均值 ${fmt(m.avgLevel, 1)}`));
      return out.join('');
    }
    out.push(tile('区间涨跌幅', `<b class="${cls(m.ret)}">${pc(m.ret)}</b>`, `${tg.quantity ? '变化' : '涨跌额'} <b class="${cls(m.change)}">${sgn(m.change, tg.digits)}</b> · ${span}`));
    if (tg.quantity) {
      out.push(tg.footprint ? tile('区间净申购', `<b class="${cls(m.net)}">${sgn(m.net, 1)}</b><em>亿元</em>`, `同期沪深300 <b class="${cls(m.idxRet)}">${pc(m.idxRet)}</b> · 规模变化 = 净申购 + 涨跌`)
        : tile('前一等长区间', `<b class="${cls(m.prev)}">${pc(m.prev)}</b>`, `区间最高 ${fmt(m.high?.v, tg.digits)} · 最低 ${fmt(m.low?.v, tg.digits)}`));
      out.push(tile('最大回落', `<b class="${cls(m.maxDD.value)}">${pc(m.maxDD.value)}</b>`, ddSub(m.maxDD)));
      out.push(tile('上升 / 下降期数', `${m.up}<em>/ ${m.down}</em>`, `最大单期 ${pc(m.best?.r)} / ${pc(m.worst?.r)}`));
      return out.join('');
    }
    out.push(tile('年化波动率', pcu(m.vol), `振幅 ${pcu(m.amplitude)} · 下行波动 ${pcu(m.downVol)}`));
    out.push(tile('最大回撤', `<b class="${cls(m.maxDD.value)}">${pc(m.maxDD.value)}</b>`, `${ddSub(m.maxDD)} · 最大反弹 ${pc(m.maxUp.value)}`));
    if (b && isNum(b.ret)) out.push(tile(`相对 ${esc(b.name)}`, `<b class="${cls(m.ret - b.ret)}">${pc(m.ret - b.ret)}</b>`, `基准 <b class="${cls(b.ret)}">${pc(b.ret)}</b> · β ${fmt(b.beta, 2)} · 相关 ${fmt(b.corr, 2)}`));
    else out.push(tile('前一等长区间', `<b class="${cls(m.prev)}">${pc(m.prev)}</b>`, `胜率 ${pcu(m.winRate, 0)} · ${m.up} 涨 / ${m.down} 跌`));
    return out.join('');
  }
  function moodLabel(s) { return !isNum(s) ? '' : s < 25 ? '极度恐惧' : s < 45 ? '恐惧' : s < 55 ? '中性' : s < 75 ? '贪婪' : '极度贪婪'; }

  function bucketsHtml() {
    const { target: tg, res } = ps.result; const bk = res.buckets; const level = tg.kind === 'level';
    const items = bk.items.slice(-36); if (!items.length) return '';
    const lab = (it) => (bk.mode === 'day' ? `${Number(it.k.slice(5, 7))}/${Number(it.k.slice(8))}` : bk.mode === 'week' ? `${Number(it.k.slice(5, 7))}/${Number(it.k.slice(8))} 周` : bk.mode === 'month' ? `${it.k.slice(2, 4)}/${it.k.slice(5)}` : it.k);
    const maxAbs = Math.max(...items.map((it) => Math.abs(it.value))) || 1;
    return `<div class="fp-chart-title">${BUCKET_LABEL[bk.mode]}${level ? '变化' : '涨跌'}${bk.items.length > 36 ? '（最近 36 段）' : ''}</div><div class="pd-buckets">${items.map((it) => {
      const a = Math.min(1, Math.abs(it.value) / maxAbs); const bg = it.value >= 0 ? `rgba(80,227,194,${(0.06 + a * 0.26).toFixed(2)})` : `rgba(255,110,119,${(0.06 + a * 0.26).toFixed(2)})`;
      return `<div class="pd-bucket" style="background:${bg}" title="${esc(it.from)} → ${esc(it.to)}"><span>${esc(lab(it))}</span><strong>${level ? sgn(it.value, tg.unit === '%' ? 3 : 1) : pc(it.value)}</strong></div>`;
    }).join('')}</div>`;
  }

  function grid() {
    const { target: tg, res, rf } = ps.result; const m = res.m; const b = res.bench; const intraday = tg.intraday; const level = tg.kind === 'level';
    const kv = (label, value, k = '') => `<div class="kv"><span>${label}</span><strong class="${k}">${value}</strong></div>`;
    const at = (p) => (p ? ` · ${esc(stamp(p, intraday))}` : '');
    const unitBars = intraday ? '根' : '期';
    const cells = [kv(`起点（${esc(stamp(res.pts[0], intraday))}）`, valueText(m.start, tg)), kv(`终点（${esc(stamp(res.pts.at(-1), intraday))}）`, valueText(m.end, tg))];
    if (level) {
      cells.push(kv('区间变化', changeText(m.change, tg), cls(m.change)), ...(tg.mood ? [] : [kv('相对变化', pc(m.rel), cls(m.rel))]),
        kv('区间最高', `${fmt(m.high?.v, tg.digits)}${at(m.high?.p)}`), kv('区间最低', `${fmt(m.low?.v, tg.digits)}${at(m.low?.p)}`),
        kv('区间均值', fmt(m.avgLevel, tg.digits)), kv('单期变化标准差', fmt(m.sdChange, tg.unit === '%' ? 3 : 2)),
        kv('平均单期变动（绝对值）', fmt(m.avgAbs, tg.unit === '%' ? 3 : 2)), kv('最大回落', changeText(m.maxDD.value, tg), cls(m.maxDD.value)),
        kv('最大回升', changeText(m.maxUp.value, tg), cls(m.maxUp.value)), kv('上升 / 下降期数', `${m.up} / ${m.down}`),
        kv('前一等长区间变化', isNum(m.prev) ? changeText(m.prev, tg) : '--', cls(m.prev)), kv(tg.mood ? '终点在近一年的分位' : '终点在全部历史的分位', isNum(m.pct) ? `${Math.round(m.pct)}%` : '--'));
      if (tg.footprint) cells.push(kv('区间净申购', `${sgn(m.net, 1)} 亿元`, cls(m.net)), kv('同期沪深300', pc(m.idxRet), cls(m.idxRet)));
      return pad(cells);
    }
    cells.push(kv(tg.quantity ? '变化量' : '涨跌额', `${sgn(m.change, tg.digits)}${tg.unit ? ` ${tg.unit}` : ''}`, cls(m.change)), kv('涨跌幅', pc(m.ret), cls(m.ret)),
      kv(tg.quantity ? '区间最高' : '区间最高（含盘中）', `${fmt(m.high?.v, tg.digits)}${at(m.high?.p)}`), kv(tg.quantity ? '区间最低' : '区间最低（含盘中）', `${fmt(m.low?.v, tg.digits)}${at(m.low?.p)}`));
    if (!tg.quantity) cells.push(kv('振幅（高低差 ÷ 起点）', pcu(m.amplitude)), kv('年化波动率', pcu(m.vol)), kv('下行波动率（年化）', pcu(m.downVol)), kv(`单${unitBars} VaR 95%`, m.var95 != null ? pcu(m.var95) : '样本 < 20'));
    cells.push(kv('最大回撤', `${pc(m.maxDD.value)}${m.maxDD.value ? at(m.maxDD.trough) : ''}`, cls(m.maxDD.value)), kv('最大反弹', `${pc(m.maxUp.value)}${m.maxUp.value ? at(m.maxUp.peak) : ''}`, cls(m.maxUp.value)),
      kv(`上涨 / 下跌${unitBars}数`, `${m.up} / ${m.down}`), kv('胜率', pcu(m.winRate, 0)), kv(`平均每${unitBars}`, pc(m.avg, 3), cls(m.avg)),
      kv(`最大单${unitBars}涨幅`, `${pc(m.best?.r)}${at(m.best?.p)}`, cls(m.best?.r)), kv(`最大单${unitBars}跌幅`, `${pc(m.worst?.r)}${at(m.worst?.p)}`, cls(m.worst?.r)),
      kv('前一等长区间', pc(m.prev), cls(m.prev)));
    if (!tg.quantity) {
      cells.push(kv('年化收益', m.annRet != null ? pc(m.annRet) : '区间 < 60 天', cls(m.annRet)), kv(`夏普比率（rf ${pcu(rf, 1)}）`, m.sharpe != null ? fmt(m.sharpe, 2) : '区间 < 60 天'),
        kv('趋势一致性 R²', m.r2 != null ? fmt(m.r2, 2) : '--'));
      if (m.volAvg) cells.push(kv(`${intraday ? '每根' : '日均'}成交量`, fmtBig(m.volAvg)), kv('成交量 vs 前一区间', m.prevVolAvg ? pc(m.volAvg / m.prevVolAvg - 1, 1) : '--', cls(m.prevVolAvg ? m.volAvg - m.prevVolAvg : null)));
    }
    if (tg.footprint) cells.push(kv('区间净申购', `${sgn(m.net, 1)} 亿元`, cls(m.net)), kv('同期沪深300', pc(m.idxRet), cls(m.idxRet)));
    if (b && isNum(b.ret) && !tg.quantity) cells.push(kv(`基准（${esc(b.name)}）涨跌`, pc(b.ret), cls(b.ret)), kv('超额收益', pc(m.ret - b.ret), cls(m.ret - b.ret)), kv('Beta', b.beta != null ? fmt(b.beta, 2) : intraday ? '分钟线不计算' : '样本不足'), kv('相关系数', b.corr != null ? fmt(b.corr, 2) : '--'));
    return pad(cells);
  }

  function pad(cells) { while (cells.length % 4) cells.push('<div class="kv pd-empty"></div>'); return cells.join(''); }

  function notes() {
    const { target: tg, w, res } = ps.result; const list = [];
    list.push(`区间 = ${w.from} 之后到 ${w.to}：起点取 ${w.from} 当天或之前最后一根${tg.intraday ? ' K 线' : '收盘'}（${stamp(res.pts[0], tg.intraday)}），所以“近 7 天”是今天对 7 个自然日前的收盘，自定义区间包含起始日当天的涨跌。`);
    if (tg.kind === 'price' && !tg.quantity) list.push(`涨跌幅、回撤和波动用复权收盘价（含分红拆股），起点 / 终点 / 高低点显示原始价格；年化波动率 = 单期收益标准差 × √(每年${tg.intraday ? ` ${Math.round(barsPerYear(tg.points, true, tg.symbol))} 根 ${GRAN_LABEL[tg.gran]} K 线` : ` ${barsPerYear(tg.points, false, tg.symbol)} 个交易日`})；VaR 为历史法；Beta / 相关系数用与基准共同交易日的日收益计算。`);
    if (tg.kind === 'level') list.push(`${tg.mood ? '情绪综合值' : '比例'}是水平量，变化用${tg.changeUnit}表示（不是涨跌幅）；“最大回落”= 区间内从前高到后低的最大下降。`);
    if (tg.footprint) list.push('净申购 = 本期规模 −（上期规模 × 沪深300 涨跌幅），按相邻数据点累加；最近约 120 个交易日每天一个数据点，更早约每周一个（更早时期的短窗口可能只含 1–2 个点）。');
    if (res.s.baseMissing) list.push(`⚠ 数据从 ${res.pts[0].d} 才开始，起点改用第一条数据。`);
    if (tg.note) list.push(`⚠ ${tg.note}`);
    if (tg.demo) list.push('⚠ 当前标的使用演示数据（实时行情接口不可用），结果不代表真实行情。');
    if (ps.result.res.benchError) list.push(`⚠ 基准 ${ps.result.res.benchError} 行情读取失败，未做基准对比。`);
    return list.map((n) => `<span>${esc(n)}</span>`).join('');
  }

  function render() {
    if (!ps.result) return;
    const { target: tg, w, res } = ps.result;
    const gran = tg.kind === 'price' && !tg.quantity ? GRAN_LABEL[tg.gran] : '日度数据';
    $('#periodSummary').innerHTML = `<strong>${esc(tg.label)}</strong><span>${RANGE_LABEL[ps.range]} · ${esc(stamp(res.pts[0], tg.intraday))} → ${esc(stamp(res.pts.at(-1), tg.intraday))} · ${res.m.bars} ${tg.intraday ? '根 K 线' : '个数据点'} · ${gran}</span>`;
    $('#periodKpis').innerHTML = tiles();
    $('#periodBody').hidden = false;
    mainChart($('#periodMain'));
    subChart($('#periodSub'));
    $('#periodBuckets').innerHTML = bucketsHtml();
    $('#periodGrid').innerHTML = grid();
    $('#periodNote').innerHTML = notes();
    const warn = Boolean(tg.note || tg.demo || res.s.baseMissing || res.benchError);
    setStatus(`${w.to} · ${gran}${tg.demo ? ' · 演示数据' : ''}`, warn);
    const from = $('#periodFrom'); const to = $('#periodTo');
    if (from && to) { const first = tg.points[0].d; const last = tg.points.at(-1).d; [from, to].forEach((el) => { el.min = first; el.max = last; }); if (ps.range !== 'custom' || !from.value) { from.value = addDays(w.from, 1); to.value = w.to; } }
  }

  // ------------------------------------------------------------------ CSV export
  function exportCsv() {
    if (!ps.result) return;
    const { target: tg, w, res } = ps.result; const pts = res.pts; const level = tg.kind === 'level';
    const rel = new Map((res.bench?.rel || []).map((r) => [r.p, r]));
    const head = ['时间', tg.kind === 'level' ? `读数${tg.unit ? `(${tg.unit})` : ''}` : `数值${tg.unit ? `(${tg.unit})` : ''}`, ...(level ? [] : ['复权值']), level ? `较起点(${tg.changeUnit})` : '较起点涨跌幅', level ? `本期变化(${tg.changeUnit})` : '本期涨跌幅', ...(pts.some((p) => p.vol) ? ['成交量'] : []), ...(rel.size ? [`标的(起点=100)`, `${res.bench.name}(起点=100)`] : [])];
    const rows = pts.map((p, i) => [stamp(p, tg.intraday), p.v, ...(level ? [] : [p.a]), level ? p.v - pts[0].v : p.a / pts[0].a - 1, i ? (level ? p.v - pts[i - 1].v : p.a / pts[i - 1].a - 1) : '', ...(pts.some((q) => q.vol) ? [p.vol || ''] : []), ...(rel.size ? [rel.get(p)?.t ?? '', rel.get(p)?.b ?? ''] : [])]);
    const csv = [head, ...rows].map((r) => r.map((x) => (typeof x === 'number' ? +x.toPrecision(10) : `"${String(x).replace(/"/g, '""')}"`)).join(',')).join('\n');
    const blob = new Blob(['﻿', csv], { type: 'text/csv;charset=utf-8' }); const a = document.createElement('a');
    const name = (tg.symbol || tg.label.split(' ')[0]).replace(/[^\w.一-龥-]+/g, '_');
    a.href = URL.createObjectURL(blob); a.download = `QuantScope_区间分析_${name}_${addDays(w.from, 1)}_${w.to}.csv`; document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }

  // ------------------------------------------------------------------ controls
  function syncControls() {
    const sel = $('#periodTarget'); const cur = app().symbol || '';
    const opt = sel?.querySelector('option[value="current"]'); if (opt) opt.textContent = `当前分析标的${cur ? `（${cur}）` : ''}`;
    const price = ps.target === 'current' || ps.target === 'symbol';
    $('#periodSymbolWrap').hidden = ps.target !== 'symbol';
    $('#periodCustom').hidden = ps.range !== 'custom';
    ['#periodGran', '#periodBench'].forEach((s) => { const el = $(s); if (el) { el.disabled = !price; el.closest('label').classList.toggle('is-off', !price); } });
    document.querySelectorAll('#periodRange button').forEach((b) => b.classList.toggle('active', b.dataset.range === ps.range));
  }
  function setSymbolFromInput() {
    const raw = $('#periodSymbolInput').value; const s = deps().normalizeSymbol ? deps().normalizeSymbol(raw) : raw.trim().toUpperCase();
    if (!s || !/^[A-Z0-9.^=_:-]{1,20}$/.test(s)) { deps().showToast?.('请输入合法代码，例如 AAPL、600519、0700.HK、BTC-USD'); return; }
    $('#periodSymbolInput').value = s; ps.symbol = s; refresh();
  }

  function init(options = {}) {
    ps.deps = options;
    if (!$('#periodPanel')) return;
    $('#periodTarget').addEventListener('change', (e) => { ps.target = e.target.value; if (ps.target === 'symbol' && !ps.symbol) { syncControls(); $('#periodSymbolInput').focus(); return; } refresh(); });
    $('#periodSymbolGo').addEventListener('click', setSymbolFromInput);
    $('#periodSymbolInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') setSymbolFromInput(); });
    $('#periodRange').addEventListener('click', (e) => { const b = e.target.closest('button[data-range]'); if (!b) return; ps.range = b.dataset.range; if (ps.range === 'custom') { syncControls(); const f = $('#periodFrom').value; const t2 = $('#periodTo').value; if (!f || !t2) return; ps.custom = { from: f, to: t2 }; } refresh(); });
    $('#periodApply').addEventListener('click', () => { const f = $('#periodFrom').value; const t = $('#periodTo').value; if (!f || !t) { deps().showToast?.('请选择开始和结束日期'); return; } ps.custom = { from: f, to: t }; ps.range = 'custom'; refresh(); });
    $('#periodGran').addEventListener('change', (e) => { ps.gran = e.target.value; refresh(); });
    $('#periodBench').addEventListener('change', (e) => { ps.bench = e.target.value; refresh(); });
    $('#periodSubTabs').addEventListener('click', (e) => { const b = e.target.closest('button[data-sub]'); if (!b || !ps.result) return; ps.sub = b.dataset.sub; subChart($('#periodSub')); });
    $('#periodExport').addEventListener('click', exportCsv);
    let t = null; root.addEventListener('resize', () => { clearTimeout(t); t = setTimeout(() => { if (ps.result) { mainChart($('#periodMain')); subChart($('#periodSub')); } }, 150); });
    syncControls();
  }
  /** Called by app.js after the analysed symbol's data has loaded. */
  function onCurrent() { if (ps.target === 'current' || !ps.result) refresh(); else syncControls(); }

  root.QSPeriod = { ...api, init, refresh, onCurrent, _state: ps };
}(typeof window !== 'undefined' ? window : globalThis));
