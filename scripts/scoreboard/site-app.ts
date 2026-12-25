// Browser script for the static site (docs/site/app.js). Plain ES5-style JavaScript, no dependencies.
// Kept as a raw string so regular expressions and quotes are written exactly as they ship.
export const APP_JS = String.raw`// harness-evals: job selector, comparison chart and table, report browser (zero external dependencies)
(function () {
  'use strict';

  var HARNESS_COLORS = {
    'Claude Code': '#c2410c',
    'Codex': '#2563eb',
    'Pi': '#db2777',
    'Hermes Agent': '#7c3aed',
    'OpenClaw': '#b7860b',
    'QM': '#0891b2',
    'QM (Pi loop)': '#0891b2',
    'Gemini CLI': '#16a34a',
    'Grok Build': '#64748b',
    'Muse Code': '#0d9488'
  };
  var SERIES_COLORS = ['#65a30d', '#6b7280', '#e11d48', '#0f766e'];
  var OUTCOMES = { 'KEEP': 'Verdict: keep', 'CUT-CANDIDATE': 'Verdict: candidate to cut', 'FIX-METHOD': 'Verdict: fix the test', 'INCONCLUSIVE': 'Verdict: inconclusive' };
  var SVG_NS = 'http://www.w3.org/2000/svg';

  var state = { data: null, benchId: null, model: 'all', rowId: null, showCi: false, sortKey: 'cost', sortDir: 1, pending: null };

  function el(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function fmtPct(v) { return (v * 100).toFixed(1) + '%'; }
  function fmtUsd(v) {
    if (v === null || v === undefined || !isFinite(v)) return 'none';
    return '$' + v.toFixed(v < 0.1 ? 3 : 2);
  }
  function fmtTimes(v) { return v.toFixed(2) + 'x'; }
  function fmtTime(s) { return s < 90 ? Math.round(s) + ' s' : (s / 60).toFixed(1) + ' min'; }
  function pctRange(ci) { return fmtPct(ci[0]) + ' to ' + fmtPct(ci[1]); }
  function usdRange(ci) { return fmtUsd(ci[0]) + ' to ' + fmtUsd(ci[1]); }
  function uniq(xs) { return xs.filter(function (x, i) { return xs.indexOf(x) === i; }); }
  function isWide() { return window.matchMedia('(min-width: 861px)').matches; }

  function fullModel(m) { return m === 'Opus 5.5' ? 'Claude Opus 5.5' : m; }
  function shortModel(m) {
    return fullModel(m)
      .replace(/^Claude /, '')
      .replace(/^DeepSeek V4\.1 Flash 1017$/, 'DeepSeek V4.1 Flash')
      .replace(/^GLM 5\.3 on Novita fp8 host$/, 'GLM 5.3');
  }
  function shortSetup(s) {
    return s
      .replace(/^Plain install$/, 'plain install')
      .replace(/^No memory$/, 'no memory')
      .replace(/^Plain notes \(.*\)$/, 'plain notes')
      .replace(/^gbrain v[\d.]+ \((?:session import|saves every message)\)$/, 'gbrain memory database')
      .replace(/^gstack triggered \(.*\)$/, 'gstack save and restore')
      .replace(/^gstack installed \(no trigger\)$/, 'gstack installed, never triggered')
      .replace(/^Plain review \(no gstack\)$/, 'plain review')
      .replace(/^gstack installed \(not named\)$/, 'review skill installed only')
      .replace(/^Explicitly told \(.*\)$/, 'told to run /review')
      .replace(/^Plain OpenClaw compaction$/, 'built-in compaction')
      .replace(/^Deterministic folding \+ unfold\(id\)$/, 'rule-based folding')
      .replace(/^Model-called context_compact \(.*\)$/, 'model-called compaction');
  }
  function isPlain(r) { return r.setup === 'Plain install'; }
  function fullName(r) { return r.harness + ' + ' + fullModel(r.model) + (isPlain(r) ? '' : ', ' + shortSetup(r.setup)); }

  /* ---------- theme ---------- */
  function initTheme() {
    var btn = el('theme-toggle');
    var icon = el('theme-icon');
    function sync() { icon.textContent = document.documentElement.getAttribute('data-theme') === 'dark' ? '☀' : '☾'; }
    sync();
    btn.addEventListener('click', function () {
      var next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('he-theme', next); } catch (e) {}
      sync();
      if (state.data) renderChart();
    });
  }

  /* ---------- decision guide ---------- */
  function initGuide() {
    var jobs = Array.prototype.slice.call(document.querySelectorAll('.job'));
    function syncAria() {
      jobs.forEach(function (j) {
        var on = isWide() ? j.classList.contains('is-active') : j.classList.contains('is-open');
        j.querySelector('.job-tab').setAttribute('aria-expanded', on ? 'true' : 'false');
      });
    }
    jobs.forEach(function (job) {
      job.querySelector('.job-tab').addEventListener('click', function () {
        var wasOpen = job.classList.contains('is-open');
        jobs.forEach(function (j) { j.classList.remove('is-active'); j.classList.remove('is-open'); });
        job.classList.add('is-active');
        if (!wasOpen) job.classList.add('is-open');
        syncAria();
      });
    });
    syncAria();
    window.addEventListener('resize', syncAria);
  }

  function parseCompareHash(hash) {
    if (!hash) return null;
    var m = /^#compare=([^&]+)(?:&row=([^&]+))?$/.exec(hash);
    if (!m) return null;
    try {
      return { bench: decodeURIComponent(m[1]), row: m[2] ? decodeURIComponent(m[2]) : null };
    } catch (e) {
      return null;
    }
  }
  function compareHash(benchId, rowId) {
    return '#compare=' + encodeURIComponent(benchId) + (rowId ? '&row=' + encodeURIComponent(rowId) : '');
  }
  function syncCompareHash(benchId, rowId) {
    if (!benchId) return;
    var next = compareHash(benchId, rowId);
    if (window.location && window.location.hash === next) return;
    if (window.history && window.history.replaceState) {
      try { window.history.replaceState(null, '', next); } catch (e) { if (window.console && console.warn) console.warn(e); }
    }
  }
  function scrollToCompare() {
    var cmp = el('compare');
    if (cmp && cmp.scrollIntoView) cmp.scrollIntoView();
  }
  function applyCompareTarget(want) {
    if (!want || !want.bench) return;
    if (!state.data) { state.pending = want; el('bench-select').value = want.bench; scrollToCompare(); return; }
    if (state.data.benchmarks.some(function (b) { return b.id === want.bench; })) {
      selectBench(want.bench, want.row);
      scrollToCompare();
    }
  }
  function initJumps() {
    el('bench-select').addEventListener('change', function (ev) {
      if (!state.data) {
        state.pending = { bench: ev.target.value, row: null };
        if (window.location && /^#compare=/.test(window.location.hash || '')) syncCompareHash(ev.target.value, null);
        return;
      }
      selectBench(ev.target.value, null);
      syncCompareHash(state.benchId, state.rowId);
    });
    document.addEventListener('click', function (ev) {
      var a = ev.target.closest ? ev.target.closest('[data-jump]') : null;
      if (!a) return;
      applyCompareTarget({ bench: a.getAttribute('data-jump'), row: a.getAttribute('data-row') });
    });
    window.addEventListener('hashchange', function () {
      var want = parseCompareHash(window.location ? window.location.hash : '');
      if (!want) return;
      if (state.data && want.bench === state.benchId && state.model === 'all' && (!want.row || want.row === state.rowId)) return;
      applyCompareTarget(want);
    });
  }

  function initCopy() {
    document.addEventListener('click', function (ev) {
      var btn = ev.target.closest ? ev.target.closest('.copy-btn') : null;
      if (!btn) return;
      var code = el(btn.getAttribute('data-copy'));
      if (!code) return;
      var text = code.textContent;
      function done() { btn.textContent = 'Copied'; setTimeout(function () { btn.textContent = 'Copy'; }, 1500); }
      function failed() { btn.textContent = 'Select and copy by hand'; setTimeout(function () { btn.textContent = 'Copy'; }, 2500); }
      function byHand() {
        var ta = document.createElement('textarea');
        ta.value = text; document.body.appendChild(ta); ta.select();
        var ok = false;
        try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
        document.body.removeChild(ta);
        if (ok) done(); else failed();
      }
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, byHand);
      else byHand();
    });
  }

  /* ---------- comparison explorer ---------- */
  function bench() { return state.data.benchmarks.filter(function (b) { return b.id === state.benchId; })[0]; }
  function decisionsFor(b) { return state.data.decisions.filter(function (d) { return d.benchmark_id === b.id; }); }
  function visibleRows(b) {
    return b.rows.filter(function (r) { return state.model === 'all' || r.model === state.model; });
  }
  function costOf(r) { return bench().plain.cost_basis === 'try' ? r.usd_per_trial : r.usd_per_solved; }
  function plotted(rows) {
    return rows.filter(function (r) { var c = costOf(r); return typeof c === 'number' && isFinite(c) && c > 0; });
  }
  function secondaryLabel(b) { return b.plain.secondary_label || 'Return score'; }
  function secondaryValue(m) { return fmtPct(m.value) + (typeof m.passes === 'number' ? ' (' + m.passes + ' of ' + m.scored + ')' : ''); }
  function defaultRowId(b) {
    var d = decisionsFor(b)[0];
    if (d) return d.row_id;
    var ranked = b.rows.filter(function (r) { return r.rank === 1 && r.cheapest; })[0];
    if (ranked) return ranked.id;
    return b.rows.slice().sort(function (a, c) { return c.pass_rate - a.pass_rate; })[0].id;
  }
  function selectBench(id, rowId) {
    var b = state.data.benchmarks.filter(function (x) { return x.id === id; })[0];
    if (!b) return;
    state.benchId = id;
    state.model = 'all';
    state.rowId = rowId && b.rows.some(function (r) { return r.id === rowId; }) ? rowId : defaultRowId(b);
    renderExplorer();
  }
  function computePareto(rows) {
    var valid = plotted(rows);
    var front = valid.filter(function (p) {
      return !valid.some(function (q) {
        return q.id !== p.id && costOf(q) <= costOf(p) && q.pass_rate >= p.pass_rate &&
          (costOf(q) < costOf(p) || q.pass_rate > p.pass_rate);
      });
    });
    front.sort(function (a, c) { return costOf(a) - costOf(c) || c.pass_rate - a.pass_rate; });
    return front;
  }
  function seriesFor(b) {
    var allPlain = b.rows.every(isPlain);
    var models = uniq(b.rows.map(function (r) { return r.model; }));
    if (allPlain) {
      return {
        key: function (r) { return r.harness; },
        label: function (r) { return models.length > 1 ? r.harness + ', ' + shortModel(r.model) : r.harness; },
        color: function (r) { return HARNESS_COLORS[r.harness] || '#64748b'; },
        keys: uniq(b.rows.map(function (r) { return r.harness; }))
      };
    }
    var keyOf = function (r) { return r.harness + ' + ' + shortModel(r.model); };
    var keys = uniq(b.rows.map(keyOf));
    var colors = {};
    var used = [];
    keys.forEach(function (k) {
      var harness = b.rows.filter(function (r) { return keyOf(r) === k; })[0].harness;
      var c = HARNESS_COLORS[harness];
      if (!c || used.indexOf(c) >= 0) c = SERIES_COLORS.filter(function (x) { return used.indexOf(x) < 0; })[0] || '#64748b';
      colors[k] = c;
      used.push(c);
    });
    return {
      key: keyOf,
      label: function (r) { return shortSetup(r.setup); },
      color: function (r) { return colors[keyOf(r)]; },
      keys: keys
    };
  }

  function renderExplorer() {
    var b = bench();
    el('bench-select').value = b.id;
    var models = uniq(b.rows.map(function (r) { return r.model; }));
    var mf = el('model-filter');
    mf.innerHTML = '<option value="all">All ' + models.length + ' models</option>' + models.map(function (m) {
      return '<option value="' + esc(m) + '">' + esc(fullModel(m)) + '</option>';
    }).join('');
    mf.value = state.model;
    el('model-control').style.display = models.length > 1 ? '' : 'none';
    var reportUrl = state.data.repo_blob_base + b.report;
    el('bench-summary').innerHTML =
      '<h3>' + esc(b.plain.question) + '</h3>' +
      '<p>' + esc(b.plain.answer) + '</p>' +
      '<p class="summary-how">' + esc(b.plain.how) + ' ' + esc(b.plain.settings) + '. <a href="' + esc(reportUrl) + '" target="_blank" rel="noopener noreferrer">Full report</a></p>' +
      (b.plain.limits.length ? '<p class="summary-limit"><strong>Limit:</strong> ' + esc(b.plain.limits[0]) + '</p>' : '');
    el('memory-guide').hidden = b.category !== 'memory';
    renderChart();
    renderDetail();
    renderTable();
    renderFinePrint();
  }

  function niceStep(span, target) {
    var raw = span / target;
    var pow = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    var f = raw / pow;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * pow;
  }
  function svgEl(name, attrs, text) {
    var n = document.createElementNS(SVG_NS, name);
    for (var k in attrs) if (Object.prototype.hasOwnProperty.call(attrs, k)) n.setAttribute(k, attrs[k]);
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function hit(a, b, pad) {
    return a.x < b.x + b.w + pad && a.x + a.w + pad > b.x && a.y < b.y + b.h + pad && a.y + a.h + pad > b.y;
  }

  function renderChart() {
    var b = bench();
    var svg = el('chart');
    var wrap = el('chart-wrap');
    var rows = visibleRows(b);
    var pts = plotted(rows);
    var series = seriesFor(b);
    var width = Math.max(300, Math.floor(wrap.clientWidth || 760));
    var narrow = width < 520;
    var height = narrow ? 330 : 440;
    var pad = { top: 12, right: 24, bottom: 50, left: narrow ? 56 : 62 };
    var pw = width - pad.left - pad.right;
    var ph = height - pad.top - pad.bottom;
    svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    el('chart-tip').hidden = true;

    var paired = pts.some(function (r) { return r.vs_baseline && pts.some(function (o) { return o.id === r.vs_baseline.baseline_id; }); });
    var shownKeys = uniq(rows.map(series.key));
    el('chart-legend').innerHTML = series.keys.filter(function (k) { return shownKeys.indexOf(k) >= 0; }).map(function (k) {
      var sample = rows.filter(function (r) { return series.key(r) === k; })[0];
      return '<span class="legend-item"><span class="legend-dot" style="background:' + series.color(sample) + '"></span>' + esc(k) + '</span>';
    }).join('') + (paired
      ? '<span class="legend-item"><span class="legend-arrow" aria-hidden="true">&rarr;</span>From the baseline to each variant</span>'
      : '<span class="legend-item"><span class="legend-line"></span>Cheapest at each ' + esc(b.plain.score_label.toLowerCase()) + '</span>');

    var missing = rows.filter(function (r) { return pts.indexOf(r) < 0; });
    var hasCi = rows.some(function (r) { return r.pass_ci95 || r.usd_per_solved_ci95; });
    el('toggle-ci').parentNode.style.display = hasCi ? '' : 'none';
    var captionHead = (hasCi ? 'Select a point for its 95% ranges and verdict.' : 'Select a point for its numbers and verdict. This test reports 95% ranges on the differences, shown in each verdict.') +
      (rows.some(function (r) { return r.vs_baseline && typeof r.vs_baseline.paired_rate === 'number'; }) ? ' Points plot pooled pass rate (solved tries divided by all scored tries). Paired verdicts and the decision card\'s paired comparisons use the per-task mean on the issues both setups completed, so a paired rate or gap can differ slightly from the pooled headline when a few tries are missing.' : /pooled full-pass rate/i.test(b.plain.score_label) ? ' Points plot pooled full-pass rate (full passes divided by all scored tries). Return score and paired differences use per-task means.' : '');
    var captionTail = missing.length ? ' Not on the chart: ' + missing.map(fullName).join('; ') + ' (nothing solved, so no cost per solved task).' : '';
    el('chart-caption').textContent = captionHead + captionTail;

    if (!pts.length) {
      svg.appendChild(svgEl('text', { x: width / 2, y: height / 2, 'text-anchor': 'middle', 'class': 'axis-title' }, 'No setup here has a cost per solved task to plot.'));
      return;
    }

    var selected = pts.filter(function (r) { return r.id === state.rowId; })[0] || null;
    var ciRows = state.showCi ? pts : (selected ? [selected] : []);
    var xs = pts.map(costOf);
    var ys = pts.map(function (r) { return r.pass_rate; });
    ciRows.forEach(function (r) {
      if (r.usd_per_solved_ci95 && r.usd_per_solved_ci95[0] > 0) { xs.push(r.usd_per_solved_ci95[0]); xs.push(r.usd_per_solved_ci95[1]); }
      if (r.pass_ci95) { ys.push(r.pass_ci95[0]); ys.push(r.pass_ci95[1]); }
    });
    var xMin = Math.min.apply(null, xs), xMax = Math.max.apply(null, xs);
    var useLog = xMax / xMin >= 6;
    var x0, x1, xTicks = [];
    if (useLog) {
      x0 = xMin / 1.3; x1 = xMax * 1.3;
      var p0 = Math.floor(Math.log(x0) / Math.LN10), p1 = Math.ceil(Math.log(x1) / Math.LN10);
      for (var p = p0; p <= p1; p++) [1, 2, 5].forEach(function (m) {
        var v = m * Math.pow(10, p);
        if (v >= x0 && v <= x1) xTicks.push(v);
      });
    }
    if (!useLog || xTicks.length < 3) {
      useLog = false;
      var spanX = (xMax - xMin) || xMax || 1;
      var stepX = niceStep(spanX * 1.3, narrow ? 4 : 6);
      x0 = Math.max(0, Math.floor((xMin - spanX * 0.12) / stepX) * stepX);
      x1 = Math.ceil((xMax + spanX * 0.12) / stepX) * stepX;
      xTicks = [];
      for (var tv = x0; tv <= x1 + stepX / 1000; tv += stepX) xTicks.push(Math.round(tv * 1e6) / 1e6);
    }
    var yMin = Math.min.apply(null, ys), yMax = Math.max.apply(null, ys);
    var stepY = niceStep(Math.max(0.1, (yMax - yMin) * 1.3), 6);
    if (stepY < 0.05) stepY = 0.05;
    var y0 = Math.max(0, Math.floor((yMin - 0.03) / stepY) * stepY);
    var y1 = Math.min(1, Math.ceil((yMax + 0.03) / stepY) * stepY);
    if (y1 - y0 < stepY * 2) y0 = Math.max(0, y1 - stepY * 2);
    function sx(v) {
      var t = useLog ? (Math.log(v) - Math.log(x0)) / (Math.log(x1) - Math.log(x0)) : (v - x0) / (x1 - x0);
      return pad.left + Math.max(0, Math.min(1, t)) * pw;
    }
    function sy(v) { return pad.top + (1 - (Math.max(y0, Math.min(y1, v)) - y0) / (y1 - y0)) * ph; }
    var linDecimals = x1 >= 20 ? 0 : 2;
    function tickUsd(v) {
      if (useLog) return '$' + (v < 0.1 ? v.toFixed(3).replace(/0$/, '') : v < 1 ? v.toFixed(2) : v.toFixed(0));
      return '$' + v.toFixed(linDecimals);
    }

    var g = svgEl('g', {});
    svg.appendChild(g);
    for (var yv = y0; yv <= y1 + stepY / 1000; yv += stepY) {
      var yy = sy(yv);
      g.appendChild(svgEl('line', { x1: pad.left, x2: pad.left + pw, y1: yy, y2: yy, 'class': 'grid-line' }));
      g.appendChild(svgEl('text', { x: pad.left - 8, y: yy + 4, 'text-anchor': 'end', 'class': 'tick-text' }, Math.round(yv * 100) + '%'));
    }
    var lastTickRight = -Infinity;
    xTicks.forEach(function (v) {
      var xx = sx(v);
      g.appendChild(svgEl('line', { x1: xx, x2: xx, y1: pad.top, y2: pad.top + ph, 'class': 'grid-line' }));
      var label = tickUsd(v);
      var half = label.length * 3.4;
      if (xx - half < lastTickRight + 6) return;
      lastTickRight = xx + half;
      g.appendChild(svgEl('text', { x: xx, y: pad.top + ph + 19, 'text-anchor': 'middle', 'class': 'tick-text' }, label));
    });
    g.appendChild(svgEl('line', { x1: pad.left, x2: pad.left + pw, y1: pad.top + ph, y2: pad.top + ph, 'class': 'axis-line' }));
    g.appendChild(svgEl('line', { x1: pad.left, x2: pad.left, y1: pad.top, y2: pad.top + ph, 'class': 'axis-line' }));
    g.appendChild(svgEl('text', { x: pad.left + pw / 2, y: height - 8, 'text-anchor': 'middle', 'class': 'axis-title' },
      b.plain.cost_label + ' (lower is better' + (useLog ? ', log scale' : '') + ')'));
    g.appendChild(svgEl('text', { x: 13, y: pad.top + ph / 2, 'text-anchor': 'middle', 'class': 'axis-title', transform: 'rotate(-90 13 ' + (pad.top + ph / 2) + ')' },
      b.plain.score_label + ' (higher is better)'));

    var pos = {};
    pts.forEach(function (r) { pos[r.id] = { x: sx(costOf(r)), y: sy(r.pass_rate) }; });
    var frontier = computePareto(pts);
    var obstacles = [];
    function blockSegment(ax, ay, bx, by) {
      var n = Math.max(1, Math.ceil(Math.sqrt((bx - ax) * (bx - ax) + (by - ay) * (by - ay)) / 6));
      for (var i = 0; i <= n; i++) obstacles.push({ x: ax + (bx - ax) * i / n - 1.5, y: ay + (by - ay) * i / n - 1.5, w: 3, h: 3 });
    }
    if (!paired && frontier.length > 1) {
      g.appendChild(svgEl('polyline', { points: frontier.map(function (r) { return pos[r.id].x.toFixed(1) + ',' + pos[r.id].y.toFixed(1); }).join(' '), 'class': 'frontier-line' }));
      for (var fi = 1; fi < frontier.length; fi++) blockSegment(pos[frontier[fi - 1].id].x, pos[frontier[fi - 1].id].y, pos[frontier[fi].id].x, pos[frontier[fi].id].y);
    }
    if (paired) {
      var defs = svgEl('defs', {});
      g.appendChild(defs);
      pts.forEach(function (r, i) {
        var v = r.vs_baseline;
        if (!v || !pos[v.baseline_id]) return;
        var a = pos[v.baseline_id], q = pos[r.id];
        var len = Math.sqrt((q.x - a.x) * (q.x - a.x) + (q.y - a.y) * (q.y - a.y));
        if (len < 22) return;
        var ux = (q.x - a.x) / len, uy = (q.y - a.y) / len;
        var marker = svgEl('marker', { id: 'arrow-' + i, viewBox: '0 0 8 8', refX: 7, refY: 4, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' });
        marker.appendChild(svgEl('path', { d: 'M0 0.5 L7.5 4 L0 7.5 z', fill: series.color(r) }));
        defs.appendChild(marker);
        var x1p = a.x + ux * 9, y1p = a.y + uy * 9, x2p = q.x - ux * 10, y2p = q.y - uy * 10;
        g.appendChild(svgEl('line', { x1: x1p, y1: y1p, x2: x2p, y2: y2p, 'class': 'pair-line', stroke: series.color(r), 'marker-end': 'url(#arrow-' + i + ')' }));
        blockSegment(x1p, y1p, x2p, y2p);
      });
    }

    ciRows.forEach(function (r) {
      var c = series.color(r), q = pos[r.id];
      if (r.usd_per_solved_ci95 && r.usd_per_solved_ci95[0] > 0) {
        var xa = sx(r.usd_per_solved_ci95[0]), xb = sx(r.usd_per_solved_ci95[1]);
        g.appendChild(svgEl('line', { x1: xa, x2: xb, y1: q.y, y2: q.y, stroke: c, 'class': 'ci-line' }));
        obstacles.push({ x: xa, y: q.y - 1, w: xb - xa, h: 2 });
      }
      if (r.pass_ci95) {
        var ya = sy(r.pass_ci95[1]), yb = sy(r.pass_ci95[0]);
        g.appendChild(svgEl('line', { x1: q.x, x2: q.x, y1: ya, y2: yb, stroke: c, 'class': 'ci-line' }));
        obstacles.push({ x: q.x - 1, y: ya, w: 2, h: yb - ya });
      }
    });

    var dense = pts.length > 12;
    var radius = dense ? 5 : 6.5;
    var picks = [];
    decisionsFor(b).forEach(function (d) {
      picks.push(d.row_id);
      d.alternatives.forEach(function (a) { if (a.row_id) picks.push(a.row_id); });
    });
    var frontierIds = frontier.map(function (r) { return r.id; });
    var callouts;
    var bestByModel = [];
    if (!dense) callouts = pts.map(function (r) { return r.id; });
    else {
      bestByModel = dense ? uniq(pts.map(function (r) { return r.model; })).map(function (m) {
        return pts.filter(function (r) { return r.model === m; }).reduce(function (a, r) { return r.pass_rate > a.pass_rate ? r : a; });
      }).sort(function (a, c) { return c.pass_rate - a.pass_rate; }).map(function (r) { return r.id; }) : [];
      callouts = uniq((selected ? [selected.id] : []).concat(picks.slice(0, narrow ? 1 : picks.length), bestByModel, frontierIds)).filter(function (id) { return pos[id]; });
    }
    if (narrow && dense) callouts = callouts.slice(0, 9);
    var order = uniq((selected ? [selected.id] : []).concat(picks, frontierIds, callouts)).filter(function (id) { return callouts.indexOf(id) >= 0; });

    var layer = svgEl('g', {});
    svg.appendChild(layer);
    pts.slice().sort(function (a, c) { return (callouts.indexOf(a.id) >= 0 ? 1 : 0) - (callouts.indexOf(c.id) >= 0 ? 1 : 0); }).forEach(function (r) {
      var q = pos[r.id];
      var c = svgEl('circle', {
        cx: q.x, cy: q.y, r: radius, fill: series.color(r), tabindex: 0, role: 'button', 'data-id': r.id,
        'class': 'pt' + (dense && callouts.indexOf(r.id) < 0 ? ' is-dim' : ''), 'aria-label': fullName(r) + ': ' + fmtPct(r.pass_rate) + ', ' + fmtUsd(costOf(r))
      });
      c.addEventListener('click', function () { selectRow(r.id, true); });
      c.addEventListener('keydown', function (ev) { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); selectRow(r.id, true); } });
      c.addEventListener('pointerenter', function () { showTip(r, q); });
      c.addEventListener('pointerleave', function () { el('chart-tip').hidden = true; });
      c.addEventListener('focus', function () { showTip(r, q); });
      c.addEventListener('blur', function () { el('chart-tip').hidden = true; });
      layer.appendChild(c);
    });
    if (selected) layer.appendChild(svgEl('circle', { cx: pos[selected.id].x, cy: pos[selected.id].y, r: radius + 4, 'class': 'pt-ring' }));

    var markRects = pts.map(function (r) { return { id: r.id, x: pos[r.id].x - radius, y: pos[r.id].y - radius, w: radius * 2, h: radius * 2 }; });
    var placed = [];
    var labelled = [];
    var bounds = { x0: pad.left + 3, x1: width - 3, y0: 3, y1: pad.top + ph - 3 };
    var gaps = [5, 12, 22, 34, 50, 68];
    function leaderFor(q, rect) {
      var tx = Math.max(rect.x, Math.min(q.x, rect.x + rect.w));
      var ty = Math.max(rect.y, Math.min(q.y, rect.y + rect.h));
      var len = Math.sqrt((tx - q.x) * (tx - q.x) + (ty - q.y) * (ty - q.y)) || 1;
      return { x1: q.x + (tx - q.x) * (radius + 1) / len, y1: q.y + (ty - q.y) * (radius + 1) / len, x2: tx, y2: ty, len: len };
    }
    order.forEach(function (id) {
      var r = pts.filter(function (x) { return x.id === id; })[0];
      var q = pos[id];
      var text = svgEl('text', { 'class': 'pt-label', x: 0, y: 0 }, series.label(r));
      if (paired) text.setAttribute('style', 'fill: color-mix(in srgb, ' + series.color(r) + ' 62%, var(--ink))');
      layer.appendChild(text);
      var box = text.getBBox();
      var w = box.width, h = 15;
      var found = null;
      for (var gi = 0; gi < gaps.length && !found; gi++) {
        var d = radius + gaps[gi], k = d * 0.72;
        var cands = [
          { x: q.x + d, y: q.y - h / 2 }, { x: q.x - d - w, y: q.y - h / 2 },
          { x: q.x - w / 2, y: q.y - d - h }, { x: q.x - w / 2, y: q.y + d },
          { x: q.x + k, y: q.y - k - h }, { x: q.x - k - w, y: q.y - k - h },
          { x: q.x + k, y: q.y + k }, { x: q.x - k - w, y: q.y + k }
        ];
        for (var ci = 0; ci < cands.length && !found; ci++) {
          var rect = { x: cands[ci].x, y: cands[ci].y, w: w, h: h };
          if (rect.x < bounds.x0 || rect.x + w > bounds.x1 || rect.y < bounds.y0 || rect.y + h > bounds.y1) continue;
          var clash = placed.some(function (o) { return hit(rect, o, 3); }) ||
            markRects.some(function (o) { return o.id !== id && hit(rect, o, 3); }) ||
            obstacles.some(function (o) { return hit(rect, o, 2); });
          var lead = null;
          if (!clash && gi >= 1) {
            lead = leaderFor(q, rect);
            var steps = Math.max(2, Math.ceil(lead.len / 5));
            for (var li = 1; li < steps && !clash; li++) {
              var dot = { x: lead.x1 + (lead.x2 - lead.x1) * li / steps - 1, y: lead.y1 + (lead.y2 - lead.y1) * li / steps - 1, w: 2, h: 2 };
              clash = placed.some(function (o) { return hit(dot, o, 1); }) || markRects.some(function (o) { return o.id !== id && hit(dot, o, 1); });
            }
          }
          if (!clash) found = { rect: rect, lead: lead };
        }
      }
      if (!found) { layer.removeChild(text); return; }
      text.setAttribute('x', found.rect.x.toFixed(1));
      text.setAttribute('y', (found.rect.y + h - 3.5).toFixed(1));
      placed.push(found.rect);
      labelled.push(id);
      if (found.lead) {
        var l = found.lead;
        layer.insertBefore(svgEl('line', { x1: l.x1, y1: l.y1, x2: l.x2, y2: l.y2, 'class': 'pt-leader' }), layer.firstChild);
        blockSegment(l.x1, l.y1, l.x2, l.y2);
      }
    });
    if (dense) {
      var bestLabelled = bestByModel.filter(function (id) { return labelled.indexOf(id) >= 0; }).length;
      el('chart-caption').textContent = captionHead +
        (bestLabelled === bestByModel.length && bestLabelled > 1 ? ' Labels mark the highest pass rate for each model, and colours show the harness.'
          : bestLabelled > 1 ? ' Labels mark the highest pass rate for ' + bestLabelled + ' of ' + bestByModel.length + ' models (the rest sit too close together to label), and colours show the harness.'
          : ' Colours show the harness.') +
        ' Tap or click any point for its name and numbers, or use the Model menu to see one model at a time.' + captionTail;
    }
  }

  function showTip(r, q) {
    var tip = el('chart-tip');
    var b = bench();
    tip.innerHTML = '<strong>' + esc(fullName(r)) + '</strong>' +
      esc(b.plain.score_label) + ' ' + fmtPct(r.pass_rate) + (r.pass_ci95 ? ' (' + pctRange(r.pass_ci95) + ')' : '') + '<br>' +
      esc(b.plain.cost_label) + ' ' + fmtUsd(costOf(r)) + (r.usd_per_solved_ci95 ? ' (' + usdRange(r.usd_per_solved_ci95) + ')' : '') +
      (r.secondary_metric ? '<br>' + esc(secondaryLabel(b)) + ' ' + secondaryValue(r.secondary_metric) + (r.secondary_metric.ci95 ? ' (' + pctRange(r.secondary_metric.ci95) + ')' : '') : '');
    tip.hidden = false;
    var wrap = el('chart-wrap');
    var scale = wrap.clientWidth / (el('chart').viewBox.baseVal.width || wrap.clientWidth);
    var left = q.x * scale + 12, top = q.y * scale + 12;
    if (left + tip.offsetWidth > wrap.clientWidth) left = Math.max(0, q.x * scale - tip.offsetWidth - 12);
    if (top + tip.offsetHeight > wrap.clientHeight) top = Math.max(0, q.y * scale - tip.offsetHeight - 12);
    tip.style.left = left + 'px';
    tip.style.top = top + 'px';
  }

  function selectRow(id, syncUrl) {
    state.rowId = id;
    if (syncUrl) syncCompareHash(state.benchId, state.rowId);
    var hadFocus = document.activeElement && el('chart').contains(document.activeElement);
    renderChart();
    if (hadFocus) {
      Array.prototype.forEach.call(el('chart').querySelectorAll('circle.pt'), function (c) {
        if (c.getAttribute('data-id') === id && c.focus) c.focus();
      });
    }
    renderDetail();
    Array.prototype.forEach.call(document.querySelectorAll('#rows-body tr'), function (tr) {
      tr.classList.toggle('is-selected', tr.getAttribute('data-id') === id);
    });
  }

  function tagsFor(b, r) {
    var tags = [];
    decisionsFor(b).forEach(function (d) { if (d.row_id === r.id) tags.push('<span class="tag tag-pick">Our pick: ' + esc(d.job) + '</span>'); });
    if (r.rank === 1) {
      var sharers = b.rows.filter(function (x) { return x.model === r.model && x.rank === 1; }).length;
      tags.push('<span class="tag">' + (sharers > 1 ? 'Lowest cost per solve (shared)' : 'Lowest cost per solve') + '</span>');
    }
    return tags.join(' ');
  }

  function renderDetail() {
    var b = bench();
    var r = b.rows.filter(function (x) { return x.id === state.rowId; })[0];
    var box = el('detail');
    if (!r) { box.innerHTML = '<p class="detail-kicker">Select a point or a row to see its details.</p>'; return; }
    var baseRow = r.vs_baseline ? b.rows.filter(function (x) { return x.id === r.vs_baseline.baseline_id; })[0] : null;
    var stats = [
      { k: b.plain.score_label, v: fmtPct(r.pass_rate), d: (r.pass_ci95 ? '95% range ' + pctRange(r.pass_ci95) : (r.vs_baseline && typeof r.vs_baseline.paired_rate === 'number' && typeof r.vs_baseline.paired_baseline_rate === 'number' ? r.passes + ' of ' + r.scored + ' tries; paired per-task mean ' + fmtPct(r.vs_baseline.paired_rate) + ' vs ' + fmtPct(r.vs_baseline.paired_baseline_rate) : (baseRow ? r.vs_baseline.baseline_label.replace(/^an? /, '') + ': ' + fmtPct(baseRow.pass_rate) : ''))) },
      { k: b.plain.cost_label, v: fmtUsd(costOf(r)), d: (r.usd_per_solved_ci95 ? '95% range ' + usdRange(r.usd_per_solved_ci95) : (costOf(r) === null ? 'nothing solved' : (baseRow && costOf(baseRow) !== null ? r.vs_baseline.baseline_label.replace(/^an? /, '') + ': ' + fmtUsd(costOf(baseRow)) : b.plain.cost_basis === 'try' ? 'average of ' + r.secondary_metric.scored + ' tries' : (typeof r.usd_per_trial === 'number' ? fmtUsd(r.usd_per_trial) + ' per try' : '')))) },
      { k: b.plain.count_label ? b.plain.count_label : b.plain.score_label === 'Proven bugs caught' ? 'Caught' : /full-pass rate$/i.test(b.plain.score_label) ? 'Full passes' : 'Solved', v: r.passes + ' of ' + r.scored, d: b.plain.count_detail || (b.plain.score_label === 'Proven bugs caught' ? 'pull requests with a proven bug' : 'tries') }
    ];
    if (r.secondary_metric) stats.push({ k: secondaryLabel(b), v: typeof r.secondary_metric.passes === 'number' ? r.secondary_metric.passes + ' of ' + r.secondary_metric.scored : fmtPct(r.secondary_metric.value), d: b.plain.secondary_detail || 'per-task mean' + (r.secondary_metric.ci95 ? '; 95% range ' + pctRange(r.secondary_metric.ci95) : '') });
    else if (r.wall_median_s !== null) stats.push({ k: 'Typical time per try', v: fmtTime(r.wall_median_s), d: 'median, ' + Math.round(r.wall_median_s) + ' seconds' });
    else stats.push({ k: 'Cost per try', v: fmtUsd(r.usd_per_trial), d: 'solved or not' });
    var notes = r.reader_note ? [r.reader_note] : [];
    if (r.vs_cheapest && r.vs_cheapest.ratio) notes.push('Costs ' + fmtTimes(r.vs_cheapest.ratio) + ' the cheapest harness on this model, on the tasks both ran' + (r.vs_cheapest.ci95 ? ' (95% range ' + fmtTimes(r.vs_cheapest.ci95[0]) + ' to ' + fmtTimes(r.vs_cheapest.ci95[1]) + ')' : '') + '.');
    else if (r.cheapest) notes.push('Cheapest harness on this model when each pair is compared on the tasks both ran.');
    if (typeof r.original_pass_rate === 'number') notes.push('Regraded after a published correction. First published as ' + fmtPct(r.original_pass_rate) + '.');
    if (r.cost_corrected && r.original_usd_per_solved !== null) notes.push('Cost recomputed after a published correction. First published as ' + fmtUsd(r.original_usd_per_solved) + '.');
    var raw = [r.call].concat(r.caveats);
    box.innerHTML =
      '<p class="detail-kicker">Selected setup</p>' +
      '<h3 class="detail-title">' + esc(r.harness + ' + ' + fullModel(r.model)) + '</h3>' +
      (tagsFor(b, r) ? '<p class="detail-tags">' + tagsFor(b, r) + '</p>' : '') +
      '<p class="detail-sub">' + (isPlain(r) ? 'Installed as shipped, no add-ons' : esc(shortSetup(r.setup).replace(/^./, function (c) { return c.toUpperCase(); }))) + (/^no /.test(r.version) ? ', ' : ', version ') + esc(r.version) + '</p>' +
      '<dl class="detail-stats">' + stats.map(function (s) {
        return '<div class="stat"><dt>' + esc(s.k) + '</dt><dd class="stat-value">' + esc(s.v) + '</dd><dd class="stat-detail">' + esc(s.d) + '</dd></div>';
      }).join('') + '</dl>' +
      '<p class="detail-verdict"><strong>Verdict:</strong> ' + esc(r.call_plain) + '.</p>' +
      notes.map(function (n) { return '<p class="detail-verdict">' + esc(n) + '</p>'; }).join('') +
      '<details><summary>Exact wording and notes from the report (' + raw.length + ')</summary><ul class="raw-list">' +
        raw.map(function (c) { return '<li>' + esc(c) + '</li>'; }).join('') + '</ul></details>';
  }

  function renderTable() {
    var b = bench();
    var rows = visibleRows(b).slice();
    var hasTime = rows.some(function (r) { return r.wall_median_s !== null; });
    var hasSecondary = rows.some(function (r) { return r.secondary_metric; });
    var cols = [
      { key: 'setup', label: 'Setup' },
      { key: 'pass', label: b.plain.score_label, sort: function (r) { return r.pass_rate; } },
      { key: 'solved', label: b.plain.count_label || 'Solved / tries' },
      { key: 'cost', label: b.plain.cost_label, sort: function (r) { var c = costOf(r); return c === null ? Infinity : c; } }
    ];
    if (hasSecondary) cols.push({ key: 'secondary', label: secondaryLabel(b), sort: function (r) { return r.secondary_metric ? r.secondary_metric.value : -1; } });
    if (hasTime) cols.push({ key: 'time', label: 'Time per try', sort: function (r) { return r.wall_median_s === null ? Infinity : r.wall_median_s; } });
    cols.push({ key: 'verdict', label: 'Verdict' });
    var sortCol = cols.filter(function (c) { return c.key === state.sortKey && c.sort; })[0];
    if (!sortCol) { sortCol = cols[3]; state.sortKey = 'cost'; state.sortDir = 1; }
    var sortSelect = el('sort-select');
    sortSelect.innerHTML = cols.filter(function (c) { return c.sort; }).map(function (c) {
      var natural = c.key === 'pass' || c.key === 'secondary' ? -1 : 1;
      var dir = c.key === sortCol.key ? state.sortDir : natural;
      return '<option value="' + c.key + '">' + esc(c.label) + (dir < 0 ? ', highest first' : ', lowest first') + '</option>';
    }).join('');
    sortSelect.value = sortCol.key;
    rows.sort(function (a, c) { return (sortCol.sort(a) - sortCol.sort(c)) * state.sortDir || a.id.localeCompare(c.id); });
    el('rows-head').innerHTML = cols.map(function (c) {
      if (!c.sort) return '<th scope="col">' + esc(c.label) + '</th>';
      var on = c.key === sortCol.key;
      return '<th scope="col" aria-sort="' + (on ? (state.sortDir > 0 ? 'ascending' : 'descending') : 'none') + '"><button type="button" data-sort="' + c.key + '">' + esc(c.label) + (on ? (state.sortDir > 0 ? ' ↑' : ' ↓') : '') + '</button></th>';
    }).join('');
    var series = seriesFor(b);
    var starred = false;
    el('rows-body').innerHTML = rows.map(function (r) {
      var corrected = typeof r.original_pass_rate === 'number' || r.cost_corrected;
      if (corrected) starred = true;
      var cells = cols.map(function (c) {
        if (c.key === 'setup') {
          return '<td class="cell-setup"><span class="setup-name"><span class="legend-dot" style="background:' + series.color(r) + '"></span>' + esc(r.harness + ' + ' + fullModel(r.model)) + ' ' + tagsFor(b, r) + '</span>' +
            (isPlain(r) ? '' : '<span class="setup-sub">' + esc(shortSetup(r.setup)) + '</span>') + '</td>';
        }
        if (c.key === 'pass') return '<td class="num" data-label="' + esc(c.label) + '"><span>' + fmtPct(r.pass_rate) + (typeof r.original_pass_rate === 'number' ? '*' : '') + (r.pass_ci95 ? '<span class="range">' + pctRange(r.pass_ci95) + '</span>' : '') + '</span></td>';
        if (c.key === 'solved') return '<td class="num" data-label="' + esc(c.label) + '">' + r.passes + ' of ' + r.scored + '</td>';
        if (c.key === 'cost') return '<td class="num" data-label="' + esc(c.label) + '"><span>' + fmtUsd(costOf(r)) + (r.cost_corrected ? '*' : '') + (r.usd_per_solved_ci95 ? '<span class="range">' + usdRange(r.usd_per_solved_ci95) + '</span>' : '') + '</span></td>';
        if (c.key === 'secondary') return '<td class="num" data-label="' + esc(c.label) + '">' + (r.secondary_metric ? secondaryValue(r.secondary_metric) : '') + '</td>';
        if (c.key === 'time') return '<td class="num" data-label="' + esc(c.label) + '">' + (r.wall_median_s === null ? '' : fmtTime(r.wall_median_s)) + '</td>';
        return '<td class="cell-verdict" data-label="Verdict">' + esc(r.call_plain) + '</td>';
      }).join('');
      return '<tr data-id="' + esc(r.id) + '" tabindex="0"' + (r.id === state.rowId ? ' class="is-selected"' : '') + '>' + cells + '</tr>';
    }).join('');
    el('table-note').textContent = (rows.some(function (r) { return r.pass_ci95 || r.usd_per_solved_ci95; }) ? 'The smaller figures under a value are its 95% range. ' : '') +
      (rows.some(function (r) { return r.vs_baseline && typeof r.vs_baseline.paired_rate === 'number'; }) ? 'Chart, table and the card\'s headline stat show pooled pass rate (solved divided by scored tries); paired verdicts and the card\'s paired comparisons use per-task means across the issues both setups completed. ' : /pooled full-pass rate/i.test(b.plain.score_label) ? 'Full-pass rate is pooled across scored tries; return score and paired verdicts use per-task means. ' : rows.some(function (r) { return r.scored > 0 && fmtPct(r.pass_rate) !== fmtPct(r.passes / r.scored); }) ? 'Pass rate averages each task\'s share of passing tries, so it can differ slightly from solved divided by tries. ' : '') +
      (starred ? '* Recomputed after a published correction. Select the row to see the first published figure.' : '');
  }

  function renderFinePrint() {
    var b = bench();
    var items = b.caveats.concat(b.cant_run.map(function (c) { return 'Could not run ' + c.harness + ' on ' + c.model + ': ' + c.reason + '.'; }));
    el('fine-print').open = false;
    el('fine-print-summary').textContent = 'Statistics and caveats for this test, exact wording (' + (items.length + 1) + ')';
    el('fine-print-body').innerHTML = '<p>' + esc(b.title) + '. Settings: ' + esc(b.effort_label) + '. ' + esc(b.lead) + '</p>' +
      '<ul class="raw-list">' + items.map(function (c) { return '<li>' + esc(c) + '</li>'; }).join('') + '</ul>';
  }

  function initExplorer() {
    el('model-filter').addEventListener('change', function (ev) {
      state.model = ev.target.value;
      var rows = visibleRows(bench());
      if (rows.length && !rows.some(function (r) { return r.id === state.rowId; })) {
        state.rowId = (rows.filter(function (r) { return r.rank === 1 && r.cheapest; })[0] || rows[0]).id;
        syncCompareHash(state.benchId, state.rowId);
      }
      renderChart(); renderDetail(); renderTable();
    });
    el('toggle-ci').addEventListener('change', function (ev) { state.showCi = ev.target.checked; renderChart(); });
    el('sort-select').addEventListener('change', function (ev) {
      state.sortKey = ev.target.value;
      state.sortDir = state.sortKey === 'pass' || state.sortKey === 'secondary' ? -1 : 1;
      renderTable();
    });
    el('rows-head').addEventListener('click', function (ev) {
      var btn = ev.target.closest ? ev.target.closest('[data-sort]') : null;
      if (!btn) return;
      var key = btn.getAttribute('data-sort');
      if (state.sortKey === key) state.sortDir = -state.sortDir;
      else { state.sortKey = key; state.sortDir = key === 'pass' || key === 'secondary' ? -1 : 1; }
      renderTable();
    });
    function pickRow(ev) {
      var tr = ev.target.closest ? ev.target.closest('tr[data-id]') : null;
      if (tr) selectRow(tr.getAttribute('data-id'), true);
    }
    el('rows-body').addEventListener('click', pickRow);
    el('rows-body').addEventListener('keydown', function (ev) { if (ev.key === 'Enter') pickRow(ev); });
    var timer = null;
    window.addEventListener('resize', function () {
      clearTimeout(timer);
      timer = setTimeout(renderChart, 120);
    });
  }

  /* ---------- report browser ---------- */
  function renderReports() {
    var q = el('report-search').value.trim().toLowerCase();
    var outcome = el('report-outcome').value;
    var all = state.data.studies;
    var list = all.filter(function (s) {
      if (outcome !== 'all' && (s.verdict || 'none') !== outcome) return false;
      if (!q) return true;
      var alsoText = s.also && s.also.length ? ' ' + s.also.join(' ') : '';
      return (s.title + ' ' + s.question + ' ' + s.summary_plain + ' ' + s.folder + alsoText).toLowerCase().indexOf(q) >= 0;
    });
    el('report-count').textContent = list.length + ' of ' + all.length + ' reports';
    el('report-list').innerHTML = list.map(function (s) {
      var base = state.data.repo_blob_base;
      var tags = (s.verdict ? '<span class="tag ' + (s.verdict === 'KEEP' ? '' : 'tag-warn') + '">' + esc(OUTCOMES[s.verdict] || s.verdict) + '</span>' : '') +
        (s.grade === 'appendix' ? '<span class="tag tag-neutral">Older models</span>' : '') +
        (s.superseded_by ? '<span class="tag tag-neutral">Replaced by a newer run</span>' : '');
      var followUps = (s.also || []).map(function (p) {
        var name = (p.split('/').pop() || p).replace(/\.md$/, '');
        return '<a href="' + esc(base + p) + '" target="_blank" rel="noopener noreferrer">Follow-up: ' + esc(name) + '</a>';
      }).join('');
      return '<article class="report-item"><div class="report-meta"><span>' + esc(s.date) + '</span>' + tags + '</div>' +
        '<h4>' + esc(s.title) + '</h4><p>' + esc(s.summary_plain) + '</p>' +
        '<div class="report-meta"><a href="' + esc(base + s.report) + '" target="_blank" rel="noopener noreferrer">Report</a>' +
        followUps +
        (s.reproduce ? '<a href="' + esc(base + s.reproduce) + '" target="_blank" rel="noopener noreferrer">How to reproduce</a>' : '') + '</div></article>';
    }).join('');
  }
  function initReports() {
    var done = false;
    el('reports').addEventListener('toggle', function () {
      if (el('reports').open && !done) { done = true; renderReports(); }
    });
    el('report-search').addEventListener('input', renderReports);
    el('report-outcome').addEventListener('change', renderReports);
    if (el('reports').open) { done = true; renderReports(); }
  }

  initTheme();
  initGuide();
  initCopy();
  initJumps();
  fetch('./data.json').then(function (res) {
    if (!res.ok) throw new Error('data.json: HTTP ' + res.status);
    return res.json();
  }).then(function (data) {
    state.data = data;
    state.showCi = el('toggle-ci').checked;
    initExplorer();
    initReports();
    var first = data.decisions.length ? data.decisions[0] : null;
    var hasBench = function (id) { return !!id && data.benchmarks.some(function (b) { return b.id === id; }); };
    var hashWant = parseCompareHash(window.location ? window.location.hash : '');
    var pending = state.pending && hasBench(state.pending.bench) ? state.pending : null;
    var fromHash = !pending && hashWant && hasBench(hashWant.bench) ? hashWant : null;
    var want = pending ? pending.bench : fromHash ? fromHash.bench : el('bench-select').value;
    if (!hasBench(want)) want = first ? first.benchmark_id : data.benchmarks[0].id;
    selectBench(want, pending ? pending.row : fromHash ? fromHash.row : null);
    state.pending = null;
    if (fromHash || (window.location && /^#compare=/.test(window.location.hash || ''))) syncCompareHash(state.benchId, state.rowId);
    if (fromHash) scrollToCompare();
  }).catch(function (err) {
    var note = '<p>Could not load the data file, so the chart, the table and the report list are empty. Reload the page to try again. Every pick above still links to its full report.</p>';
    el('bench-summary').innerHTML = note;
    el('model-control').style.display = 'none';
    el('report-list').innerHTML = note;
    if (window.console) console.error(err);
  });
})();
`;
