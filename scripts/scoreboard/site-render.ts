// Renders the static site files (index.html, styles.css, app.js) for build-site.ts.
//
// The decision guide, study cards, harness principles, recipes and methods are written into index.html at build
// time so the answer is on screen before any script runs; app.js adds the job selector, the comparison chart and
// table (from data.json), copy buttons, the report browser and the theme switch.
import type { SiteBenchmark, SiteData, SiteRecipe } from './build-site.ts';
import { APP_JS } from './site-app.ts';
import { fmtPct } from './site-guide.ts';
import { STYLES_CSS } from './site-styles.ts';

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const REPO = 'https://github.com/garrytan/g-harness-evals';
const blob = (data: SiteData, path: string): string => data.repo_blob_base + path;
const ext = 'target="_blank" rel="noopener noreferrer"';
const compareHref = (benchId: string, rowId?: string | null): string =>
  `#compare=${encodeURIComponent(benchId)}${rowId ? `&row=${encodeURIComponent(rowId)}` : ''}`;

function passRateGlossary(data: SiteData): string {
  const fold = data.benchmarks.find((b) => b.id === 'context-folding-2026-12');
  const foldEx = fold?.rows
    .filter((r) => typeof r.vs_baseline?.paired_rate === 'number' && fmtPct(r.pass_rate) !== fmtPct(r.vs_baseline.paired_rate))
    .sort((a, c) => Math.abs(c.pass_rate - c.vs_baseline!.paired_rate!) - Math.abs(a.pass_rate - a.vs_baseline!.paired_rate!))[0];
  const ret = data.benchmarks.find((b) => b.id === 'return-to-project-2026-12');
  const retTasks = ret?.design.tasks;
  const retEx = (typeof retTasks === 'number' && retTasks > 0
    ? ret?.rows.find((r) => r.scored % retTasks !== 0)
    : undefined) ?? ret?.rows[0];
  const foldText = foldEx
    ? ` (for example, ${fmtPct(foldEx.pass_rate)} pooled from ${foldEx.passes} of ${foldEx.scored} tries on the chart versus ${fmtPct(foldEx.vs_baseline!.paired_rate!)} per-task mean on the card)`
    : '';
  const retSetup = retEx
    ? retEx.setup.replace(/^gbrain .*/, 'gbrain').replace(/^Plain notes.*/, 'plain notes').replace(/^gstack .*/, 'gstack')
    : '';
  const retText = retEx
    ? ` (for example, ${fmtPct(retEx.pass_rate)} from ${retEx.passes} of ${retEx.scored} tries on ${retEx.harness} (${retSetup}), while its return score and paired differences remain per-task means)`
    : ' (while its return score and paired differences remain per-task means)';
  return `On scoreboard tables and paired comparisons, each task's share of passing tries, averaged over tasks (per-task mean). A try is one attempt at one task, and a pass means the grader confirmed the task was solved. Two tables pool solved tries across all scored tries instead: context folding${foldText} and returning to a project's full-pass rate${retText}. When a few tries are missing, pooled rates and per-task means differ slightly.`;
}

const listOf = (xs: string[]): string => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/** Disclosure lines for the page, leaving out a line whose whole text is repeated inside a longer one. */
function disclosureItems(lines: string[]): string[] {
  const clean = lines.map((d) => d.replace(/^Disclosure:\s*/, ''));
  return clean.filter((d, i) => !clean.some((o, j) => j !== i && o.length > d.length && o.includes(d)));
}

