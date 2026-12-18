/*
 * QuantScope v2.9 — multi-asset comparison (多标的对比): up to six stocks / indices / assets over one window.
 *
 *   · performance indexed to 100 at the window's base date (adjusted closes, each in its own currency)
 *   · per-asset return, annualised return / volatility, max drawdown, Sharpe, beta and correlation vs a chosen benchmark
 *   · correlation matrix of daily returns on common trading days
 *   · equal-weight, minimum-variance and maximum-Sharpe long-only portfolios (5 % weight grid) and the efficient
 *     frontier of the same grid — in-sample statistics, a description of the window, not a forecast
 *
 * Window convention and the return / risk maths come from period.js (QSPeriod), so the numbers match the
 * period-analysis panel. Compute functions are exported for tests/compare.test.js; the DOM part runs in the browser.
 */
(function (root) {
  'use strict';
  const P = root.QSPeriod || (typeof require !== 'undefined' ? require('./period.js') : null);
  const DAY = 864e5;
  const isNum = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
  const mean = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);
  // validated categorical order (dataviz validator, dark surface #111a25, adjacent pairs: CVD ΔE ≥ 12.8, normal ≥ 20.1)
  const COLORS = ['#00a888', '#e76624', '#338ced', '#d28e05', '#9887ef', '#e24d8b'];
  const MAX = 6;
  const GRID_STEPS = 20;            // 5 % weight grid

  // ------------------------------------------------------------------ windows (period.js convention: base = last bar <= from)
  function compareWindow(range, lastDate, firstDate) {
    if (range === '6m') { const from = P.addMonths(lastDate, -6); return { from, to: lastDate, days: Math.round((Date.parse(lastDate) - Date.parse(from)) / DAY) }; }
    if (range === '3y') { const from = P.addMonths(lastDate, -36); return { from, to: lastDate, days: Math.round((Date.parse(lastDate) - Date.parse(from)) / DAY) }; }
    if (range === 'all') { const from = firstDate || P.addMonths(lastDate, -60); return { from, to: lastDate, days: Math.round((Date.parse(lastDate) - Date.parse(from)) / DAY) }; }
    return P.resolveWindow(range, lastDate);
  }

  // ------------------------------------------------------------------ common-date returns
  /** Daily returns on the dates every series traded, inside (from, to], chained from the last common date <= from. */
  function commonReturns(seriesList, w) {
    const maps = seriesList.map((s) => new Map(s.points.map((p) => [p.d, p.a])));
    const dates = [...maps[0].keys()].filter((d) => d <= w.to && maps.every((m) => m.has(d))).sort();
    let start = -1; dates.forEach((d, i) => { if (d <= w.from) start = i; });
    const use = dates.slice(Math.max(0, start));
    const rets = seriesList.map(() => []);
    for (let i = 1; i < use.length; i += 1) maps.forEach((m, k) => rets[k].push(m.get(use[i]) / m.get(use[i - 1]) - 1));
    return { dates: use, rets };
  }
  function corrMatrix(rets) {
    const n = rets.length; const T = rets[0]?.length || 0; const mu = rets.map(mean);
    const out = Array.from({ length: n }, () => new Array(n).fill(null));
    if (T < 3) return out;
    for (let i = 0; i < n; i += 1) for (let j = i; j < n; j += 1) {
      let sxy = 0; let sxx = 0; let syy = 0;
      for (let t = 0; t < T; t += 1) { const x = rets[i][t] - mu[i]; const y = rets[j][t] - mu[j]; sxy += x * y; sxx += x * x; syy += y * y; }
      const c = sxx && syy ? sxy / Math.sqrt(sxx * syy) : null; out[i][j] = c; out[j][i] = c;
    }
    return out;
  }
  function covMatrix(rets, scale = 252) {
    const n = rets.length; const T = rets[0].length; const mu = rets.map(mean);
    const out = Array.from({ length: n }, () => new Array(n).fill(0));
    for (let i = 0; i < n; i += 1) for (let j = i; j < n; j += 1) {
      let s = 0; for (let t = 0; t < T; t += 1) s += (rets[i][t] - mu[i]) * (rets[j][t] - mu[j]);
      out[i][j] = out[j][i] = (s / (T - 1)) * scale;
    }
    return out;
  }

  // ------------------------------------------------------------------ portfolios
  function* compositions(n, K) {
    const a = new Array(n).fill(0);
    function* rec(i, left) {
      if (i === n - 1) { a[i] = left; yield a; return; }
      for (let k = left; k >= 0; k -= 1) { a[i] = k; yield* rec(i + 1, left - k); }
    }
    yield* rec(0, K);
  }
  function pathStats(rets, weights, scale = 252) {
    const T = rets[0].length; let level = 1; let peak = 1; let maxDD = 0; const daily = [];
    for (let t = 0; t < T; t += 1) {
      let r = 0; weights.forEach((wt, i) => { r += wt * rets[i][t]; }); daily.push(r);
      level *= 1 + r; peak = Math.max(peak, level); maxDD = Math.min(maxDD, level / peak - 1);
    }
    const m = mean(daily); const sd = Math.sqrt(daily.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, T - 1));
    return { total: level - 1, maxDD, annRet: m * scale, vol: sd * Math.sqrt(scale) };
  }
  /** Long-only portfolios on a 5 % grid (exhaustive for <= 6 assets): equal weight, minimum variance, maximum Sharpe. */
  function portfolios(rets, rf = 0, scale = 252) {
    const n = rets.length; const T = rets[0]?.length || 0;
    if (n < 2 || T < 20) return null;
    const mu = rets.map((r) => mean(r) * scale); const cov = covMatrix(rets, scale);
    const stat = (w) => { let ret = 0; let v = 0; for (let i = 0; i < n; i += 1) { ret += w[i] * mu[i]; for (let j = 0; j < n; j += 1) v += w[i] * w[j] * cov[i][j]; } return { ret, vol: Math.sqrt(Math.max(v, 0)) }; };
    let minVar = null; let maxSharpe = null; const cloud = [];
    for (const c of compositions(n, GRID_STEPS)) {
      const w = c.map((k) => k / GRID_STEPS); const s = stat(w); cloud.push(s);
      if (!minVar || s.vol < minVar.vol - 1e-12) minVar = { w, ...s };
      const sh = s.vol > 0 ? (s.ret - rf) / s.vol : -Infinity;
      if (!maxSharpe || sh > maxSharpe.sharpe + 1e-12) maxSharpe = { w, ...s, sharpe: sh };
    }
    const ew = new Array(n).fill(1 / n);
    const out = [['equal', '等权', ew], ['minvar', '最小方差', minVar.w], ['maxsharpe', '最大夏普', maxSharpe.w]].map(([key, label, w]) => {
      const s = stat(w); const path = pathStats(rets, w, scale);
      return { key, label, w, ret: s.ret, vol: s.vol, sharpe: s.vol > 0 ? (s.ret - rf) / s.vol : null, total: path.total, maxDD: path.maxDD };
    });
    // efficient frontier of the grid: best return per volatility bucket, from the minimum-variance point upwards
    const vMin = minVar.vol; const vMax = Math.max(...cloud.map((s) => s.vol)); const bins = 36; const best = new Array(bins + 1).fill(null);
    cloud.forEach((s) => { if (s.vol < vMin - 1e-12) return; const b = Math.round(((s.vol - vMin) / ((vMax - vMin) || 1)) * bins); if (!best[b] || s.ret > best[b].ret) best[b] = s; });
    const frontier = []; let top = -Infinity;
    best.forEach((s) => { if (s && s.ret > top) { frontier.push(s); top = s.ret; } });
    return { mu, cov, portfolios: out, frontier, n: T };
  }

  /** Everything the panel shows for one window. seriesList: [{symbol, points, currency}] with >= 2 points each. */
  function compareAnalyze(seriesList, w, opts = {}) {
    const rows = seriesList.map((s) => {
      const sl = P.sliceWindow(s.points, w.from, w.to);
      if (!sl.ok) return { symbol: s.symbol, error: '所选区间没有数据' };
      const pts = s.points.slice(sl.b, sl.e + 1);
      const m = P.priceMetrics(pts, { bpy: P.barsPerYear(s.points, false, s.symbol), rf: opts.rf || 0 });
      return { symbol: s.symbol, pts, m, baseMissing: sl.baseMissing, base: pts[0], index: pts.map((p) => ({ t: p.t, d: p.d, v: (100 * p.a) / pts[0].a })) };
    });
    const benchIdx = seriesList.findIndex((s) => s.symbol === opts.bench);
    if (benchIdx >= 0 && !rows[benchIdx].error) {
      rows.forEach((r, i) => { if (r.error || i === benchIdx) return; const b = P.benchStats(r.pts, seriesList[benchIdx].points, w, false); r.beta = b?.beta ?? null; r.corr = b?.corr ?? null; r.excess = b && isNum(b.ret) ? r.m.ret - b.ret : null; });
    }
    const okIdx = rows.map((r, i) => (r.error ? -1 : i)).filter((i) => i >= 0);
    const common = okIdx.length >= 2 ? commonReturns(okIdx.map((i) => seriesList[i]), w) : { dates: [], rets: [] };
    const corr = okIdx.length >= 2 ? corrMatrix(common.rets) : [];
    const port = okIdx.length >= 2 ? portfolios(common.rets, opts.rf || 0) : null;
    return { rows, okIdx, common: { n: Math.max(0, common.dates.length - 1), from: common.dates[0], to: common.dates.at(-1) }, corr, port };
  }

  const api = { compareWindow, commonReturns, corrMatrix, covMatrix, portfolios, pathStats, compareAnalyze, compositions, COLORS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (!root.document) { root.QSCompare = api; return; }

  // ================================================================== browser UI
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (x, d = 2) => (isNum(x) ? Number(x).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }).replace('-', '−') : '--');
  const pc = (x, d = 1) => { if (!isNum(x)) return '--'; const r = Number((x * 100).toFixed(d)); return `${r > 0 ? '+' : r < 0 ? '−' : ''}${fmt(Math.abs(r), d)}%`; };
  const pcu = (x, d = 1) => (isNum(x) ? `${fmt(x * 100, d)}%` : '--');
  const cls = (x) => (!isNum(x) || Math.abs(x) < 1e-9 ? '' : x > 0 ? 'positive' : 'negative');
  const STORE = 'quantScope.compare.v1';
  const RANGES = [['1m', '1个月'], ['3m', '3个月'], ['6m', '6个月'], ['ytd', '今年'], ['1y', '1年'], ['3y', '3年'], ['all', '5年']];
  const cs = { symbols: [], bench: null, range: '1y', data: {}, req: 0, result: null, deps: {}, w: null };
  const deps = () => cs.deps;
  const app = () => (deps().app ? deps().app() : {});
  const label = (s) => { const l = deps().symbolLabel ? deps().symbolLabel(s) : null; return l?.short && l.short !== s ? l.short : s; };
  const nameOf = (s) => { const d = cs.data[s]; const l = deps().symbolLabel ? deps().symbolLabel(s) : null; return (d?.meta?.shortName || l?.name || s).replace(' · 自定义标的', ''); };
  const colorOf = (s) => COLORS[Math.max(0, cs.symbols.indexOf(s)) % COLORS.length];   // colour follows the entity's slot

  function save() { try { localStorage.setItem(STORE, JSON.stringify({ symbols: cs.symbols, bench: cs.bench, range: cs.range })); } catch { /* private mode */ } }
  function restore() {
    try { const s = JSON.parse(localStorage.getItem(STORE) || 'null'); if (s && Array.isArray(s.symbols) && s.symbols.length) { cs.symbols = s.symbols.slice(0, MAX); cs.bench = s.bench || null; cs.range = s.range || '1y'; return true; } } catch { /* ignore */ }
    return false;
  }
  function defaults() {
    const a = app(); const cur = a.symbol || 'AAPL'; const bench = deps().primaryBenchmark ? deps().primaryBenchmark(cur) : '^GSPC';
    const list = [cur, bench, ...(a.watchlist || [])].filter((s, i, arr) => s && arr.indexOf(s) === i).slice(0, 4);
    cs.symbols = list; cs.bench = bench !== cur ? bench : null;
  }
  const setStatus = (t, warn = false) => { const el = $('#compareStatus'); if (el) { el.textContent = t; el.className = `plan-tag ${warn ? 'warn' : ''}`; } };

  async function getSeries(symbol) {
    const hit = cs.data[symbol]; if (hit && Date.now() - hit.at < 10 * 60e3 && !hit.error) return hit;
    const a = app();
    const fromApp = a.current && a.current.symbol === symbol && !a.current.demo ? a.current : a.longBenchmarks?.[symbol] && !a.longBenchmarks[symbol].demo ? a.longBenchmarks[symbol] : null;
    let entry;
    try {
      if (fromApp) entry = { points: P.fromPayload(fromApp), meta: fromApp.meta || {} };
      else {
        const url = symbol === 'XAUUSD=X' ? '/api/gold?range=5y' : `/api/chart?symbol=${encodeURIComponent(symbol)}&range=5y`;
        const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 30000);
        const r = await fetch(url, { signal: ctl.signal }).finally(() => clearTimeout(timer)); const j = await r.json();
        if (!r.ok || j.error) throw new Error(j.detail || j.error || `HTTP ${r.status}`);
        entry = { points: P.fromChart(j), meta: j.chart.result[0].meta || {} };
      }
      if (entry.points.length < 2) throw new Error('行情不足');
    } catch (e) { entry = { error: e.name === 'AbortError' ? '请求超时' : String(e.message || e), points: [] }; }
    entry.at = Date.now(); cs.data[symbol] = entry; return entry;
  }

  async function refresh() {
    if (!$('#comparePanel')) return;
    const req = ++cs.req; renderChips();
    if (cs.symbols.length < 2) { cs.result = null; setStatus('至少两个标的', true); $('#compareBody').hidden = true; $('#compareEmpty').hidden = false; $('#compareEmpty').textContent = '至少加入两个标的才能比较。'; return; }
    setStatus('读取中');
    await Promise.all(cs.symbols.map(getSeries)); if (req !== cs.req) return;
    renderChips();
    const ok = cs.symbols.filter((s) => !cs.data[s].error);
    if (ok.length < 2) { cs.result = null; setStatus('数据不足', true); $('#compareBody').hidden = true; $('#compareEmpty').hidden = false; $('#compareEmpty').textContent = `可用行情不足两个：${cs.symbols.filter((s) => cs.data[s].error).map((s) => `${s}（${cs.data[s].error}）`).join('、')}`; return; }
    const series = ok.map((s) => ({ symbol: s, points: cs.data[s].points, currency: cs.data[s].meta?.currency }));
    const last = series.map((s) => s.points.at(-1).d).sort().at(-1);
    const first = series.map((s) => s.points[0].d).sort().at(-1);
    const w = compareWindow(cs.range, last, first);
    const rf = deps().rfFor ? Number(deps().rfFor(series[0].currency || 'USD')) || 0 : 0;
    cs.w = w; cs.result = { series, w, rf, res: compareAnalyze(series, w, { rf, bench: cs.bench }) };
    render();
  }

  function renderChips() {
    const box = $('#compareChips'); if (!box) return;
    box.innerHTML = cs.symbols.map((s) => { const e = cs.data[s]?.error; return `<span class="cmp-chip ${e ? 'is-error' : ''}" title="${esc(e ? `${s}：${e}` : nameOf(s))}"><i style="background:${colorOf(s)}"></i><button type="button" class="cmp-chip-main" data-cmp-bench="${esc(s)}" title="设为基准（计算 β / 相关 / 超额）">${esc(label(s))}${cs.bench === s ? ' <b>基准</b>' : ''}</button><button type="button" class="cmp-chip-x" data-cmp-remove="${esc(s)}" aria-label="移除 ${esc(s)}">×</button></span>`; }).join('');
    $('#compareAdd').disabled = cs.symbols.length >= MAX;
    document.querySelectorAll('#compareRange button').forEach((b) => b.classList.toggle('active', b.dataset.cmpRange === cs.range));
  }

  // ------------------------------------------------------------------ charts
  function niceTicks(lo, hi, n = 4) {
    const span = hi - lo || Math.abs(hi) || 1; const raw = span / n; const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((s) => span / s <= n) || 10 * mag;
    const out = []; for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(+v.toFixed(10)); return out;
  }
  function timeLabels(t0, t1, X, H) {
    const span = (t1 - t0) / DAY; const out = []; let last = -1e9;
    const d = new Date(t0); d.setUTCHours(0, 0, 0, 0);
    if (span > 1100) { d.setUTCMonth(0, 1); } else if (span > 75) { d.setUTCDate(1); }
    for (let guard = 0; guard < 400 && d.getTime() <= t1; guard += 1) {
      const t = d.getTime();
      if (t >= t0) { const x = X(t); if (x - last >= 56) { const y = d.getUTCFullYear(); const m = d.getUTCMonth() + 1; out.push(`<text x="${x.toFixed(1)}" y="${H - 4}" text-anchor="middle" class="fp-axis">${span > 1100 ? y : span > 75 ? (m === 1 ? y : `${m}月`) : `${m}/${d.getUTCDate()}`}</text>`); last = x; } }
      if (span > 1100) d.setUTCFullYear(d.getUTCFullYear() + 1); else if (span > 75) d.setUTCMonth(d.getUTCMonth() + 1); else d.setUTCDate(d.getUTCDate() + Math.max(1, Math.round(span / 8)));
    }
    return out.join('');
  }
  function lineChart(box) {
    const { res } = cs.result; const rows = res.okIdx.map((i) => res.rows[i]);
    const W = Math.max(320, box.clientWidth); const H = W < 560 ? 240 : 300; const pad = { l: 46, r: 74, t: 14, b: 22 };
    const t0 = Math.min(...rows.map((r) => r.index[0].t)); const t1 = Math.max(...rows.map((r) => r.index.at(-1).t));
    const all = rows.flatMap((r) => r.index.map((p) => p.v)); let lo = Math.min(...all, 100); let hi = Math.max(...all, 100); const pv = (hi - lo) * 0.08 || 1; lo -= pv; hi += pv;
    const X = (t) => pad.l + ((t - t0) / ((t1 - t0) || 1)) * (W - pad.l - pad.r); const Y = (v) => pad.t + (1 - (v - lo) / (hi - lo)) * (H - pad.t - pad.b);
    const ticks = niceTicks(lo, hi, 4); const dg = ticks.length > 1 && ticks[1] - ticks[0] < 1 ? 1 : 0;
    const grid = ticks.map((v) => `<line x1="${pad.l}" x2="${W - pad.r}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" class="${Math.abs(v - 100) < 1e-9 ? 'pd-base' : 'fp-grid'}"/><text x="${pad.l - 6}" y="${(Y(v) + 3).toFixed(1)}" text-anchor="end" class="fp-axis">${v.toFixed(dg)}</text>`).join('');
    const lines = rows.map((r) => `<polyline points="${r.index.map((p) => `${X(p.t).toFixed(1)},${Y(p.v).toFixed(1)}`).join(' ')}" fill="none" stroke="${colorOf(r.symbol)}" stroke-width="2" stroke-linejoin="round"/>`).join('');
    // direct labels at the line ends, nudged apart so they never overlap (legend above carries identity too)
    const ends = rows.map((r) => ({ r, y: Y(r.index.at(-1).v) })).sort((a, b) => a.y - b.y);
    for (let i = 1; i < ends.length; i += 1) if (ends[i].y - ends[i - 1].y < 12) ends[i].y = ends[i - 1].y + 12;
    const labels = ends.map(({ r, y }) => `<circle cx="${X(r.index.at(-1).t).toFixed(1)}" cy="${Y(r.index.at(-1).v).toFixed(1)}" r="3" fill="${colorOf(r.symbol)}" stroke="var(--panel-strong)" stroke-width="1.5"/><text x="${(W - pad.r + 6).toFixed(1)}" y="${(y + 3).toFixed(1)}" class="cmp-end">${esc(label(r.symbol))} ${fmt(r.index.at(-1).v, 1)}</text>`).join('');
    const times = [...new Set(rows.flatMap((r) => r.index.map((p) => p.t)))].sort((a, b) => a - b);
    box.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" class="fp-svg" role="img" aria-label="多标的走势（起点 = 100）">${grid}${lines}${labels}${timeLabels(t0, t1, X, H)}
      <line class="fp-cross" x1="0" x2="0" y1="${pad.t}" y2="${H - pad.b}" visibility="hidden"/><rect x="${pad.l}" y="0" width="${W - pad.l - pad.r}" height="${H}" fill="transparent" class="fp-hit"/></svg><div class="fp-tip" hidden></div>`;
    const svg = box.querySelector('svg'); const hit = svg.querySelector('.fp-hit'); const cross = svg.querySelector('.fp-cross'); const tip = box.querySelector('.fp-tip');
    const at = (r, t) => { let lo2 = 0; let hi2 = r.index.length - 1; if (r.index[0].t > t) return null; while (lo2 < hi2) { const mid = (lo2 + hi2 + 1) >> 1; if (r.index[mid].t <= t) lo2 = mid; else hi2 = mid - 1; } return r.index[lo2]; };
    const move = (ev) => {
      const rect = svg.getBoundingClientRect(); const mx = (ev.touches ? ev.touches[0].clientX : ev.clientX) - rect.left;
      const tq = t0 + ((mx - pad.l) / (W - pad.l - pad.r)) * (t1 - t0); let best = times[0]; times.forEach((t) => { if (Math.abs(t - tq) < Math.abs(best - tq)) best = t; });
      const x = X(best); cross.setAttribute('x1', x); cross.setAttribute('x2', x); cross.setAttribute('visibility', 'visible');
      const vals = rows.map((r) => ({ r, p: at(r, best) })).filter((o) => o.p).sort((a, b) => b.p.v - a.p.v);
      tip.innerHTML = `<b>${esc(new Date(best).toISOString().slice(0, 10))}</b>${vals.map((o) => `<span><i class="cmp-dot" style="background:${colorOf(o.r.symbol)}"></i>${esc(label(o.r.symbol))} <strong>${fmt(o.p.v, 1)}</strong> <em class="${cls(o.p.v - 100)}">${pc(o.p.v / 100 - 1)}</em></span>`).join('')}`;
      tip.hidden = false; tip.style.left = `${Math.max(0, x + 12 + tip.offsetWidth > rect.width ? x - tip.offsetWidth - 12 : x + 12)}px`;
    };
    const leave = () => { cross.setAttribute('visibility', 'hidden'); tip.hidden = true; };
    hit.addEventListener('mousemove', move); hit.addEventListener('touchmove', move, { passive: true }); hit.addEventListener('mouseleave', leave); hit.addEventListener('touchend', leave);
  }

  function scatterChart(box) {
    const { res } = cs.result; const port = res.port; const rows = res.okIdx.map((i) => res.rows[i]);
    const pts = rows.filter((r) => isNum(r.m.vol) && isNum(r.m.annRet ?? r.m.ret)).map((r) => ({ key: r.symbol, x: r.m.vol, y: isNum(r.m.annRet) ? r.m.annRet : null, color: colorOf(r.symbol), text: label(r.symbol) }));
    // for windows < 60 days annualised return is not shown elsewhere; here use the common-date mean (same basis as the portfolios)
    if (port) rows.forEach((r, k) => { const p = pts.find((q) => q.key === r.symbol); if (p) { p.y = port.mu[k]; p.x = Math.sqrt(port.cov[k][k]); } });
    if (!port || pts.length < 2) { box.innerHTML = '<div class="mini-empty">共同交易日少于 20 天，不计算组合与风险—收益图。</div>'; return; }
    const ports = port.portfolios.map((p) => ({ key: p.key, x: p.vol, y: p.ret, text: p.label }));
    const W = Math.max(320, box.clientWidth); const H = W < 560 ? 230 : 260; const pad = { l: 50, r: 58, t: 18, b: 30 };
    const xs = [...pts, ...ports, ...port.frontier.map((f) => ({ x: f.vol }))].map((p) => p.x); const ys = [...pts, ...ports, ...port.frontier.map((f) => ({ y: f.ret }))].map((p) => p.y);
    let x0 = Math.min(0, ...xs); let x1 = Math.max(...xs) * 1.12; let y0 = Math.min(0, ...ys); let y1 = Math.max(0, ...ys); const py = (y1 - y0) * 0.1 || 0.05; y0 -= py; y1 += py; x1 = x1 || 0.1;
    const X = (v) => pad.l + ((v - x0) / (x1 - x0)) * (W - pad.l - pad.r); const Y = (v) => pad.t + (1 - (v - y0) / (y1 - y0)) * (H - pad.t - pad.b);
    const yt = niceTicks(y0, y1, 4); const xt = niceTicks(x0, x1, 5);
    const axes = yt.map((v) => `<line x1="${pad.l}" x2="${W - pad.r}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" class="${Math.abs(v) < 1e-12 ? 'fp-zero' : 'fp-grid'}"/><text x="${pad.l - 6}" y="${(Y(v) + 3).toFixed(1)}" text-anchor="end" class="fp-axis">${(v * 100).toFixed(0)}%</text>`).join('')
      + xt.map((v) => `<text x="${X(v).toFixed(1)}" y="${H - 14}" text-anchor="middle" class="fp-axis">${(v * 100).toFixed(0)}%</text>`).join('')
      + `<text x="${W - pad.r}" y="${H - 2}" text-anchor="end" class="fp-axis">年化波动 →</text><text x="${pad.l}" y="${pad.t - 3}" class="fp-axis">↑ 年化收益</text>`;
    const front = port.frontier.length > 1 ? `<polyline points="${port.frontier.map((f) => `${X(f.vol).toFixed(1)},${Y(f.ret).toFixed(1)}`).join(' ')}" fill="none" stroke="rgba(239,244,251,.35)" stroke-width="1.5" stroke-dasharray="4 3"/>` : '';
    const dots = ports.map((p) => `<rect x="${(X(p.x) - 5.5).toFixed(1)}" y="${(Y(p.y) - 5.5).toFixed(1)}" width="11" height="11" transform="rotate(45 ${X(p.x).toFixed(1)} ${Y(p.y).toFixed(1)})" fill="#eef4fb" stroke="var(--panel-strong)" stroke-width="1.5"/><text x="${(X(p.x) - 10).toFixed(1)}" y="${(Y(p.y) - 7).toFixed(1)}" text-anchor="end" class="cmp-port">${esc(p.text)}</text>`).join('')
      + pts.map((p) => `<circle cx="${X(p.x).toFixed(1)}" cy="${Y(p.y).toFixed(1)}" r="4.5" fill="${p.color}" stroke="var(--panel-strong)" stroke-width="1.5"/><text x="${(X(p.x) + 9).toFixed(1)}" y="${(Y(p.y) + 3).toFixed(1)}" class="cmp-end">${esc(p.text)}</text>`).join('');
    box.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" class="fp-svg" role="img" aria-label="风险—收益（年化，基于共同交易日）">${axes}${front}${dots}
      ${[...pts, ...ports].map((p, i) => `<circle cx="${X(p.x).toFixed(1)}" cy="${Y(p.y).toFixed(1)}" r="12" fill="transparent" data-i="${i}" class="cmp-hit"/>`).join('')}</svg><div class="fp-tip" hidden></div>`;
    const tip = box.querySelector('.fp-tip'); const items = [...pts, ...ports];
    box.querySelectorAll('.cmp-hit').forEach((c) => {
      c.addEventListener('mouseenter', () => { const p = items[Number(c.dataset.i)]; tip.innerHTML = `<b>${esc(p.text)}</b><span>年化收益 <strong class="${cls(p.y)}">${pc(p.y)}</strong></span><span>年化波动 <strong>${pcu(p.x)}</strong></span><span>收益 / 波动 <strong>${fmt(p.x ? (p.y - cs.result.rf) / p.x : null, 2)}</strong></span>`; tip.hidden = false; const x = X(p.x); tip.style.left = `${Math.max(0, x + 14 + tip.offsetWidth > W ? x - tip.offsetWidth - 14 : x + 14)}px`; });
      c.addEventListener('mouseleave', () => { tip.hidden = true; });
    });
  }

  function corrTable() {
    const { res } = cs.result; const syms = res.okIdx.map((i) => res.rows[i].symbol);
    const cell = (c, i, j) => {
      if (i === j) return '<td class="cmp-diag">1.00</td>';
      if (!isNum(c)) return '<td>--</td>';
      // diverging: rose for negative, blue for positive, neutral gray at 0; the number is always printed
      const a = Math.min(1, Math.abs(c)); const bg = c >= 0 ? `rgba(51,140,237,${(0.08 + a * 0.55).toFixed(2)})` : `rgba(226,77,139,${(0.08 + a * 0.55).toFixed(2)})`;
      return `<td style="background:${bg}" title="${esc(label(syms[i]))} × ${esc(label(syms[j]))}：${fmt(c, 2)}">${fmt(c, 2)}</td>`;
    };
    return `<table class="data-table cmp-corr"><thead><tr><th></th>${syms.map((s) => `<th><i class="cmp-dot" style="background:${colorOf(s)}"></i>${esc(label(s))}</th>`).join('')}</tr></thead><tbody>${res.corr.map((row, i) => `<tr><th><i class="cmp-dot" style="background:${colorOf(syms[i])}"></i>${esc(label(syms[i]))}</th>${row.map((c, j) => cell(c, i, j)).join('')}</tr>`).join('')}</tbody></table>`;
  }

  function metricsTable() {
    const { res } = cs.result; const bench = cs.bench && res.rows.some((r) => r.symbol === cs.bench && !r.error) ? cs.bench : null;
    const head = `<tr><th>标的</th><th class="num">区间涨跌</th><th class="num">年化收益</th><th class="num">年化波动</th><th class="num">最大回撤</th><th class="num">夏普</th><th class="num">${bench ? `β（${esc(label(bench))}）` : 'β'}</th><th class="num">相关</th><th class="num">超额</th></tr>`;
    const body = res.rows.map((r) => {
      if (r.error) return `<tr class="na"><td><i class="cmp-dot" style="background:${colorOf(r.symbol)}"></i>${esc(label(r.symbol))}</td><td colspan="8">${esc(r.error)}</td></tr>`;
      const isB = r.symbol === bench; const m = r.m;
      return `<tr><td><i class="cmp-dot" style="background:${colorOf(r.symbol)}"></i><strong>${esc(label(r.symbol))}</strong><small>${esc(nameOf(r.symbol))}${r.baseMissing ? ' · 数据起点晚于区间起点' : ''}</small></td>
        <td class="num ${cls(m.ret)}">${pc(m.ret)}</td><td class="num ${cls(m.annRet)}">${m.annRet != null ? pc(m.annRet) : '—'}</td><td class="num">${pcu(m.vol)}</td><td class="num ${cls(m.maxDD.value)}">${pc(m.maxDD.value)}</td>
        <td class="num">${m.sharpe != null ? fmt(m.sharpe, 2) : '—'}</td><td class="num">${isB ? '基准' : r.beta != null ? fmt(r.beta, 2) : '--'}</td><td class="num">${isB ? '—' : r.corr != null ? fmt(r.corr, 2) : '--'}</td><td class="num ${cls(r.excess)}">${isB ? '—' : r.excess != null ? pc(r.excess) : '--'}</td></tr>`;
    }).join('');
    return `<table class="data-table cmp-table"><thead>${head}</thead><tbody>${body}</tbody></table>`;
  }

  function portfolioTable() {
    const { res, rf } = cs.result; const port = res.port; if (!port) return '';
    const syms = res.okIdx.map((i) => res.rows[i].symbol);
    return `<table class="data-table cmp-table"><thead><tr><th>组合</th>${syms.map((s) => `<th class="num"><i class="cmp-dot" style="background:${colorOf(s)}"></i>${esc(label(s))}</th>`).join('')}<th class="num">年化收益</th><th class="num">年化波动</th><th class="num">夏普</th><th class="num">区间收益</th><th class="num">最大回撤</th></tr></thead><tbody>${port.portfolios.map((p) => `<tr><td><strong>${esc(p.label)}</strong></td>${p.w.map((wt) => `<td class="num">${wt ? `${Math.round(wt * 100)}%` : '·'}</td>`).join('')}<td class="num ${cls(p.ret)}">${pc(p.ret)}</td><td class="num">${pcu(p.vol)}</td><td class="num">${fmt(p.sharpe, 2)}</td><td class="num ${cls(p.total)}">${pc(p.total)}</td><td class="num negative">${pc(p.maxDD)}</td></tr>`).join('')}</tbody></table>
      <p class="unit-note">基于 ${port.n} 个共同交易日的日收益（每日再平衡、只做多、权重步长 5%），无风险利率 ${pcu(rf, 2)}。组合与风险—收益图的年化收益 = 日均收益 × 252（算术），上表的年化收益是区间复合收益的年化（几何），短区间里两者可能差很多。这是对所选区间的事后描述，均值估计误差很大，最大夏普组合尤其不稳定，不能当作配置建议。</p>`;
  }

  function render() {
    const { res, w, series } = cs.result;
    $('#compareEmpty').hidden = true; $('#compareBody').hidden = false;
    const ccys = [...new Set(series.map((s) => s.currency).filter(Boolean))];
    setStatus(`${w.to} · ${res.okIdx.length} 个标的`, res.rows.some((r) => r.error));
    $('#compareSummary').innerHTML = `<span>${RANGES.find(([k]) => k === cs.range)?.[1] || ''} · ${esc(P.addDays(w.from, 1))} → ${esc(w.to)} · 起点 = 100（复权）</span><span>相关性与组合基于 ${res.common.n} 个共同交易日</span>`;
    $('#compareLegend').innerHTML = res.okIdx.map((i) => res.rows[i].symbol).map((s) => `<span><i style="background:${colorOf(s)}"></i>${esc(label(s))} <small>${esc(nameOf(s))}</small></span>`).join('');
    lineChart($('#compareChart'));
    $('#compareTable').innerHTML = metricsTable();
    $('#compareCorr').innerHTML = res.corr.length ? corrTable() : '';
    scatterChart($('#compareScatter'));
    $('#comparePortfolio').innerHTML = portfolioTable();
    const notes = ['区间涨跌、回撤、年化波动用各自的交易日计算（与区间分析一致）；相关系数、β 只用所有标的都开市的日子。',
      ...(ccys.length > 1 ? [`各标的按自身币种（${ccys.join(' / ')}）计算收益，没有换算汇率；跨市场的同日相关会因交易时段不同而偏低。`] : []),
      ...res.rows.filter((r) => r.error).map((r) => `⚠ ${r.symbol}：${r.error}`)];
    $('#compareNote').innerHTML = notes.map((n) => `<span>${esc(n)}</span>`).join('');
  }

  function exportCsv() {
    if (!cs.result) return;
    const { res, w } = cs.result; const rows = res.okIdx.map((i) => res.rows[i]);
    const dates = [...new Set(rows.flatMap((r) => r.index.map((p) => p.d)))].sort();
    const maps = rows.map((r) => new Map(r.index.map((p) => [p.d, p.v])));
    const lines = [['日期', ...rows.map((r) => `${r.symbol}(起点=100)`)], ...dates.map((d) => [d, ...maps.map((m) => (m.has(d) ? +m.get(d).toFixed(4) : ''))])];
    const csv = lines.map((l) => l.join(',')).join('\n');
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8' }));
    a.download = `QuantScope_多标的对比_${P.addDays(w.from, 1)}_${w.to}.csv`; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }

  function addSymbol(raw) {
    const s = deps().normalizeSymbol ? deps().normalizeSymbol(raw) : String(raw || '').trim().toUpperCase();
    if (!s || !/^[A-Z0-9.^=_:-]{1,20}$/.test(s)) { deps().showToast?.('请输入合法代码，例如 AAPL、600519、0700.HK、BTC-USD'); return false; }
    if (cs.symbols.includes(s)) { deps().showToast?.(`${s} 已在对比列表里`); return false; }
    if (cs.symbols.length >= MAX) { deps().showToast?.(`最多比较 ${MAX} 个标的`); return false; }
    cs.symbols.push(s); save(); refresh(); return true;
  }

  function init(options = {}) {
    cs.deps = options;
    if (!$('#comparePanel')) return;
    if (!restore()) defaults();
    $('#compareRange').innerHTML = RANGES.map(([k, t]) => `<button type="button" data-cmp-range="${k}">${t}</button>`).join('');
    $('#compareRange').addEventListener('click', (e) => { const b = e.target.closest('button[data-cmp-range]'); if (!b) return; cs.range = b.dataset.cmpRange; save(); refresh(); });
    $('#compareChips').addEventListener('click', (e) => {
      const rm = e.target.closest('[data-cmp-remove]'); const bb = e.target.closest('[data-cmp-bench]');
      if (rm) { const s = rm.dataset.cmpRemove; cs.symbols = cs.symbols.filter((x) => x !== s); if (cs.bench === s) cs.bench = null; save(); refresh(); }
      else if (bb) { const s = bb.dataset.cmpBench; cs.bench = cs.bench === s ? null : s; save(); if (cs.result) { cs.result.res = compareAnalyze(cs.result.series, cs.result.w, { rf: cs.result.rf, bench: cs.bench }); renderChips(); render(); } }
    });
    const input = $('#compareInput');
    $('#compareAdd').addEventListener('click', () => { if (addSymbol(input.value)) input.value = ''; });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && addSymbol(input.value)) input.value = ''; });
    $('#compareCurrent').addEventListener('click', () => { const s = app().symbol; if (s) addSymbol(s); });
    $('#compareWatch').addEventListener('click', () => { const wl = (app().watchlist || []).slice(0, MAX); if (wl.length < 2) { deps().showToast?.('自选列表少于两个标的'); return; } cs.symbols = wl; if (!cs.symbols.includes(cs.bench)) cs.bench = null; save(); refresh(); });
    $('#compareExport').addEventListener('click', exportCsv);
    let t = null; root.addEventListener('resize', () => { clearTimeout(t); t = setTimeout(() => { if (cs.result) { lineChart($('#compareChart')); scatterChart($('#compareScatter')); } }, 150); });
    renderChips();
  }
  /** Called by app.js once the analysed symbol's data is in (the first compare run reuses that payload). */
  function onCurrent() { if (!cs.result && cs.req === 0) refresh(); }

  root.QSCompare = { ...api, init, refresh, onCurrent, _state: cs };
}(typeof window !== 'undefined' ? window : globalThis));
