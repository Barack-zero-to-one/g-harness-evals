// Stylesheet for the static site (docs/site/styles.css). No external fonts or assets; light and dark themes.
export const STYLES_CSS = `/* harness-evals static site: zero external dependencies, light and dark themes */
:root {
  --bg: #f7f7f5;
  --surface: #ffffff;
  --surface-2: #f1f2ef;
  --ink: #15171a;
  --ink-2: #3c414b;
  --muted: #646b78;
  --line: #e2e3df;
  --line-strong: #cfd1cb;
  --accent: #0a6e52;
  --accent-ink: #085a43;
  --accent-soft: #e4f3ec;
  --warn: #9a5b00;
  --warn-soft: #fbf1dc;
  --skip: #a3322a;
  --shadow: 0 1px 2px rgba(20, 22, 26, 0.05), 0 1px 1px rgba(20, 22, 26, 0.03);
  --radius: 12px;
  --sans: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  color-scheme: light;
}
[data-theme="dark"] {
  --bg: #0e1012;
  --surface: #16191d;
  --surface-2: #1d2126;
  --ink: #eceef1;
  --ink-2: #c9ced6;
  --muted: #98a0ad;
  --line: #272c33;
  --line-strong: #363c45;
  --accent: #3dd6a0;
  --accent-ink: #6ee7b9;
  --accent-soft: #12382d;
  --warn: #f0b354;
  --warn-soft: #33270f;
  --skip: #f08a80;
  --shadow: 0 1px 2px rgba(0, 0, 0, 0.4);
  color-scheme: dark;
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; scroll-behavior: smooth; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  font-family: var(--sans);
  font-size: 16px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
  overflow-x: hidden;
}
a { color: var(--accent-ink); text-underline-offset: 2px; }
a:hover { text-decoration-thickness: 2px; }
h1, h2, h3, p, ul, ol, dl, dd, figure { margin: 0; }
ul, ol { padding: 0; list-style: none; }
code, pre { font-family: var(--mono); font-size: 12.5px; }
button, select, input { font: inherit; color: inherit; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 6px; }
.container { width: 100%; max-width: 1240px; margin: 0 auto; padding: 0 24px; }
[id] { scroll-margin-top: 68px; }
#bench-summary { scroll-margin-top: 150px; }
.narrow-only, .control.table-sort { display: none; }

/* top bar */
.topbar { position: sticky; top: 0; z-index: 20; background: color-mix(in srgb, var(--bg) 92%, transparent); backdrop-filter: blur(8px); border-bottom: 1px solid var(--line); }
.topbar-inner { display: flex; align-items: center; gap: 20px; height: 52px; }
.brand { display: inline-flex; align-items: center; gap: 8px; font-weight: 700; letter-spacing: -0.01em; color: var(--ink); text-decoration: none; white-space: nowrap; }
.brand-mark { width: 12px; height: 12px; border-radius: 3px; background: var(--accent); }
.topnav { display: flex; gap: 4px; flex: 1; min-width: 0; }
.topnav a { padding: 6px 10px; border-radius: 8px; color: var(--ink-2); text-decoration: none; font-size: 14px; white-space: nowrap; }
.topnav a:hover { background: var(--surface-2); color: var(--ink); }
.topbar-tools { display: flex; align-items: center; gap: 8px; margin-left: auto; }
.repo-link { padding: 5px 12px; border: 1px solid var(--line-strong); border-radius: 8px; color: var(--ink); text-decoration: none; font-size: 14px; font-weight: 600; background: var(--surface); }
.icon-btn { width: 34px; height: 34px; border: 1px solid var(--line-strong); border-radius: 8px; background: var(--surface); cursor: pointer; line-height: 1; }

/* hero and decision guide */
.hero { padding: 14px 0 30px; }
.hero h1 { font-size: 34px; line-height: 1.12; letter-spacing: -0.025em; font-weight: 750; }
.lede { margin-top: 6px; max-width: 1040px; color: var(--ink-2); font-size: 16px; }
.guide { margin-top: 12px; display: grid; grid-template-columns: 440px minmax(0, 1fr); grid-template-rows: repeat(7, auto) 1fr; background: var(--surface); border: 1px solid var(--line); border-radius: 14px; box-shadow: var(--shadow); overflow: hidden; }
.job { display: contents; }
.guide-fill { grid-column: 1; border-right: 1px solid var(--line); background: var(--surface); }
.job-tab { grid-column: 1; display: grid; gap: 1px; text-align: left; padding: 6px 16px 6px 17px; border: 0; border-bottom: 1px solid var(--line); border-right: 1px solid var(--line); border-left: 3px solid transparent; background: var(--surface-2); cursor: pointer; }
.job-tab:hover { background: var(--surface); }
.job-name { font-size: 12.5px; font-weight: 600; color: var(--muted); }
.job-pick { font-size: 16px; font-weight: 700; letter-spacing: -0.01em; color: var(--ink); }
.job-glance { font-size: 13px; color: var(--ink-2); font-variant-numeric: tabular-nums; }
.job-limit { font-size: 12px; color: var(--muted); }
.job-limit::before { content: ""; display: inline-block; width: 6px; height: 6px; margin-right: 6px; border-radius: 50%; background: var(--warn); vertical-align: 1px; }
.job.is-active .job-tab { background: var(--surface); border-left-color: var(--accent); border-right-color: transparent; }
.job.is-active .job-pick { color: var(--accent-ink); }
.job-panel { display: none; grid-column: 2; grid-row: 1 / -1; padding: 20px 24px 18px; min-width: 0; }
.job.is-active .job-panel { display: block; }
.panel-job { font-size: 13px; font-weight: 600; color: var(--muted); }
.panel-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; }
.panel-head .panel-actions { margin-top: 2px; flex: none; flex-wrap: nowrap; }
.panel-head .btn { padding: 7px 12px; font-size: 13.5px; }
.panel-pick { margin-top: 2px; font-size: 24px; line-height: 1.15; letter-spacing: -0.02em; font-weight: 750; }
.panel-note { margin-top: 4px; color: var(--ink-2); }
.stat-row { margin-top: 12px; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.stat { padding: 10px 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--bg); }
.stat dt { font-size: 12.5px; color: var(--muted); font-weight: 600; }
.stat-value { margin-top: 2px; font-size: 24px; line-height: 1.15; font-weight: 750; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
.stat-detail { margin-top: 2px; font-size: 12.5px; color: var(--muted); font-variant-numeric: tabular-nums; }
.panel-block { margin-top: 12px; }
.panel-block h3 { font-size: 13px; font-weight: 700; color: var(--ink); margin-bottom: 4px; }
.panel-block p { color: var(--ink-2); }
.panel-cols { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 0 28px; }
.alt-list li { padding: 5px 0; border-top: 1px solid var(--line); display: grid; gap: 0; }
.alt-list li:first-child { border-top: 0; padding-top: 0; }
.alt-when { font-size: 12.5px; color: var(--muted); }
.alt-use { font-weight: 650; color: var(--ink); }
a.alt-use { text-decoration: underline; text-decoration-color: var(--line-strong); text-underline-offset: 3px; }
a.alt-use:hover { color: var(--accent-ink); text-decoration-color: currentColor; }
.alt-num { font-size: 13px; color: var(--ink-2); font-variant-numeric: tabular-nums; }
.alt-skip .alt-when { color: var(--skip); font-weight: 700; }
.watch-list li { position: relative; padding: 0 0 6px 14px; font-size: 13.5px; color: var(--ink-2); }
.watch-list li::before { content: ""; position: absolute; left: 0; top: 8px; width: 6px; height: 6px; border-radius: 50%; background: var(--warn); }
.panel-actions { margin-top: 14px; display: flex; flex-wrap: wrap; gap: 8px; }
.panel-meta { margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--line); font-size: 12.5px; color: var(--muted); }
.panel-meta strong { color: var(--ink-2); font-weight: 600; }
.guide-foot { margin-top: 12px; font-size: 13px; color: var(--muted); max-width: 980px; }
.btn { display: inline-flex; align-items: center; justify-content: center; padding: 8px 14px; border: 1px solid var(--line-strong); border-radius: 9px; background: var(--surface); color: var(--ink); font-size: 14px; font-weight: 600; text-decoration: none; cursor: pointer; }
.btn:hover { border-color: var(--ink-2); }
.btn-primary { background: var(--accent); border-color: var(--accent); color: #fff; }
[data-theme="dark"] .btn-primary { color: #06261c; }
.btn-primary:hover { filter: brightness(1.06); border-color: var(--accent); }
.btn-small { padding: 5px 10px; font-size: 13px; border-radius: 8px; }

/* sections */
.section { padding: 44px 0; border-top: 1px solid var(--line); }
.section-alt { background: var(--surface-2); }
.section-head { max-width: 820px; margin-bottom: 18px; }
.section-head h2 { font-size: 26px; line-height: 1.2; letter-spacing: -0.02em; font-weight: 750; }
.section-head p { margin-top: 6px; color: var(--ink-2); }
.sub-head { margin: 28px 0 12px; font-size: 18px; letter-spacing: -0.01em; }

/* explorer */
.explorer-controls { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 12px 18px; }
.control { display: grid; gap: 3px; min-width: 0; }
.control-label { font-size: 12.5px; font-weight: 600; color: var(--muted); }
.select-input, .text-input { height: 38px; padding: 0 12px; border: 1px solid var(--line-strong); border-radius: 9px; background: var(--surface); max-width: 100%; min-width: 0; }
#bench-select { min-width: 300px; font-weight: 600; }
.check { display: inline-flex; align-items: center; gap: 7px; height: 38px; font-size: 14px; color: var(--ink-2); cursor: pointer; }
.check input { width: 16px; height: 16px; accent-color: var(--accent); }
.explorer-summary { margin-top: 14px; padding: 14px 16px; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); }
.explorer-summary h3 { font-size: 17px; letter-spacing: -0.01em; }
.explorer-summary p { margin-top: 4px; color: var(--ink-2); }
.explorer-summary .summary-how { font-size: 13px; color: var(--muted); }
.explorer-summary .summary-limit { font-size: 13.5px; }
.memory-guide { margin-top: 14px; padding: 14px 16px; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); }
.memory-guide h3 { font-size: 17px; letter-spacing: -0.01em; }
.memory-guide h4 { margin: 0; font-size: 13px; font-weight: 700; color: var(--accent-ink); }
.memory-guide-cols { margin-top: 10px; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px 28px; }
.memory-guide ul { margin: 2px 0 0; padding: 0; list-style: none; }
.memory-guide li { padding: 7px 0; border-top: 1px solid var(--line); font-size: 14px; color: var(--ink-2); }
.memory-guide li:first-child { border-top: 0; }
.memory-guide li strong { color: var(--ink); }
.memory-guide-foot { margin-top: 8px; font-size: 13px; color: var(--muted); }
.explorer-grid { margin-top: 12px; display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 12px; align-items: start; }
.chart-card, .detail-card, .table-card { background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: var(--shadow); }
.chart-card { padding: 14px 14px 10px; min-width: 0; }
.chart-legend { display: flex; flex-wrap: wrap; gap: 4px 14px; font-size: 13px; color: var(--ink-2); }
.legend-item { display: inline-flex; align-items: center; gap: 6px; }
.legend-dot { width: 10px; height: 10px; border-radius: 50%; flex: none; }
.legend-arrow { color: var(--muted); font-weight: 700; line-height: 1; }
.legend-line { width: 18px; height: 0; border-top: 2px dashed var(--muted); flex: none; }
.chart-wrap { position: relative; margin-top: 8px; }
#chart { display: block; width: 100%; height: auto; overflow: visible; }
.chart-caption { margin-top: 4px; font-size: 12.5px; color: var(--muted); }
.grid-line { stroke: var(--line); stroke-width: 1; }
.axis-line { stroke: var(--line-strong); stroke-width: 1; }
.tick-text { fill: var(--muted); font-size: 11.5px; font-family: var(--sans); font-variant-numeric: tabular-nums; }
.axis-title { fill: var(--ink-2); font-size: 12px; font-weight: 600; font-family: var(--sans); }
.frontier-line { fill: none; stroke: var(--muted); stroke-width: 1.5; stroke-dasharray: 5 4; }
.pair-line { fill: none; stroke-width: 1.5; opacity: 0.7; }
.ci-line { stroke-width: 1.5; opacity: 0.55; }
.pt { stroke: var(--surface); stroke-width: 1.5; cursor: pointer; }
.pt.is-dim { opacity: 0.55; }
.pt-ring { fill: none; stroke: var(--ink); stroke-width: 2; }
.pt-label { fill: var(--ink); font-size: 12px; font-weight: 600; font-family: var(--sans); paint-order: stroke; stroke: var(--surface); stroke-width: 4px; stroke-linejoin: round; pointer-events: none; }
.pt-leader { stroke: var(--muted); stroke-width: 1; }
.chart-tip { position: absolute; z-index: 5; max-width: 260px; padding: 8px 10px; background: var(--ink); color: var(--bg); border-radius: 8px; font-size: 12.5px; line-height: 1.4; pointer-events: none; box-shadow: 0 4px 14px rgba(0, 0, 0, 0.18); }
.chart-tip strong { display: block; font-size: 13px; }
.detail-card { padding: 16px; min-width: 0; }
.detail-kicker { font-size: 12.5px; font-weight: 600; color: var(--muted); }
.detail-tags { margin-top: 6px; display: flex; flex-wrap: wrap; gap: 6px; }
.detail-title { margin-top: 2px; font-size: 19px; line-height: 1.2; letter-spacing: -0.015em; }
.detail-sub { margin-top: 2px; color: var(--ink-2); font-size: 13.5px; }
.detail-stats { margin-top: 12px; display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.detail-stats .stat-value { font-size: 19px; }
.detail-verdict { margin-top: 12px; font-size: 14px; color: var(--ink-2); }
.detail-verdict strong { color: var(--ink); }
.tag { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 12px; font-weight: 650; background: var(--accent-soft); color: var(--accent-ink); white-space: nowrap; }
.tag-pick { background: var(--ink); color: var(--bg); }
.detail-card details, .fine-print { margin-top: 12px; }
summary { cursor: pointer; font-weight: 600; font-size: 13.5px; color: var(--ink-2); }
.raw-list { margin-top: 8px; display: grid; gap: 6px; font-size: 12.5px; color: var(--muted); }
.raw-list li { padding-left: 12px; position: relative; overflow-wrap: anywhere; }
.raw-list li::before { content: ""; position: absolute; left: 0; top: 8px; width: 4px; height: 4px; border-radius: 50%; background: var(--line-strong); }
.table-card { margin-top: 12px; overflow: hidden; scroll-margin-top: 68px; }
.table-scroll { overflow-x: auto; }
.rows-table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
.rows-table th { text-align: left; padding: 9px 12px; font-size: 12.5px; font-weight: 650; color: var(--muted); background: var(--surface-2); border-bottom: 1px solid var(--line); white-space: nowrap; }
.rows-table th button { all: unset; cursor: pointer; display: inline-flex; gap: 4px; align-items: center; }
.rows-table th button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.rows-table td { padding: 9px 12px; border-bottom: 1px solid var(--line); vertical-align: top; }
.rows-table tbody tr { cursor: pointer; }
.rows-table tbody tr:hover { background: var(--surface-2); }
.rows-table tbody tr.is-selected { background: var(--accent-soft); }
.rows-table tbody tr:last-child td { border-bottom: 0; }
.cell-setup { min-width: 210px; }
.cell-setup .setup-name { font-weight: 650; display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.cell-setup .setup-sub { color: var(--muted); font-size: 12.5px; padding-left: 17px; }
.num { font-variant-numeric: tabular-nums; white-space: nowrap; }
.num .range { display: block; color: var(--muted); font-size: 12.5px; }
.cell-verdict { color: var(--ink-2); min-width: 220px; max-width: 360px; }
.table-note { padding: 10px 12px; font-size: 12.5px; color: var(--muted); border-top: 1px solid var(--line); }
.table-note:empty { display: none; }
.fine-print { padding: 12px 14px; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); }
.fine-print-body p { margin-top: 8px; font-size: 13px; color: var(--muted); overflow-wrap: anywhere; }

/* study cards, principles, recipes */
.study-grid, .recipe-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
.recipe-grid { align-items: start; }
.study-card, .recipe-card { padding: 18px 20px; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: var(--shadow); min-width: 0; display: flex; flex-direction: column; gap: 8px; }
.study-name { font-size: 12.5px; font-weight: 650; color: var(--accent-ink); }
.study-card h3, .recipe-card h3 { font-size: 17px; line-height: 1.3; letter-spacing: -0.01em; }
.study-answer { color: var(--ink); }
.study-how, .study-limit { font-size: 13px; color: var(--muted); }
.study-limit strong, .recipe-caveat strong, .recipe-when strong { color: var(--ink-2); }
.card-actions { margin-top: auto; padding-top: 4px; display: flex; flex-wrap: wrap; gap: 8px; }
.principle-list { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 28px; }
.principle { display: grid; grid-template-columns: 30px minmax(0, 1fr); gap: 12px; padding: 12px 0; border-top: 1px solid var(--line); }
.principle-n { width: 30px; height: 30px; border-radius: 50%; background: var(--accent-soft); color: var(--accent-ink); font-weight: 750; display: grid; place-items: center; font-variant-numeric: tabular-nums; }
.principle h3 { font-size: 15.5px; line-height: 1.35; }
.principle p { margin-top: 3px; font-size: 13.5px; color: var(--ink-2); }
.recipe-when, .recipe-caveat { font-size: 13.5px; color: var(--ink-2); }
.result-list { display: grid; gap: 6px; }
.result-list li { display: grid; gap: 0; padding: 7px 10px; background: var(--bg); border: 1px solid var(--line); border-radius: 9px; }
.result-value { font-weight: 700; font-variant-numeric: tabular-nums; }
.result-outcome { font-size: 13px; color: var(--muted); }
.snippet { border: 1px solid var(--line); border-radius: 9px; padding: 8px 10px; background: var(--bg); }
.snippet-body { position: relative; margin-top: 8px; }
.snippet pre { margin: 0; padding: 12px; max-height: 300px; overflow: auto; background: var(--surface-2); border-radius: 8px; white-space: pre-wrap; overflow-wrap: anywhere; }
.copy-btn { position: absolute; top: 8px; right: 8px; }

/* methods */
.methods-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 24px; }
@media (max-width: 1180px) { .methods-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.methods-grid h3 { font-size: 16px; margin-bottom: 8px; }
.methods-grid p { font-size: 13.5px; color: var(--ink-2); margin-bottom: 8px; }
.plain-list { display: grid; gap: 8px; font-size: 13.5px; color: var(--ink-2); }
.plain-list li { padding-left: 14px; position: relative; }
.plain-list li::before { content: ""; position: absolute; left: 0; top: 8px; width: 5px; height: 5px; border-radius: 50%; background: var(--line-strong); }
.plain-list strong { color: var(--ink); }
.glossary { display: grid; gap: 8px; font-size: 13.5px; }
.glossary dt { font-weight: 700; }
.glossary dd { color: var(--ink-2); }
.reports { margin-top: 28px; padding: 14px 16px; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); }
.reports > summary { font-size: 15px; color: var(--ink); }
.reports-controls { margin-top: 12px; display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
.reports-controls .text-input { flex: 1; min-width: 180px; }
.reports-count { font-size: 13px; color: var(--muted); }
.report-list { margin-top: 12px; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.report-item { padding: 12px 14px; border: 1px solid var(--line); border-radius: 10px; background: var(--bg); min-width: 0; display: grid; gap: 4px; }
.report-item h4 { margin: 0; font-size: 14px; line-height: 1.35; overflow-wrap: anywhere; }
.report-item p { font-size: 13px; color: var(--ink-2); overflow-wrap: anywhere; }
.report-meta { display: flex; flex-wrap: wrap; gap: 6px 10px; align-items: center; font-size: 12.5px; color: var(--muted); }
.tag-neutral { background: var(--surface-2); color: var(--ink-2); }
.tag-warn { background: var(--warn-soft); color: var(--warn); }

/* footer */
.footer { border-top: 1px solid var(--line); padding: 20px 0 28px; font-size: 13px; color: var(--muted); }
.footer-inner { display: flex; flex-wrap: wrap; gap: 8px 24px; justify-content: space-between; }
.footer-links { display: flex; flex-wrap: wrap; gap: 6px 16px; }

@media (max-width: 1080px) {
  .guide { grid-template-columns: 340px minmax(0, 1fr); }
  .explorer-grid { grid-template-columns: minmax(0, 1fr); }
  .methods-grid { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 860px) {
  .container { padding: 0 16px; }
  [id] { scroll-margin-top: 12px; }
  #bench-summary { scroll-margin-top: 130px; }
  .narrow-only { display: inline; }
  .control.table-sort { display: grid; padding: 10px 12px; border-bottom: 1px solid var(--line); }
  .table-sort .select-input { width: 100%; }
  .topbar { position: static; }
  .topbar-inner { flex-wrap: wrap; height: auto; padding-top: 8px; padding-bottom: 6px; gap: 4px 12px; }
  .topnav { order: 3; flex-basis: 100%; overflow-x: auto; margin: 0 -4px; scrollbar-width: none; }
  .topnav::-webkit-scrollbar { display: none; }
  .topnav a { padding: 4px 8px; font-size: 13.5px; }
  .hero { padding: 10px 0 24px; }
  .hero h1 { font-size: 25px; }
  .lede { font-size: 14.5px; margin-top: 4px; }
  .wide-only { display: none; }
  .guide { display: block; margin-top: 10px; }
  .guide-fill { display: none; }
  .job { display: block; }
  .job-tab { width: 100%; position: relative; gap: 0; padding: 6px 32px 6px 13px; border-right: 0; background: var(--surface); }
  .job-tab::after { content: ""; position: absolute; right: 13px; top: 50%; width: 8px; height: 8px; margin-top: -6px; border-right: 2px solid var(--muted); border-bottom: 2px solid var(--muted); transform: rotate(45deg); }
  .job.is-open .job-tab::after { transform: rotate(-135deg); margin-top: -2px; }
  .job:last-of-type .job-tab { border-bottom: 0; }
  .job.is-active .job-tab { border-left-color: transparent; }
  .job.is-active .job-pick { color: var(--ink); }
  .job.is-open .job-tab { border-left-color: var(--accent); background: var(--accent-soft); }
  .job.is-active .job-panel { display: none; }
  .job.is-open .job-panel { display: block; padding: 14px 14px 16px; border-bottom: 1px solid var(--line); }
  .panel-job { display: none; }
  .panel-pick { font-size: 18px; }
  .stat-row { grid-template-columns: minmax(0, 1fr); gap: 6px; }
  .stat { display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: 10px; align-items: baseline; padding: 8px 10px; }
  .stat-value { font-size: 19px; grid-row: 1; grid-column: 2; margin: 0; }
  .stat-detail { grid-column: 1 / -1; }
  .detail-stats .stat { display: block; }
  .detail-stats .stat-value { margin-top: 2px; }
  .panel-cols { grid-template-columns: minmax(0, 1fr); }
  .job-name { font-size: 12px; line-height: 1.3; }
  .job-pick { font-size: 15.5px; line-height: 1.25; }
  .job-glance { font-size: 12.5px; line-height: 1.35; }
  .job-limit { font-size: 11.5px; line-height: 1.35; }
  .panel-head { display: block; }
  .panel-head .panel-actions { margin-top: 8px; }
  .panel-actions .btn { flex: 1 1 0; padding: 7px 8px; font-size: 13px; white-space: nowrap; }
  .section { padding: 30px 0; }
  .section-head h2 { font-size: 22px; }
  .control, #bench-select { width: 100%; min-width: 0; }
  #bench-select { font-size: 14px; padding: 0 8px; }
  .memory-guide-cols { grid-template-columns: minmax(0, 1fr); }
  .study-grid, .recipe-grid, .principle-list, .report-list { grid-template-columns: minmax(0, 1fr); }
  .chart-card { padding: 10px 8px 8px; }
  .rows-table thead { display: none; }
  .rows-table, .rows-table tbody, .rows-table tr, .rows-table td { display: block; width: 100%; }
  .rows-table tr { padding: 10px 12px; border-bottom: 1px solid var(--line); }
  .rows-table tbody tr:last-child { border-bottom: 0; }
  .rows-table td { padding: 2px 0; border: 0; display: grid; grid-template-columns: 118px minmax(0, 1fr); gap: 8px; }
  .rows-table td::before { content: attr(data-label); font-size: 12.5px; color: var(--muted); }
  .rows-table td.cell-setup { display: block; min-width: 0; padding-bottom: 4px; }
  .rows-table td.cell-setup::before { content: none; }
  .num { white-space: normal; }
  .num .range { display: inline; margin-left: 4px; }
  .cell-verdict { min-width: 0; max-width: none; }
}
@media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } }
`;