function renderGuide(data: SiteData): string {
  const byId = new Map(data.benchmarks.map((b) => [b.id, b]));
  return data.decisions
    .map((d, i) => {
      const b = byId.get(d.benchmark_id) as SiteBenchmark;
      const alts = d.alternatives
        .map((a) => {
          const skip = a.when === 'Skip';
          const use = a.row_id
            ? `<a class="alt-use" href="${esc(compareHref(d.benchmark_id, a.row_id))}" data-jump="${esc(d.benchmark_id)}" data-row="${esc(a.row_id)}">${esc(a.use)}</a>`
            : `<span class="alt-use">${esc(a.use)}</span>`;
          return `<li class="${skip ? 'alt-skip' : 'alt'}"><span class="alt-when">${esc(a.when)}</span>${use}<span class="alt-num">${esc(a.numbers)}</span></li>`;
        })
        .join('\n              ');
      return `        <article class="job${i === 0 ? ' is-active' : ''}" data-job="${esc(d.id)}">
          <button type="button" class="job-tab" id="tab-${esc(d.id)}" aria-controls="panel-${esc(d.id)}" aria-expanded="${i === 0 ? 'true' : 'false'}">
            <span class="job-name">${esc(d.job)}</span>
            <span class="job-pick">${esc(d.headline)}</span>
            <span class="job-glance">${esc(d.glance)}</span>
            <span class="job-limit">${esc(d.limit)}</span>
          </button>
          <div class="job-panel" id="panel-${esc(d.id)}" role="region" aria-labelledby="tab-${esc(d.id)}">
            <p class="panel-job">${esc(d.job)}: ${esc(d.job_hint.charAt(0).toLowerCase() + d.job_hint.slice(1))}</p>
            <div class="panel-head">
              <h2 class="panel-pick">${d.kind === 'setup' ? `Use ${esc(d.pick)}` : esc(d.headline)}</h2>
              <div class="panel-actions">
                <a class="btn btn-primary" href="${esc(compareHref(d.benchmark_id, d.row_id))}" data-jump="${esc(d.benchmark_id)}" data-row="${esc(d.row_id)}">Compare all ${b.rows.length} setups</a>
                <a class="btn" href="${esc(blob(data, d.report))}" ${ext}>Full report</a>
              </div>
            </div>
            ${d.pick_note ? `<p class="panel-note">${esc(d.pick_note.charAt(0).toUpperCase() + d.pick_note.slice(1))}.</p>` : ''}
            <dl class="stat-row">
              ${d.stats.map((s) => `<div class="stat"><dt>${esc(s.label)}</dt><dd class="stat-value">${esc(s.value)}</dd><dd class="stat-detail">${esc(s.detail)}${d.correction && /published correction/.test(s.detail) ? `. <a href="${esc(blob(data, d.correction.path))}" ${ext}>${esc(d.correction.label)}</a>` : ''}</dd></div>`).join('\n              ')}
            </dl>
            <div class="panel-block">
              <h3>Why</h3>
              <p>${esc(d.why)}</p>
            </div>
            <div class="panel-cols">
              <div class="panel-block">
                <h3>Choose something else when</h3>
                <ul class="alt-list">
              ${alts}
                </ul>
              </div>
              <div class="panel-block">
                <h3>Watch out</h3>
                <ul class="watch-list">
                  ${d.watch_out.map((w) => `<li>${esc(w)}</li>`).join('\n                  ')}
                </ul>
              </div>
            </div>
            <p class="panel-meta"><strong>Tested:</strong> ${esc(d.tested)}. <strong>How this pick is chosen:</strong> ${esc(d.rule)}${d.disclosure || d.also_disclosed.length ? ` <strong>Conflict of interest:</strong>${d.disclosure ? ` ${esc(d.disclosure)}` : ''}${d.also_disclosed.length ? ` The authors' <a href="#conflicts">disclosed ties</a> ${d.disclosure ? 'also ' : ''}cover ${esc(listOf(d.also_disclosed))}, named on this card.` : ''}` : ''}</p>
          </div>
        </article>`;
    })
    .join('\n');
}

