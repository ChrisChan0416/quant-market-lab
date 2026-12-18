/*
 * QuantScope v2.5 — one-click long screenshot of the current symbol's daily quant analysis.
 * v2.8   — adds the period-analytics panel (whatever target / window is selected when the shot is taken).
 * v2.6.1 — now the whole dashboard's analysis: market pulse, market mood (all three regions), top-10 news,
 *          global assets, China indices, national-team footprint and the six-market board, then the symbol.
 *
 * No external library and no network: every analysis panel is cloned into an off-screen report
 * column (same width as the page, so the layout matches what you see), then each block is drawn
 * through an SVG <foreignObject> that carries the page's own stylesheet (media queries resolved
 * against the live window), stitched onto one canvas at 2x and saved as PNG.
 */
(function (root) {
  'use strict';

  const GAP = 14;                      // px between blocks in the long image
  const MAX_SIDE = 32000;              // per-image canvas limits (Chrome / Safari); longer reports are split
  const MAX_AREA = /iPad|iPhone|iPod/.test(navigator.userAgent) ? 16e6 : 1.2e8;
  const WAIT_MS = 60000;               // wait at most this long for data still loading (news + LLM can take ~60s)
  // every analysis panel on the page, in page order (tools with private or interactive content are left out:
  // watchlist & positions, options lab, trade-path checklist)
  const BLOCKS = [
    { sel: '.summary-grid', label: '模型结论与全球市场脉搏' },
    { sel: '#marketMoodPanel', label: '市场情绪温度计', mood: true },
    { sel: '#marketNewsPanel', label: '今日十大市场新闻' },
    { sel: '.global-assets-panel', label: '全球资产' },
    { sel: '.china-indices-panel', label: 'A 股指数' },
    { sel: '#footprintPanel', label: '国家队持仓代理' },
    { sel: '.market-board-panel', label: '六地市场热榜' },
    { sel: '#metricGrid', label: '核心指标' },
    { sel: '.content-grid', label: '价格结构与模型拆解' },
    { sel: '#periodPanel', label: '区间分析' },
    { sel: '#comparePanel', label: '多标的对比' },
    { sel: '#valuationPanel', label: '估值中心', equityOnly: true },
    { sel: '.analysis-grid', label: '基本面与财务质量', equityOnly: true },
    { sel: '#sentimentPanel', label: '新闻情绪' },
    { sel: '.quant-panel', label: '量化统计' },
    { sel: '.backtest-panel', label: '信号回测' },
    { sel: '.bottom-grid', label: '交易计划与风险' },
    { sel: '.daily-panel', label: '每日行动建议' },
  ];
  // interactive bits that make no sense in a picture
  const REMOVE = ['#sentimentRefresh', '#moodRefresh', '#newsRefresh', '#fpRefresh', '#periodExport', '#compareExport', '.cmp-add', '#compareCurrent', '#compareWatch', '.cmp-chip-x', '.fp-tip', '.assumption-actions', '#manualBox', '#snapshotButton'];
  // loading placeholders / status texts that mean a panel is not ready yet
  const PENDING = [
    ['全球市场脉搏', () => document.querySelector('#marketPulseList .skeleton-row')],
    ['全球资产', () => document.querySelector('.global-assets-panel .asset-skeleton')],
    ['A 股指数', () => document.querySelector('#chinaIndexGrid .asset-skeleton')],
    ['六地热榜', () => document.querySelector('#marketBoardGrid .board-loading')],
    ['市场情绪', () => /等待数据|计算中|读取中/.test(text('#moodStatus'))],
    ['十大新闻', () => /等待数据|读取中|抓取中/.test(text('#newsStatus'))],
    ['国家队持仓代理', () => /等待数据|读取中|刷新中|计算中/.test(text('#fpStatus'))],
    ['区间分析', () => /等待数据|读取中/.test(text('#periodStatus'))],
    ['多标的对比', () => /等待数据|读取中/.test(text('#compareStatus'))],
  ];

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const text = (sel) => (document.querySelector(sel)?.textContent || '').trim();
  let busy = false;

  // ----------------------------------------------------------------------------- styles
  /** The page's CSS, with @media / @supports blocks resolved against the live window
   *  (inside the SVG image the "viewport" would be the image itself), animations off. */
  function collectCss() {
    const out = [];
    const walk = (rules) => {
      for (const rule of rules) {
        if (rule instanceof CSSMediaRule) { if (matchMedia(rule.media.mediaText).matches) walk(rule.cssRules); }
        else if (root.CSSSupportsRule && rule instanceof CSSSupportsRule) { if (CSS.supports(rule.conditionText)) walk(rule.cssRules); }
        else if (rule instanceof CSSImportRule) { try { walk(rule.styleSheet.cssRules); } catch (e) { /* cross-origin */ } }
        else out.push(rule.cssText);
      }
    };
    for (const sheet of document.styleSheets) { try { walk(sheet.cssRules); } catch (e) { /* cross-origin sheet */ } }
    out.push('*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }');
    return out.join('\n').replace(/]]>/g, ']] >');
  }

  function baseStyle() {
    const cs = getComputedStyle(document.body);
    return ['font-size', 'line-height', 'letter-spacing', 'color', 'font-family', 'font-weight']
      .map((p) => `${p}:${cs.getPropertyValue(p)}`).join(';');
  }

  // ----------------------------------------------------------------------------- report column
  function copyFormState(src, dst) {
    const a = src.querySelectorAll('input, select, textarea'); const b = dst.querySelectorAll('input, select, textarea');
    a.forEach((el, i) => {
      const c = b[i]; if (!c) return;
      if (el.tagName === 'SELECT') [...c.options].forEach((o, j) => o.toggleAttribute('selected', j === el.selectedIndex));
      else if (el.tagName === 'TEXTAREA') c.textContent = el.value;
      else if (el.type === 'checkbox' || el.type === 'radio') c.toggleAttribute('checked', el.checked);
      else c.setAttribute('value', el.value);
    });
  }

  function sgtNow() {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Singapore', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
      .formatToParts(new Date()).map((p) => [p.type, p.value]));
    const hour = parts.hour === '24' ? '00' : parts.hour;
    return { label: `${parts.year}-${parts.month}-${parts.day} ${hour}:${parts.minute}`, file: `${parts.year}${parts.month}${parts.day}-${hour}${parts.minute}` };
  }

  function headerHtml(symbol, now, included) {
    const name = text('#instrumentName');
    return `<div class="qs-snap-head panel">
      <div class="qs-snap-brand"><b>QUANTSCOPE</b><span>当日量化分析报告 / DAILY QUANT REPORT</span><em>${esc(symbol)}${name && name !== symbol ? ` · ${esc(name)}` : ''}</em></div>
      <div class="qs-snap-meta"><span>生成时间 ${esc(now.label)}（新加坡时间）</span><span>${esc(text('#priceNote'))}</span><span>数据 ${esc(text('#dataMode') || '--')} · ${esc(text('#updatedAt'))}</span></div>
      <div class="qs-snap-toc">${included.map((label, i) => `<span>${String(i + 1).padStart(2, '0')} ${esc(label)}</span>`).join('')}</div>
    </div>`;
  }

  /** "截全": anything that scrolls inside a panel is shown in full — vertical scrollers grow,
   *  horizontal ones (wide tables) are zoomed down to fit the column instead of being cut off. */
  function unclip(report) {
    report.querySelectorAll('*').forEach((el) => {
      const cs = getComputedStyle(el);
      if (/(auto|scroll)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 1) {
        el.style.maxHeight = 'none'; el.style.height = 'auto'; el.style.overflowY = 'visible';
      }
      if (/(auto|scroll)/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 1) {
        const ratio = el.clientWidth / el.scrollWidth;
        el.style.overflowX = 'hidden';
        [...el.children].forEach((child) => { child.style.zoom = ratio.toFixed(4); });
      }
    });
  }

  function footerHtml() {
    return '<div class="qs-snap-foot"><span>QUANTSCOPE / PERSONAL MARKET LAB</span><span>数据仅供研究 · 非投资建议 · 指标为规则模型推断，新闻情绪由 LLM 打分</span></div>';
  }

  /** The mood panel shows one region's breakdown at a time: render each region in turn and keep all of them. */
  function expandMood(clone) {
    const keys = [...document.querySelectorAll('#moodCards [data-mood-region]')].map((b) => b.dataset.moodRegion);
    const detail = clone.querySelector('#moodDetail');
    if (keys.length < 2 || !detail) return;
    const active = document.querySelector('#moodCards .mood-card.active')?.dataset.moodRegion;
    detail.innerHTML = '';
    keys.forEach((key) => {
      document.querySelector(`#moodCards [data-mood-region="${key}"]`)?.click();   // re-renders #moodDetail synchronously
      const part = document.createElement('div'); part.className = 'qs-snap-region';
      part.innerHTML = document.querySelector('#moodDetail')?.innerHTML || '';
      detail.appendChild(part);
    });
    if (active) document.querySelector(`#moodCards [data-mood-region="${active}"]`)?.click();
  }

  function buildReport(symbol, equity, now) {
    const main = document.querySelector('.main-content');
    const cs = getComputedStyle(main);
    const width = Math.floor(main.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
    const report = document.createElement('div');
    report.className = 'qs-report'; report.setAttribute('aria-hidden', 'true'); report.style.width = `${width}px`;
    const included = [];
    BLOCKS.forEach((block) => {
      const src = document.querySelector(block.sel);
      if (!src || (block.equityOnly && !equity) || getComputedStyle(src).display === 'none') return;
      const clone = src.cloneNode(true);
      copyFormState(src, clone);
      if (block.mood) expandMood(clone);
      clone.querySelectorAll('details.senti-more').forEach((d) => d.setAttribute('open', ''));  // the full headline list
      REMOVE.forEach((sel) => clone.querySelectorAll(sel).forEach((el) => el.remove()));
      clone.style.margin = '0';
      report.appendChild(clone); included.push(block.label);
    });
    report.insertAdjacentHTML('afterbegin', headerHtml(symbol, now, included));
    report.insertAdjacentHTML('beforeend', footerHtml());
    main.appendChild(report);
    unclip(report);
    return { report, width, included };
  }

  // ----------------------------------------------------------------------------- rasterising
  function loadImage(svg) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('浏览器无法渲染截图（SVG foreignObject）'));
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    });
  }

  async function blockImage(node, width, height, css, base) {
    const clone = node.cloneNode(true);
    clone.style.margin = '0';
    const html = new XMLSerializer().serializeToString(clone);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`
      + `<foreignObject x="0" y="0" width="${width}" height="${height}">`
      + `<div xmlns="http://www.w3.org/1999/xhtml" style="${esc(base)};width:${width}px;margin:0;padding:0">`
      + `<style><![CDATA[${css}]]></style>${html}</div></foreignObject></svg>`;
    const img = await loadImage(svg);
    await sleep(16); // Safari sometimes paints foreignObject one tick after onload
    return img;
  }

  /** Split blocks into the fewest parts that fit maxH each, cutting at panel boundaries and keeping the parts
   *  about the same length (a panel goes to the part where its middle falls). */
  function paginate(heights, maxH) {
    const total = heights.reduce((s, h) => s + h + GAP, GAP);
    const pageHeight = (idx) => idx.reduce((s, i) => s + heights[i] + GAP, GAP);
    for (let n = Math.max(1, Math.ceil(total / maxH)); n <= heights.length; n += 1) {
      const target = total / n; const pages = Array.from({ length: n }, () => []); let y = GAP;
      heights.forEach((h, i) => { pages[Math.min(n - 1, Math.floor((y + h / 2) / target))].push(i); y += h + GAP; });
      const kept = pages.filter((p) => p.length);
      if (kept.every((p) => p.length === 1 || pageHeight(p) <= maxH)) return kept;
    }
    return heights.map((_, i) => [i]);
  }

  function toBlob(canvas) {
    return new Promise((resolve, reject) => {
      try { canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('PNG 编码失败（图片过大）'))), 'image/png'); }
      catch (error) { reject(error); }
    });
  }

  function download(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  async function waitUntilReady(isBusy, toast) {
    const start = Date.now();
    const check = () => [...(isBusy ? isBusy() : []), ...PENDING.filter(([, test]) => test()).map(([label]) => label)];
    let pending = check();
    while (pending.length && Date.now() - start < WAIT_MS) {
      toast(`等待数据加载完成：${pending.join('、')}…（最多 ${WAIT_MS / 1000} 秒）`);
      await sleep(600);
      pending = check();
    }
    return pending;
  }

  // ----------------------------------------------------------------------------- entry point
  async function capture({ symbol, equity = true, isBusy = null, toast = () => {}, button = null } = {}) {
    if (busy) return null;
    busy = true; button?.classList.add('busy'); button?.setAttribute('aria-busy', 'true');
    let report = null;
    try {
      const stillLoading = await waitUntilReady(isBusy, toast);
      const now = sgtNow();
      const built = buildReport(symbol, equity, now); report = built.report;
      await frame();
      const blocks = [...report.children];
      const heights = blocks.map((el) => Math.ceil(el.getBoundingClientRect().height));
      const W = built.width; const fullW = W + GAP * 2;
      const total = heights.reduce((s, h) => s + h, 0) + GAP * (blocks.length + 1);
      // 2x for legibility (the dashboard uses 9–11px text); if that exceeds the browser's canvas limits,
      // split at panel boundaries into numbered parts instead of blurring everything
      const scale = Math.max(1, Math.min(2, MAX_SIDE / fullW));
      const maxH = Math.min(MAX_SIDE, MAX_AREA / (fullW * scale)) / scale;
      const pages = paginate(heights, maxH);
      const css = collectCss(); const base = baseStyle();
      const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#080c12';
      const stem = `QuantScope_${symbol.replace(/[^\w.-]+/g, '_')}_${now.file}`;
      const saved = []; let done = 0;
      for (let p = 0; p < pages.length; p += 1) {
        const idx = pages[p];
        const H = idx.reduce((s, i) => s + heights[i] + GAP, GAP);
        const s2 = Math.min(scale, MAX_SIDE / H);   // only an oversized single panel would need this
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(fullW * s2); canvas.height = Math.round(H * s2);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = bg; ctx.fillRect(0, 0, canvas.width, canvas.height);
        let y = GAP;
        for (const i of idx) {
          done += 1; toast(`正在生成长图 ${done}/${blocks.length}…`);
          const img = await blockImage(blocks[i], W, heights[i], css, base);
          ctx.drawImage(img, GAP * s2, y * s2, W * s2, heights[i] * s2);
          y += heights[i] + GAP;
        }
        const blob = await toBlob(canvas);
        const name = pages.length > 1 ? `${stem}_${p + 1}of${pages.length}.png` : `${stem}.png`;
        download(blob, name);
        saved.push({ name, width: canvas.width, height: canvas.height, bytes: blob.size });
        if (p < pages.length - 1) await sleep(400);   // browsers drop back-to-back downloads
      }
      const mb = (saved.reduce((s, f) => s + f.bytes, 0) / 1048576).toFixed(1);
      const what = saved.length > 1 ? `${saved.length} 张长图（太长，已按面板分段）` : `长图 ${saved[0].name}（${saved[0].width}×${saved[0].height}）`;
      toast(`已保存${what}，共 ${mb} MB，包含 ${built.included.length} 个分析面板${stillLoading.length ? `；注意：${stillLoading.join('、')} 仍未加载完` : ''}`);
      return { files: saved, total, blocks: built.included, name: saved[0].name, width: saved[0].width, height: saved[0].height, bytes: saved[0].bytes };
    } catch (error) {
      console.error(error);
      const insecure = error && (error.name === 'SecurityError' || /insecure|tainted/i.test(error.message));
      toast(insecure ? '当前浏览器禁止导出这类截图，请改用 Chrome / Edge 打开 QuantScope 再试。' : `截图失败：${error.message || error}`);
      return null;
    } finally {
      report?.remove();
      busy = false; button?.classList.remove('busy'); button?.removeAttribute('aria-busy');
    }
  }

  root.QSSnapshot = { capture, collectCss, paginate, BLOCKS };
}(window));
