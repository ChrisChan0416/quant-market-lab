/*
 * QuantScope v2.6 — "national team" footprint: head CSI 300 ETFs as a share of the CSI 300 tradable market cap
 * (data from /api/etf-footprint, see etf_footprint.py). Two charts on one time axis (ratio, weekly net creation),
 * never a dual axis; both have a crosshair / hover tooltip.
 */
(function (root) {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const isNum = (v) => v !== null && v !== undefined && Number.isFinite(Number(v));
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (x, d = 0) => (isNum(x) ? Number(x).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : '--');
  const signed = (x, d = 0, unit = '') => (isNum(x) ? `${x > 0 ? '+' : x < 0 ? '−' : ''}${fmt(Math.abs(x), d)}${unit}` : '--');
  const cls = (x) => (!isNum(x) || x === 0 ? '' : x > 0 ? 'positive' : 'negative');
  const RANGES = { '6m': 183, '1y': 366, all: null };
  const CIRCLED = ['①', '②', '③', '④', '⑤', '⑥'];
  const state = { data: null, range: 'all', loading: false };

  const ms = (d) => Date.parse(`${d}T00:00:00Z`);

  function niceTicks(lo, hi, n = 4) {
    const span = hi - lo || Math.abs(hi) || 1; const raw = span / n; const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((s) => span / s <= n) || 10 * mag;
    const out = []; for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(+v.toFixed(10));
    return out;
  }

  function visible() {
    const d = state.data; if (!d) return { series: [], weekly: [] };
    const days = RANGES[state.range]; if (!days) return { series: d.series, weekly: d.weekly };
    const from = new Date(ms(d.latestDate) - days * 864e5).toISOString().slice(0, 10);
    return { series: d.series.filter((p) => p.d >= from), weekly: d.weekly.filter((w) => w.d >= from), from };
  }

  function xAxis(x0, x1, W, H, pad) {
    const span = x1 - x0 || 1; const months = span / (30.44 * 864e5); const px = W - pad.l - pad.r;
    const step = [1, 2, 3, 6, 12, 24].find((m) => (px / months) * m >= 58) || 24;   // keep labels >= 58px apart
    const ticks = []; const t = new Date(x0); t.setUTCDate(1); t.setUTCMonth(Math.ceil(t.getUTCMonth() / step) * step);
    for (; t.getTime() <= x1; t.setUTCMonth(t.getUTCMonth() + step)) if (t.getTime() >= x0) ticks.push(new Date(t));
    return ticks.map((d) => {
      const x = pad.l + ((d.getTime() - x0) / span) * px;
      const label = step >= 12 ? `${d.getUTCFullYear()}` : d.getUTCMonth() === 0 || step >= 6 ? `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}` : `${d.getUTCMonth() + 1}月`;
      return `<text x="${x.toFixed(1)}" y="${H - 4}" text-anchor="middle" class="fp-axis">${label}</text>`;
    }).join('');
  }

  // ---------------------------------------------------------------- ratio chart
  function ratioChart(box, series, events) {
    const W = Math.max(320, box.clientWidth); const H = W < 560 ? 210 : 260; const pad = { l: 44, r: 58, t: 22, b: 22 };
    if (series.length < 2) { box.innerHTML = '<div class="mini-empty">数据不足</div>'; return; }
    const x0 = ms(series[0].d); const x1 = ms(series.at(-1).d);
    const vals = series.map((p) => p.r); let lo = Math.min(...vals); let hi = Math.max(...vals); const padv = (hi - lo) * 0.12 || 0.1; lo = Math.max(0, lo - padv); hi += padv;
    const X = (d) => pad.l + ((ms(d) - x0) / (x1 - x0 || 1)) * (W - pad.l - pad.r);
    const Y = (v) => pad.t + (1 - (v - lo) / (hi - lo)) * (H - pad.t - pad.b);
    const ticks = niceTicks(lo, hi);
    const grid = ticks.map((v) => `<line x1="${pad.l}" x2="${W - pad.r}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" class="fp-grid"/><text x="${pad.l - 6}" y="${(Y(v) + 3).toFixed(1)}" text-anchor="end" class="fp-axis">${v.toFixed(ticks.length > 1 && ticks[1] - ticks[0] < 0.1 ? 2 : 1)}%</text>`).join('');
    const pts = series.map((p) => `${X(p.d).toFixed(1)},${Y(p.r).toFixed(1)}`);
    const area = `M${pad.l},${Y(lo)} L${pts.join(' L')} L${X(series.at(-1).d).toFixed(1)},${Y(lo)} Z`;
    let prevX = -99; let row = 0;
    const ev = (events || []).map((e, i) => ({ ...e, i })).filter((e) => ms(e.date) >= x0 && ms(e.date) <= x1).map((e) => {
      const xv = X(e.date); row = xv - prevX < 16 ? row + 1 : 0; prevX = xv;   // stagger labels that would touch
      const x = xv.toFixed(1);
      return `<line x1="${x}" x2="${x}" y1="${pad.t - 4 + row * 13}" y2="${H - pad.b}" class="fp-event"/><text x="${x}" y="${pad.t - 8 + row * 13}" text-anchor="middle" class="fp-event-label">${CIRCLED[e.i]}</text>`;
    }).join('');
    const last = series.at(-1);
    box.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" class="fp-svg" role="img" aria-label="头部沪深300ETF占沪深300流通市值比例">
      <defs><linearGradient id="fpFill" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#50e3c2" stop-opacity=".22"/><stop offset="1" stop-color="#50e3c2" stop-opacity="0"/></linearGradient></defs>
      ${grid}${ev}<path d="${area}" fill="url(#fpFill)"/><polyline points="${pts.join(' ')}" fill="none" stroke="#50e3c2" stroke-width="2" stroke-linejoin="round"/>
      <circle cx="${X(last.d).toFixed(1)}" cy="${Y(last.r).toFixed(1)}" r="4" fill="#50e3c2" stroke="var(--panel-strong)" stroke-width="2"/>
      <text x="${(X(last.d) + 8).toFixed(1)}" y="${(Y(last.r) + 4).toFixed(1)}" class="fp-direct">${last.r.toFixed(2)}%</text>
      ${xAxis(x0, x1, W, H, pad)}
      <line class="fp-cross" x1="0" x2="0" y1="${pad.t}" y2="${H - pad.b}" visibility="hidden"/><circle class="fp-cross-dot" r="4" visibility="hidden" fill="#50e3c2" stroke="var(--panel-strong)" stroke-width="2"/>
      <rect x="${pad.l}" y="0" width="${W - pad.l - pad.r}" height="${H}" fill="transparent" class="fp-hit"/></svg><div class="fp-tip" hidden></div>`;
    hover(box, series, X, (p) => Y(p.r), (p) => `<b>${esc(p.d)}</b><span>占流通市值 <strong>${p.r.toFixed(3)}%</strong></span><span>四只 ETF 规模 ${fmt(p.aum)} 亿元</span><span>沪深300 流通市值 ${fmt(p.fm / 1e4, 1)} 万亿元</span>${eventsOn(p.d)}`);
  }

  function eventsOn(d) {
    const e = (state.data?.events || []).map((x, i) => ({ ...x, i })).find((x) => Math.abs(ms(x.date) - ms(d)) <= 4 * 864e5);
    return e ? `<em>${CIRCLED[e.i]} ${esc(e.date)} ${esc(e.label)}</em>` : '';
  }

  // ---------------------------------------------------------------- weekly net-creation bars
  function flowChart(box, weekly, x0, x1) {
    const W = Math.max(320, box.clientWidth); const H = W < 560 ? 130 : 150; const pad = { l: 44, r: 58, t: 10, b: 22 };
    if (!weekly.length) { box.innerHTML = '<div class="mini-empty">数据不足</div>'; return; }
    const vals = weekly.map((w) => w.flow); const hi = Math.max(0, ...vals); const lo = Math.min(0, ...vals);
    const X = (d) => pad.l + ((ms(d) - x0) / (x1 - x0 || 1)) * (W - pad.l - pad.r);
    const Y = (v) => pad.t + (1 - (v - lo) / (hi - lo || 1)) * (H - pad.t - pad.b);
    const bw = Math.max(1.5, Math.min(10, ((W - pad.l - pad.r) / Math.max(1, (x1 - x0) / (7 * 864e5))) - 2));
    const ticks = niceTicks(lo, hi, 3);
    const grid = ticks.map((v) => `<line x1="${pad.l}" x2="${W - pad.r}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" class="${v === 0 ? 'fp-zero' : 'fp-grid'}"/><text x="${pad.l - 6}" y="${(Y(v) + 3).toFixed(1)}" text-anchor="end" class="fp-axis">${fmt(v)}</text>`).join('');
    const bars = weekly.map((w) => {
      const x = X(w.d) - bw / 2; const y = Math.min(Y(0), Y(w.flow)); const h = Math.max(1, Math.abs(Y(w.flow) - Y(0)));
      return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="${Math.min(2, bw / 2)}" fill="${w.flow >= 0 ? '#50e3c2' : '#ff6e77'}" opacity=".85"/>`;
    }).join('');
    box.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" class="fp-svg" role="img" aria-label="每周净申购">${grid}${bars}${xAxis(x0, x1, W, H, pad)}
      <line class="fp-cross" x1="0" x2="0" y1="${pad.t}" y2="${H - pad.b}" visibility="hidden"/><circle class="fp-cross-dot" r="0" visibility="hidden"/>
      <rect x="${pad.l}" y="0" width="${W - pad.l - pad.r}" height="${H}" fill="transparent" class="fp-hit"/></svg><div class="fp-tip" hidden></div>`;
    hover(box, weekly, X, null, (w) => `<b>截至 ${esc(w.d)} 的${w.days > 10 ? ` ${Math.round(w.days / 7)} 周（中间缺数据）` : '一周'}</b><span>净申购 <strong class="${cls(w.flow)}">${signed(w.flow, 1)} 亿元</strong></span>${eventsOn(w.d)}`);
  }

  function hover(box, pts, X, Yfn, html) {
    const svg = box.querySelector('svg'); const hit = svg.querySelector('.fp-hit'); const cross = svg.querySelector('.fp-cross');
    const dot = svg.querySelector('.fp-cross-dot'); const tip = box.querySelector('.fp-tip');
    const xs = pts.map((p) => X(p.d));
    const move = (ev) => {
      const r = svg.getBoundingClientRect(); const mx = (ev.touches ? ev.touches[0].clientX : ev.clientX) - r.left;
      let i = 0; let best = Infinity; xs.forEach((x, j) => { const dd = Math.abs(x - mx); if (dd < best) { best = dd; i = j; } });
      const p = pts[i]; cross.setAttribute('x1', xs[i]); cross.setAttribute('x2', xs[i]); cross.setAttribute('visibility', 'visible');
      if (Yfn) { dot.setAttribute('cx', xs[i]); dot.setAttribute('cy', Yfn(p)); dot.setAttribute('visibility', 'visible'); }
      tip.innerHTML = html(p); tip.hidden = false;
      const left = xs[i] + 12 + tip.offsetWidth > r.width ? xs[i] - tip.offsetWidth - 12 : xs[i] + 12;
      tip.style.left = `${Math.max(0, left)}px`;
    };
    const leave = () => { cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); tip.hidden = true; };
    hit.addEventListener('mousemove', move); hit.addEventListener('touchmove', move, { passive: true }); hit.addEventListener('mouseleave', leave); hit.addEventListener('touchend', leave);
  }

  // ---------------------------------------------------------------- tiles, table, notes
  function kpis(d) {
    const ch = d.change || {};
    const tile = (label, value, sub, klass = '') => `<div class="fp-kpi"><span>${label}</span><strong class="${klass}">${value}</strong><small>${sub}</small></div>`;
    return [
      tile('占沪深300 流通市值', `${d.ratio.toFixed(2)}%`, `2023 年以来分位 ${isNum(d.percentile) ? `${Math.round(d.percentile)}%` : '--'} · 区间 ${d.low.r.toFixed(2)}%–${d.high.r.toFixed(2)}%`),
      tile('比例变化（百分点）', `<b class="${cls(ch.m1)}">${signed(ch.m1, 2)}</b>`, `近 1 月 · 近 3 月 <b class="${cls(ch.m3)}">${signed(ch.m3, 2)}</b> · 近 1 年 <b class="${cls(ch.y1)}">${signed(ch.y1, 2)}</b>`),
      tile('四只 ETF 合计规模', `${fmt(d.totalAum)}<em>亿元</em>`, `沪深300 流通市值 ${fmt(d.floatMcap / 1e4, 1)} 万亿元`),
      tile('近 4 周净申购', `<b class="${cls(d.net?.w4)}">${signed(d.net?.w4)}</b><em>亿元</em>`, `近 13 周 <b class="${cls(d.net?.w13)}">${signed(d.net?.w13)}</b> · 近 1 年 <b class="${cls(d.net?.y1)}">${signed(d.net?.y1)}</b> 亿元`),
    ].join('');
  }

  function table(d) {
    const rows = d.etfs.map((e) => `<tr><td><b>${esc(e.code)}</b> ${esc(e.name)}</td><td>${fmt(e.shares, 2)}</td><td>${fmt(e.aum)}</td><td>${(e.weight * 100).toFixed(1)}%</td>
      <td class="${cls(e.flow4w)}">${signed(e.flow4w)}</td><td class="${cls(e.flow13w)}">${signed(e.flow13w)}</td><td class="fp-src">${esc(e.source)}</td></tr>`).join('');
    return `<table class="fp-tbl"><thead><tr><th>ETF</th><th>份额（亿份）</th><th>规模（亿元）</th><th>占四只合计</th><th>近 4 周净申购（亿元）</th><th>近 13 周</th><th>份额来源</th></tr></thead><tbody>${rows}</tbody></table>`;
  }

  function notes(d) {
    const list = [
      '比例 = 四只头部沪深300 ETF（华泰柏瑞 510300、易方达 510310、华夏 510330、嘉实 159919）的场内市值 ÷ 沪深300 成分股流通市值。中央汇金等“国家队”主要通过这几只 ETF 托底，所以它是国家队持仓的近似指标；但分子里也包含其他投资者的持有，不等于国家队的实际持仓（以基金半年报/年报披露的持有人为准）。',
      '份额：上交所三只为交易所每日公布的精确份额（T+1 日公布）；深交所 159919 只有最新规模，历史用基金季报份额，并按另外三只同期的申赎节奏插值。',
      `流通市值：东方财富沪深300 快照，每天记录一次；历史按指数点位从最近的快照回推，成分股调整和解禁会带来小幅误差，记录的快照越多越准（已记录 ${(d.anchors?.float || []).length} 天）。`,
      '净申购 = 本期规模 −（上期规模 × 沪深300 涨跌幅），不受 ETF 份额折算 / 合并影响（510310 曾在 2024 年 9 月合并份额）。',
      `事件：${(d.events || []).map((e, i) => `${CIRCLED[i]} ${e.date} ${e.label}`).join('；')}（公开公告日期）。`,
    ];
    (d.errors || []).forEach((e) => list.push(`⚠ ${e}`));
    return list.map((n) => `<span>${esc(n)}</span>`).join('');
  }

  function setStatus(text, warn = false) { const el = $('#fpStatus'); if (el) { el.textContent = text; el.className = `plan-tag ${warn ? 'warn' : ''}`; } }

  function render() {
    const d = state.data; if (!d || d.error) return;
    const v = visible();
    $('#fpKpis').innerHTML = kpis(d);
    const x0 = ms(v.series[0]?.d || d.latestDate); const x1 = ms(d.latestDate);
    ratioChart($('#fpRatioChart'), v.series, d.events);
    flowChart($('#fpFlowChart'), v.weekly.filter((w) => ms(w.d) >= x0), x0, x1);
    $('#fpTable').innerHTML = table(d);
    $('#fpNote').innerHTML = notes(d);
    setStatus(`份额截至 ${d.latestDate}${(d.errors || []).length ? ' · 部分数据缺失' : ''}`, Boolean((d.errors || []).length));
  }

  // v2.9: the server answers from a background job — 202 + pending while the first run goes, cache.refreshing while
  // an update runs behind the data shown; both are polled until the new result lands.
  let pollTimer = null; let polls = 0;
  function schedule(ms) { clearTimeout(pollTimer); if (polls >= 40) return; polls += 1; pollTimer = setTimeout(() => load(), ms); }
  async function load(refresh = false) {
    if (state.loading) return; state.loading = true;
    if (refresh) polls = 0;
    clearTimeout(pollTimer);
    setStatus(state.data ? '刷新中' : '读取中');
    if (!state.data) $('#fpKpis').innerHTML = '<div class="valuation-empty">正在读取上交所 / 深交所 ETF 份额与沪深300 流通市值…首次需要回补 2023 年以来的历史，约 30–60 秒；之后打开会先显示上次结果。</div>';
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 45000);
    try {
      const response = await fetch(`/api/etf-footprint${refresh ? '?refresh=1' : ''}`, { signal: ctl.signal });
      const json = await response.json();
      if (response.status === 202 && json.pending) {
        setStatus(`计算中${json.cache?.runningFor ? ` ${json.cache.runningFor} 秒` : ''}`); schedule(5000); return;
      }
      if (!response.ok || json.error) throw new Error(json.detail || json.error || `HTTP ${response.status}`);
      state.data = json; render();
      if (json.cache?.refreshing) { $('#fpStatus').textContent += ' · 更新中'; schedule(8000); } else polls = 0;
    } catch (error) {
      const msg = error.name === 'AbortError' ? '服务器 45 秒没有响应' : error.message;
      setStatus(state.data ? '刷新失败 · 显示上次结果' : '接口错误', true);
      if (!state.data) $('#fpKpis').innerHTML = `<div class="valuation-empty">国家队持仓代理暂不可用：${esc(msg)}。稍后会自动重试，也可以点“刷新”。</div>`;
      schedule(20000);
    } finally { clearTimeout(timer); state.loading = false; }
  }

  function init() {
    if (!$('#footprintPanel')) return;
    $('#fpRefresh')?.addEventListener('click', () => load(true));
    $('#fpRange')?.addEventListener('click', (ev) => {
      const b = ev.target.closest('button[data-range]'); if (!b) return;
      state.range = b.dataset.range; document.querySelectorAll('#fpRange button').forEach((x) => x.classList.toggle('active', x === b)); render();
    });
    let t = null; root.addEventListener('resize', () => { clearTimeout(t); t = setTimeout(render, 150); });
    load();
  }

  root.QSFootprint = { init, load, render, _state: state, niceTicks };
}(window));