function renderMemoryGuide(data: SiteData): string {
  const g = data.memory_guide;
  const list = (items: typeof g.file): string =>
    items
      .map(
        (i) =>
          `<li><strong>${esc(i.when)}</strong> ${esc(i.found)} ${
            i.benchmark_id ? `<a href="${esc(compareHref(i.benchmark_id))}" data-jump="${esc(i.benchmark_id)}">${esc(i.source)}</a>` : `<a href="${esc(i.url)}" ${ext}>${esc(i.source)}</a>`
          }</li>`,
      )
      .join('\n                ');
  return `<section class="memory-guide" id="memory-guide" aria-labelledby="memory-guide-title" hidden>
            <h3 id="memory-guide-title">${esc(g.title)}</h3>
            <div class="memory-guide-cols">
              <div>
                <h4>A file is enough when</h4>
                <ul>
                ${list(g.file)}
                </ul>
              </div>
              <div>
                <h4>Try gbrain when</h4>
                <ul>
                ${list(g.gbrain)}
                </ul>
              </div>
            </div>
            <p class="memory-guide-foot">${esc(g.foot)}</p>
          </section>`;
}

function renderStudyCards(data: SiteData): string {
  return data.benchmarks
    .map((b) => {
      const job = data.decisions.find((d) => d.benchmark_id === b.id);
      return `        <article class="study-card" id="study-${esc(b.id)}">
          <p class="study-name">${esc(b.plain.name)}</p>
          <h3>${esc(b.plain.question)}</h3>
          <p class="study-answer">${esc(b.plain.answer)}</p>
          <p class="study-how">${esc(b.plain.how)} ${esc(b.plain.settings)}.</p>
          ${b.plain.limits.length ? `<p class="study-limit"><strong>Limit:</strong> ${esc(b.plain.limits[0]!)}</p>` : ''}
          <div class="card-actions">
            <a class="btn btn-small" href="${esc(compareHref(b.id, job?.row_id))}" data-jump="${esc(b.id)}"${job ? ` data-row="${esc(job.row_id)}"` : ''}>See the chart and table</a>
            <a class="btn btn-small" href="${esc(blob(data, b.report))}" ${ext}>Full report</a>
          </div>
        </article>`;
    })
    .join('\n');
}

function renderPrinciples(data: SiteData): string {
  const doc = blob(data, 'docs/harness-anatomy/ideal-harness.md');
  return data.principles
    .map(
      (p) => `          <li class="principle">
            <span class="principle-n">${p.n}</span>
            <div>
              <h3>${esc(p.plain)}</h3>
              <p>${esc(p.plain_why)} <a href="${esc(doc)}#${esc(p.anchor)}" ${ext} title="${esc(p.title)}">See the evidence</a></p>
            </div>
          </li>`,
    )
    .join('\n');
}

function renderRecipe(data: SiteData, r: SiteRecipe): string {
  const snippet = (label: string, code: string, key: string): string => `            <details class="snippet">
              <summary>${esc(label)}</summary>
              <div class="snippet-body">
                <button type="button" class="btn btn-small copy-btn" data-copy="${esc(key)}">Copy</button>
                <pre><code id="${esc(key)}">${esc(code)}</code></pre>
              </div>
            </details>`;
  return `          <article class="recipe-card" id="recipe-${esc(r.slug)}">
            <h3>${esc(r.title)}</h3>
            <p class="recipe-when"><strong>Use it for:</strong> ${esc(r.when_to_use)}</p>
            <ul class="result-list">
              ${r.results.map((x) => `<li><span class="result-value">${esc(x.value)}</span><span class="result-outcome">${esc(x.outcome)} <a href="${esc(blob(data, x.source))}" ${ext}>source</a></span></li>`).join('\n              ')}
            </ul>
            <p class="recipe-caveat"><strong>Watch out:</strong> ${esc(r.caveat_plain)}</p>
${snippet(r.snippet_label, r.snippet, `snip-${r.slug}`)}
${r.alt_snippet && r.alt_snippet_label ? snippet(r.alt_snippet_label, r.alt_snippet, `snip-${r.slug}-alt`) : ''}
            <div class="card-actions">
              <a class="btn btn-small" href="${esc(blob(data, r.recipe_path))}" ${ext}>Full recipe</a>
            </div>
          </article>`;
}

