/*
 * QuantScope v2.9 — data-source status. The topbar pill shows one dot for the whole stack; clicking it lists every
 * upstream source (Yahoo, Tencent, Sina gold, fundamentals, news feeds, SoCLaaS) with its last success / failure and
 * the background jobs (market mood, top news, ETF footprint) with their age — so "something doesn't work" has a
 * visible cause instead of a silent fallback.
 */
(function (root) {
  'use strict';
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const st = { data: null, open: false, timer: null, error: null };

  function ago(sec) {
    if (sec === null || sec === undefined) return '';
    if (sec < 60) return `${Math.max(1, Math.round(sec))} 秒前`; if (sec < 3600) return `${Math.round(sec / 60)} 分钟前`;
    if (sec < 86400) return `${Math.round(sec / 3600)} 小时前`; return `${Math.round(sec / 86400)} 天前`;
  }
  const STATE = { ok: ['ok', '正常'], degraded: ['warn', '时好时坏'], down: ['bad', '失败'], idle: ['idle', '尚未调用'] };

  function overall(d) {
    if (!d) return ['idle', '检查中'];
    if (d.error) return ['bad', '服务器无响应'];
    const bad = (d.sources || []).filter((s) => s.state === 'down').length + (d.jobs || []).filter((j) => j.error && !j.hasValue).length;
    const warn = (d.sources || []).filter((s) => s.state === 'degraded').length + (d.jobs || []).filter((j) => j.error && j.hasValue).length;
    if (bad) return ['warn', `${bad} 个数据源失败`];
    if (warn) return ['warn', `${warn} 个数据源不稳定`];
    return ['ok', '数据源正常'];
  }

  function sourceRow(s) {
    const [k, text] = STATE[s.state] || STATE.idle;
    const when = s.state === 'ok' ? ago(s.lastOkAgo) : s.state === 'idle' ? '' : ago(s.lastFailAgo);
    const detail = s.state === 'ok' ? [s.note, s.ms ? `${s.ms} ms` : ''].filter(Boolean).join(' · ')
      : s.state === 'idle' ? '本次运行还没有用到' : `${s.error || ''}${s.lastOkAgo !== undefined ? `（上次成功 ${ago(s.lastOkAgo)}）` : ''}`;
    return `<li><i class="src-dot ${k}"></i><div><strong>${esc(s.label)}</strong><small>${esc(detail)}</small></div><span class="src-state ${k}">${text}${when ? `<em>${when}</em>` : ''}</span></li>`;
  }
  function jobRow(j) {
    let k = 'ok'; let text = '最新'; let detail = j.lastMs ? `上次计算用时 ${(j.lastMs / 1000).toFixed(1)} 秒` : '';
    if (j.refreshing) { k = 'warn'; text = j.hasValue ? '后台更新中' : '首次计算中'; }
    else if (j.error) { k = j.hasValue ? 'warn' : 'bad'; text = j.hasValue ? '更新失败' : '失败'; detail = `${j.error}${j.hasValue ? '（继续显示上次结果）' : ''}`; }
    else if (!j.hasValue) { k = 'idle'; text = '尚无结果'; }
    else if (!j.fresh) { k = 'warn'; text = '待更新'; }
    return `<li><i class="src-dot ${k}"></i><div><strong>${esc(j.label)}</strong><small>${esc(detail)}</small></div><span class="src-state ${k}">${text}${j.age !== null && j.age !== undefined ? `<em>${ago(j.age)}</em>` : ''}</span></li>`;
  }

  function paint() {
    const d = st.data; const [k, text] = overall(d);
    const dot = $('#sourceDot'); if (dot) dot.className = `source-dot ${k}`;
    const btn = $('#sourceButton'); if (btn) btn.title = `${text} · 点击查看详情`;
    const pop = $('#sourcePop'); if (!pop || !st.open) return;
    if (!d || d.error) { pop.innerHTML = `<div class="src-head"><strong>数据源状态</strong><button type="button" class="src-close" aria-label="关闭">×</button></div><p class="src-empty">${esc(d?.error || '读取中…')}</p>`; return; }
    const llm = d.llm || {};
    pop.innerHTML = `<div class="src-head"><strong>数据源状态</strong><span>QuantScope ${esc(d.version)} · 已运行 ${esc(ago(d.uptime).replace('前', ''))}</span><button type="button" class="src-close" aria-label="关闭">×</button></div>
      <div class="src-sub">行情与数据</div><ul class="src-list">${(d.sources || []).map(sourceRow).join('')}</ul>
      <div class="src-sub">后台任务（先显示上次结果，后台刷新）</div><ul class="src-list">${(d.jobs || []).map(jobRow).join('')}</ul>
      <p class="src-foot">LLM：${llm.configured ? `${esc(llm.model)} @ ${esc(llm.host)}` : '未配置（soclaas.env）'} · Yahoo 连接：${esc(d.backend)}${d.backend === 'curl_cffi' ? '' : '（pip3 install curl_cffi 可减少限流）'}</p>`;
  }

  async function load() {
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 8000);
    try { const r = await fetch('/api/status', { signal: ctl.signal }); if (!r.ok) throw new Error(`HTTP ${r.status}（请用新版 server.py 重启）`); st.data = await r.json(); }
    catch (e) { st.data = { error: e.name === 'AbortError' ? '服务器 8 秒没有响应' : `读取失败：${e.message}` }; }
    finally { clearTimeout(timer); }
    paint();
  }
  function toggle(open = !st.open) {
    st.open = open; const pop = $('#sourcePop'); const btn = $('#sourceButton'); if (!pop || !btn) return;
    pop.hidden = !open; btn.setAttribute('aria-expanded', String(open));
    clearInterval(st.timer);
    if (open) { paint(); load(); st.timer = setInterval(load, 15000); } else st.timer = setInterval(load, 120000);
  }
  function init() {
    const btn = $('#sourceButton'); const pop = $('#sourcePop'); if (!btn || !pop) return;
    btn.addEventListener('click', (e) => { e.stopPropagation(); toggle(); });
    pop.addEventListener('click', (e) => { if (e.target.closest('.src-close')) toggle(false); e.stopPropagation(); });
    document.addEventListener('click', () => { if (st.open) toggle(false); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && st.open) toggle(false); });
    setTimeout(load, 6000);                     // after the first data requests have had a chance to report
    st.timer = setInterval(load, 120000);
  }
  root.QSStatus = { init, load, _state: st };
}(window));