export function renderIndexHtml(data: SiteData): string {
  const { stats } = data;
  const tested = [...new Set(data.benchmarks.map((b) => b.design.tested))];
  const span = tested.length > 1 ? `${tested[0]} to ${tested[tested.length - 1]}` : tested[0];
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Which AI model and agent harness should you use? Measured picks from harness-evals</title>
  <meta name="description" content="Measured picks for ${data.decisions.length} engineering jobs: which AI model and agent harness to use, why, and what to watch out for. Every number compiles from committed benchmark results." />
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='7' fill='%2314161a'/%3E%3Cpath d='M7 23 L13 15 L19 17 L25 9' fill='none' stroke='%2334d399' stroke-width='2.8' stroke-linecap='round' stroke-linejoin='round'/%3E%3Ccircle cx='25' cy='9' r='2.6' fill='%2334d399'/%3E%3C/svg%3E" />
  <script>
    (function () {
      var saved = null;
      try { saved = localStorage.getItem('he-theme'); } catch (e) {}
      var pref = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      document.documentElement.setAttribute('data-theme', saved || pref);
    })();
  </script>
  <link rel="stylesheet" href="./styles.css" />
</head>
<body>
  <header class="topbar">
    <div class="container topbar-inner">
      <a href="#top" class="brand"><span class="brand-mark" aria-hidden="true"></span>harness-evals</a>
      <nav class="topnav" aria-label="Sections">
        <a href="#picks">Picks</a>
        <a href="#compare">Compare</a>
        <a href="#studies">Tests</a>
        <a href="#patterns">Great harness</a>
        <a href="#methods">Methods</a>
      </nav>
      <div class="topbar-tools">
        <a class="repo-link" href="${REPO}" ${ext}>GitHub</a>
        <button type="button" id="theme-toggle" class="icon-btn" aria-label="Switch between light and dark theme"><span id="theme-icon" aria-hidden="true"></span></button>
      </div>
    </div>
  </header>

  <main id="top">
    <section class="hero" id="picks">
      <div class="container">
        <h1>Which AI model and agent harness should you use?</h1>
        <p class="lede">Measured picks for ${data.decisions.length} engineering jobs. <span class="wide-only">A harness is the program that runs the model: Claude Code, Codex, Pi and others.</span></p>
        <div class="guide" id="guide">
${renderGuide(data)}
          <div class="guide-fill" aria-hidden="true"></div>
        </div>
        <p class="guide-foot"><span class="narrow-only">A harness is the program that runs the model: Claude Code, Codex, Pi and others. </span>Each pick comes from one test and is chosen by a stated rule, not by hand. Numbers from different tests cannot be compared with each other. Tested ${esc(span ?? '')}. The authors have ties to some of these tools: <a href="#conflicts">conflicts of interest</a>.</p>
      </div>
    </section>

    <section class="section" id="compare">
      <div class="container">
        <div class="section-head">
          <h2>Compare every setup we measured</h2>
          <p>A setup is one model in one harness. Up and to the left is better: more tasks solved, for less money. Pick a test, then a point or a row.</p>
        </div>
        <div class="explorer">
          <div class="explorer-controls">
            <label class="control">
              <span class="control-label">Test</span>
              <select id="bench-select" class="select-input" aria-label="Choose a test">
                ${data.benchmarks.map((b) => `<option value="${esc(b.id)}"${b.id === (data.decisions[0]?.benchmark_id ?? data.benchmarks[0]?.id) ? ' selected' : ''}>${esc(b.plain.name)}</option>`).join('\n                ')}
              </select>
            </label>
            <label class="control" id="model-control">
              <span class="control-label">Model</span>
              <select id="model-filter" class="select-input" aria-label="Show one model"></select>
            </label>
            <label class="check"><input type="checkbox" id="toggle-ci" /> <span>Show 95% ranges on every point</span></label>
          </div>
          ${renderMemoryGuide(data)}
          <div class="explorer-summary" id="bench-summary" aria-live="polite"></div>
          <div class="explorer-grid">
            <figure class="chart-card">
              <div id="chart-legend" class="chart-legend"></div>
              <div id="chart-wrap" class="chart-wrap">
                <svg id="chart" role="img" aria-label="Cost against pass rate for every setup in the selected test"></svg>
                <div id="chart-tip" class="chart-tip" role="status" hidden></div>
              </div>
              <figcaption id="chart-caption" class="chart-caption"></figcaption>
            </figure>
            <aside class="detail-card" id="detail" aria-live="polite"></aside>
          </div>
          <div class="table-card">
            <div class="table-scroll">
              <label class="control table-sort">
                <span class="control-label">Sort rows by</span>
                <select id="sort-select" class="select-input" aria-label="Sort rows by"></select>
              </label>
              <table id="rows-table" class="rows-table">
                <thead><tr id="rows-head"></tr></thead>
                <tbody id="rows-body"></tbody>
              </table>
            </div>
            <p class="table-note" id="table-note"></p>
          </div>
          <details class="fine-print" id="fine-print">
            <summary id="fine-print-summary">Statistics and caveats for this test, exact wording</summary>
            <div id="fine-print-body" class="fine-print-body"></div>
          </details>
        </div>
      </div>
    </section>

    <section class="section section-alt" id="studies">
      <div class="container">
        <div class="section-head">
          <h2>The ${stats.benchmark_count} tests in plain English</h2>
          <p>Each card is one test: the question, the answer with its numbers, how it ran, and its biggest limit.</p>
        </div>
        <div class="study-grid">
${renderStudyCards(data)}
        </div>
      </div>
    </section>

    <section class="section" id="patterns">
      <div class="container">
        <div class="section-head">
          <h2>What makes a great harness</h2>
          <p>${data.principles.length} design rules that held up across these tests, then ${stats.recipe_count} setups you can copy. Each links to the measurements behind it.</p>
        </div>
        <ol class="principle-list">
${renderPrinciples(data)}
        </ol>
        <h3 class="sub-head">Setups to copy</h3>
        <div class="recipe-grid">
${data.recipes.map((r) => renderRecipe(data, r)).join('\n')}
        </div>
      </div>
    </section>

    <section class="section section-alt" id="methods">
      <div class="container">
        <div class="section-head">
          <h2>Methods and receipts</h2>
          <p>How the tests run, how to read the numbers, who has a stake in which tool, and every report.</p>
        </div>
        <div class="methods-grid">
          <div>
            <h3>How we test</h3>
            <ul class="plain-list">
              <li><strong>Same work for everyone.</strong> Every harness gets the same tasks, the same opening prompt and the same graders. In harness comparisons the model is held fixed.</li>
              <li><strong>Graded on what happened.</strong> We check the files, tests and logs the agent left behind, never its own claim that it finished.</li>
              <li><strong>Plain installs.</strong> Unless a row says otherwise, each harness runs as it ships, with no add-ons.</li>
              <li><strong>Rules set before the run.</strong> The comparisons and pass marks are written down and committed before the first counted try.</li>
              <li><strong>Costs at list price.</strong> Every model call goes through one metering proxy, so cost per solved task is measured the same way for every setup.</li>
            </ul>
          </div>
          <div>
            <h3>How to read the numbers</h3>
            <dl class="glossary">
              <div><dt>Pass rate</dt><dd>${esc(passRateGlossary(data))}</dd></div>
              <div><dt>95% range</dt><dd>Given how many tasks ran, the true value is very likely inside this range. To compare two setups, read the verdict, which tests their difference on the same tasks. Two ranges that overlap do not settle it either way.</dd></div>
              <div><dt>Cost per solved task</dt><dd>What a setup spent at list price, failed tries included, divided by the tries that passed. A test's notes say when some spend is left out, such as runs replaced after an outage.</dd></div>
              <div><dt>Lowest cost per solve</dt><dd>Shown on every harness whose pass rate is not clearly behind the best on its model and that no other harness on the same model clearly undercuts on paired cost per solved task. Several harnesses can share it ("shared"), so it does not always mean the single lowest point estimate. Formal harness ranks live in the <a href="${esc(blob(data, 'README.md'))}#harness-rankings" ${ext}>README harness rankings</a>.</dd></div>
              <div><dt>Too close to call</dt><dd>The test could not show a difference. That is not proof the setups are equal.</dd></div>
              <div><dt>Cheapest-at-each-pass-rate line</dt><dd>The dashed line on the chart joins setups that no other setup beats on both cost and pass rate. It uses the plotted values only and ignores the ranges.</dd></div>
            </dl>
          </div>
          <div>
            <h3>Names used on this page</h3>
            <dl class="glossary">
              <div><dt>Harness</dt><dd>The program around the model: its system prompt, tools and memory. Claude Code, Codex, Gemini CLI, Pi, OpenClaw, Hermes Agent and QM are harnesses.</dd></div>
              <div><dt>QM and QM (Pi loop)</dt><dd>QM is a harness from Y Combinator. "QM (Pi loop)" is QM running with Pi as its inner engine.</dd></div>
              <div><dt>gstack and gbrain</dt><dd>gstack is a set of workflow skills for coding agents, such as /review. gbrain is shared agent memory. Both are add-ons tested on top of a harness.</dd></div>
              <div><dt>particle-1</dt><dd>A model made by Particle.</dd></div>
              <div><dt>Terminal-Bench 2.1</dt><dd>A public benchmark of coding tasks done at a command line.</dd></div>
              <div><dt>Sealed tasks</dt><dd>Tasks kept hidden until the counted run, so nobody could tune a setup to them.</dd></div>
              <div><dt>Memory check</dt><dd>In the week of team chat, a question about something said in an earlier, different conversation. It passes only if the answer is right and the original message was no longer readable.</dd></div>
              <div><dt>Return score</dt><dd>In the returning-to-a-repo test, the share of three memory checks passed (failed approach avoided, decision followed, promise kept), counted only when the bug is also fixed.</dd></div>
            </dl>
          </div>
          <div id="conflicts">
            <h3>Conflicts of interest</h3>
            <p>Weigh gstack, gbrain, QM, Hermes, OpenAI, OpenClaw, and Particle rows with these disclosures in mind.</p>
            <ul class="plain-list" id="disclosures-list">
              ${disclosureItems(data.disclosures).map((d) => `<li>${esc(d)}</li>`).join('\n              ')}
            </ul>
          </div>
        </div>
        <details class="reports" id="reports">
          <summary>Browse all ${stats.published_studies_count} published reports</summary>
          <div class="reports-body">
            <div class="reports-controls">
              <input type="search" id="report-search" class="text-input" placeholder="Search reports" aria-label="Search reports" />
              <select id="report-outcome" class="select-input" aria-label="Filter reports by outcome">
                <option value="all">Any outcome</option>
                <option value="KEEP">Verdict: keep</option>
                <option value="CUT-CANDIDATE">Verdict: candidate to cut</option>
                <option value="FIX-METHOD">Verdict: fix the test</option>
                <option value="INCONCLUSIVE">Verdict: inconclusive</option>
                <option value="none">No single verdict</option>
              </select>
              <span id="report-count" class="reports-count"></span>
            </div>
            <div id="report-list" class="report-list"></div>
          </div>
        </details>
      </div>
    </section>
  </main>

  <footer class="footer">
    <div class="container footer-inner">
      <span>Built from committed results by <code>scripts/scoreboard/build-site.ts</code>. No server, no tracking.</span>
      <span class="footer-links">
        <a href="${esc(blob(data, 'docs/scoreboard.md'))}" ${ext}>Full scoreboard tables</a>
        <a href="${esc(blob(data, 'docs/harness-anatomy/README.md'))}" ${ext}>Harness teardowns</a>
        <a href="${esc(blob(data, 'docs/methodology.md'))}" ${ext}>Methodology</a>
        <a href="${REPO}" ${ext}>GitHub</a>
      </span>
    </div>
  </footer>

  <script src="./app.js" defer></script>
</body>
</html>
`;
}

export function renderStylesCss(): string {
  return STYLES_CSS;
}

export function renderAppJs(): string {
  return APP_JS;
}
