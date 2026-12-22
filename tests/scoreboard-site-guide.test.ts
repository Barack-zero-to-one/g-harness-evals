// Tests for the decision guide on the static site (scripts/scoreboard/site-guide.ts and the picks, plain-English
// verdicts, and recipe results it writes into docs/site/data.json and docs/site/index.html).
//
// Value: protects=every pick on the site's first screen is the setup its stated rule selects from the committed
// benchmark rows, every figure in a pick traces to those rows or the benchmark's own notes, recipe figures appear in
// the report they cite, figures parsed out of a benchmark note match the report or correction table they summarise,
// a detection limit is never worded as a tie rule, displayed pass rates round the same way as the repository
// scoreboard, and text shown by default carries no research shorthand; fails_when=a pick is edited by hand or its
// rule drifts from the rows, a number is typed into guide text without a source, a recipe figure no longer matches
// its report, a note's list of costs or times falls out of step with its table, a pass rate is rounded twice, or
// shorthand such as "arm" or "cell" reaches default-visible text; why_new=first decision guide on
// the site; seam=buildSiteData on the real repository tree; no_claim=that a pick is the right choice for a reader's
// own workload, or anything about visual layout.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { advisory } from '../scripts/ci/warn.ts';
import { buildAll } from '../scripts/scoreboard/build.ts';
import { buildSiteData, buildSiteFiles, type SiteBenchmark, type SiteBenchmarkRow } from '../scripts/scoreboard/build-site.ts';
import { benchmarkPlain, buildDecisions, findJargon, fmtPct, fmtPts, fmtTime, fmtTimes, fmtUsd, plainify } from '../scripts/scoreboard/site-guide.ts';
import { APP_JS } from '../scripts/scoreboard/site-app.ts';
import { renderAppJs, renderIndexHtml, renderStylesCss } from '../scripts/scoreboard/site-render.ts';
import { STYLES_CSS } from '../scripts/scoreboard/site-styles.ts';

const ROOT = resolve(import.meta.dir, '..');
const data = buildSiteData(ROOT);
const files = buildSiteFiles(ROOT);
const bench = (id: string): SiteBenchmark => data.benchmarks.find((b) => b.id === id)!;
const decision = (id: string) => data.decisions.find((d) => d.id === id)!;
const priced = (rows: SiteBenchmarkRow[]) => rows.filter((r) => typeof r.usd_per_solved === 'number');
const cheapest = (rows: SiteBenchmarkRow[]) => priced(rows).reduce((a, r) => (r.usd_per_solved! < a.usd_per_solved! ? r : a));
const best = (rows: SiteBenchmarkRow[]) => rows.reduce((a, r) => (r.pass_rate > a.pass_rate ? r : a));

describe('site decision guide', () => {
  test('each pick is the row its stated rule selects', () => {
    expect(data.decisions.map((d) => d.id)).toEqual([
      'daily-coding', 'lowest-cost', 'gemini-neon', 'code-review', 'team-chat', 'long-sessions', 'return-to-repo',
    ]);
    for (const d of data.decisions) {
      const b = bench(d.benchmark_id);
      expect(b).toBeDefined();
      const row = b.rows.find((r) => r.id === d.row_id)!;
      expect(row).toBeDefined();
      expect(d.pick).toBe(`${row.harness} + ${row.model === 'Opus 5.5' ? 'Claude Opus 5.5' : row.model}`);
      if (d.kind === 'setup') expect(d.headline).toBe(d.pick);
      else expect(d.pick_note).toContain(d.pick);
      expect(d.limit.length).toBeGreaterThan(10);
      advisory('scripts/scoreboard/site-guide.ts', 'A line on a decision card is longer than 70 characters', () => {
        expect([d.limit, d.glance].filter((s) => s.length > 70)).toEqual([]);
      });
      if (d.kind === 'technique') expect(d.glance).toContain(d.pick);
      expect(d.report).toBe(b.report);
      expect(d.rule.length).toBeGreaterThan(20);
      expect(d.watch_out.length).toBeGreaterThan(0);
      for (const a of d.alternatives) if (a.row_id) expect(b.rows.some((r) => r.id === a.row_id)).toBe(true);
    }

    const core = bench('frontier-harness-2026-11');
    expect(decision('daily-coding').row_id).toBe(best(core.rows.filter((r) => r.rank === 1)).id);

    const shootout = bench('frontier-shootout-2026-11-tb');
    const referenceRows = shootout.rows.filter((r) => r.model === 'Claude Opus 5.5');
    const keptUp = shootout.rows.filter((r) => r.model !== 'Claude Opus 5.5' && /^(within \d+ points of|ahead of) /.test(r.call));
    expect(referenceRows.length).toBeGreaterThan(0);
    expect(decision('lowest-cost').row_id).toBe(cheapest([...referenceRows, ...keptUp]).id);
    expect(decision('lowest-cost').why).toContain(`Cheapest of the ${priced(keptUp).length} setups on other models whose pass rate held up`);
    expect(decision('lowest-cost').why).toContain(`all ${priced(referenceRows).length} Claude Opus 5.5 setups`);

    const cheapReference = structuredClone(data.benchmarks);
    const refRow = cheapReference.find((b) => b.id === shootout.id)!.rows.find((r) => r.model === 'Claude Opus 5.5' && typeof r.usd_per_solved === 'number')!;
    refRow.usd_per_solved = 0.01;
    const rerun = buildDecisions(cheapReference, data.disclosures).find((d) => d.id === 'lowest-cost')!;
    expect(rerun.row_id).toBe(refRow.id);
    expect(rerun.glance).toContain('on the reference model');
    expect(rerun.why).not.toContain('all ');

    const neon = bench('gemini-neon-scoreboard-2026-12');
    expect(decision('gemini-neon').row_id).toBe(neon.rows.find((r) => r.rank === 1)!.id);
    expect(neon.rows.filter((r) => r.rank === 1).length).toBe(1);

    expect(decision('code-review').row_id).toBe(best(bench('review-proven-bugs-2026-12').rows).id);

    const team = bench('matrix-mu-2026-11');
    expect(decision('team-chat').row_id).toBe(best(team.rows.filter((r) => r.rank === 1)).id);

    const folding = bench('context-folding-2026-12');
    const shippable = folding.rows.filter((r) => !r.caveats.some((c) => /before shipping/.test(c)));
    expect(shippable.length).toBeLessThan(folding.rows.length);
    expect(decision('long-sessions').row_id).toBe(cheapest(shippable).id);

    const back = bench('return-to-project-2026-12');
    expect(decision('return-to-repo').row_id).toBe(best(back.rows).id);
  });

  test('every figure in a pick traces to its benchmark rows or the benchmark notes', () => {
    for (const d of data.decisions) {
      const b = bench(d.benchmark_id);
      const allowed = new Set<string>();
      const add = (v: string) => allowed.add(v.replace(/^\+/, ''));
      const pct = (v: number | null | undefined) => { if (typeof v === 'number') { add(fmtPct(v)); add(fmtPts(v)); add(fmtPts(v).replace(/^-/, '')); } };
      const usd = (v: number | null | undefined) => { if (typeof v === 'number') add(fmtUsd(v)); };
      const times = (v: number | null | undefined) => { if (typeof v === 'number') add(fmtTimes(v)); };
      for (const r of b.rows) {
        pct(r.pass_rate); pct(r.original_pass_rate); r.pass_ci95?.forEach(pct);
        usd(r.usd_per_solved); usd(r.usd_per_trial); r.usd_per_solved_ci95?.forEach(usd);
        add(String(r.passes)); add(String(r.scored)); add(String(r.scored - r.passes));
        if (r.wall_median_s !== null) { add(fmtTime(r.wall_median_s).split(' ')[0]!); add(String(Math.round(r.wall_median_s))); }
        times(r.vs_cheapest?.ratio); r.vs_cheapest?.ci95?.forEach(times);
        const v = r.vs_baseline;
        if (v) {
          pct(v.delta); v.ci95?.forEach(pct); times(v.cost_ratio); v.cost_ratio_ci95?.forEach(times);
          pct(v.paired_rate); pct(v.paired_baseline_rate);
        }
      }
      const pickRow = b.rows.find((r) => r.id === d.row_id)!;
      for (const r of b.rows) {
        add(Math.abs((pickRow.pass_rate - r.pass_rate) * 100).toFixed(1));
        if (r.usd_per_solved !== null && pickRow.usd_per_solved !== null) { times(r.usd_per_solved / pickRow.usd_per_solved); times(pickRow.usd_per_solved / r.usd_per_solved); }
        if (r.secondary_metric) { pct(r.secondary_metric.value); r.secondary_metric.ci95?.forEach(pct); }
        for (const other of data.benchmarks) {
          if (other.id === b.id) continue;
          for (const o of other.rows) if (o.harness === r.harness && o.model === r.model) { pct(o.pass_rate); usd(o.usd_per_solved); add(String(new Set(other.rows.map((x) => x.model)).size)); }
        }
      }
      const notes = [b.lead, b.title, ...b.caveats, ...b.rows.flatMap((r) => [r.call, r.model, r.setup]), JSON.stringify(b.design), String(b.rows.length),
        String(new Set(b.rows.map((r) => r.model)).size), String(new Set(b.rows.map((r) => r.harness)).size)].join(' ').replace(/,(?=\d{3})/g, '');
      const text = [d.glance, d.limit, d.pick_note ?? '', d.why, ...d.watch_out, ...d.stats.flatMap((s) => [s.value, s.detail]), ...d.alternatives.map((a) => a.numbers)].join(' ');
      const tokens = text.replace(/,(?=\d{3})/g, '').match(/\$?\d+(?:\.\d+)?[%x]?/g) ?? [];
      const stray = tokens.filter((t) => {
        if (allowed.has(t)) return false;
        if (t === '95%') return false;
        const bare = t.replace(/^\$/, '').replace(/[%x]$/, '');
        return !new RegExp(`(^|[^\\d.])${bare.replace('.', '\\.')}(?![\\d]|\\.\\d)`).test(notes);
      });
      expect({ decision: d.id, stray }).toEqual({ decision: d.id, stray: [] });
    }
  });

  test('displayed pass rates round the same way as the repository scoreboard', () => {
    const { tables } = buildAll(ROOT);
    let checked = 0;
    for (const t of tables) {
      const dst = data.benchmarks.find((b) => b.id === t.entry.run_id);
      if (!dst) continue;
      for (const sr of t.rows) {
        const dr = dst.rows.find((x) => x.id === sr.id);
        if (!dr) continue;
        const source = dr.cost_corrected && t.basis_pass_rate[sr.id] != null ? t.basis_pass_rate[sr.id]! : sr.pass_rate;
        expect(fmtPct(dr.pass_rate)).toBe(fmtPct(source));
        if (typeof dr.original_pass_rate === 'number') expect(fmtPct(dr.original_pass_rate)).toBe(fmtPct(sr.pass_rate));
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(50);
  });

  test('recipe result figures match exact metric identity and sign from committed receipts', () => {
    const readJson = <T>(rel: string): T => JSON.parse(readFileSync(join(ROOT, rel), 'utf8')) as T;
    const recipeBySlug = (slug: string) => data.recipes.find((r) => r.slug === slug)!;

    // 1. project-memory-notes: exact signed return-score deltas and CIs from custodian-aggregates.json
    const rtp = readJson<{ code_analysis: { secondary: Record<string, { mean_difference: number; ci: [number, number] }> } }>(
      'docs/benchmarks/2026-12-return-to-project/custodian-aggregates.json',
    );
    const rtpCodex = rtp.code_analysis.secondary['codex-sol-files - codex-sol-none']!;
    const rtpCc = rtp.code_analysis.secondary['cc-opus-files - cc-opus-none']!;
    expect(recipeBySlug('project-memory-notes').results.map((x) => x.value)).toEqual([
      `${fmtPts(rtpCodex.mean_difference)} points (95% range ${fmtPts(rtpCodex.ci[0])} to ${fmtPts(rtpCodex.ci[1])})`,
      `${fmtPts(rtpCc.mean_difference)} points (95% range ${fmtPts(rtpCc.ci[0])} to ${fmtPts(rtpCc.ci[1])})`,
    ]);

    // 2. owner-identity-card: OI-4 negated from B - G to G - B (+lift), Claude Code recall, Arm N false-owner, generic-label caveat
    const oi = readJson<{
      decisions: { claim: string; estimate: number; interval: [number, number] }[];
      owner_identity: {
        cells: { cell: string; owner_recall: { rate: number } }[];
        arms: { arm: string; false_owner: { num: number; den: number; rate: number; ci95: [number, number] } }[];
        hard_cases: { scope: string; hard_case: string; owner_recall: { rate: number | null } }[];
      };
    }>('docs/benchmarks/2026-12-06-owner-identity-b2/sealed-results/export.json');
    const oi4 = oi.decisions.find((d) => d.claim === 'OI-4')!;
    expect(oi4.estimate).toBeLessThan(0);
    const oiCcB = oi.owner_identity.cells.find((c) => c.cell === 'cc-opus-b')!.owner_recall.rate;
    const oiCcG = oi.owner_identity.cells.find((c) => c.cell === 'cc-opus-g')!.owner_recall.rate;
    const oiArmN = oi.owner_identity.arms.find((a) => a.arm === 'N')!.false_owner;
    const oiRecipe = recipeBySlug('owner-identity-card');
    expect(oiRecipe.results.map((x) => x.value)).toEqual([
      `${fmtPts(-oi4.estimate)} points (95% range ${fmtPts(-oi4.interval[1])} to ${fmtPts(-oi4.interval[0])})`,
      `${fmtPct(oiCcB)} to ${fmtPct(oiCcG)}`,
      `${(oiArmN.rate * 100).toFixed(2)}% (${oiArmN.num}/${oiArmN.den.toLocaleString('en-US')}; 95% range ${fmtPct(oiArmN.ci95[0])} to ${fmtPct(oiArmN.ci95[1])})`,
    ]);
    const genericRates = oi.owner_identity.hard_cases
      .filter((h) => h.hard_case === 'owner_under_generic_label' && (h.scope === 'G' || h.scope === 'N') && typeof h.owner_recall.rate === 'number')
      .map((h) => h.owner_recall.rate as number);
    expect(oiRecipe.caveat_plain).toContain(`${Math.min(...genericRates) === 0 ? '0%' : fmtPct(Math.min(...genericRates))} to ${fmtPct(Math.max(...genericRates))}`);

    // 3. context-folding: pooled spend ratio, signed pass delta (with negative lower bound), and GPT-6.2 Sol api cost ratio
    const fold = readJson<{
      fold_vs_plain: { pooled: { spend: { ratio: number; ci95: [number, number] }; pass: { delta: number; ci95: [number, number] } } };
      api_vs_plain: Record<string, { cost_per_solve: { ratio: number; ci95: [number, number] } }>;
    }>('docs/benchmarks/2026-11-30-context-folding/results/analysis/analysis.json');
    const foldSpend = fold.fold_vs_plain.pooled.spend;
    const foldPass = fold.fold_vs_plain.pooled.pass;
    const foldApiSol = fold.api_vs_plain['openai:gpt-6.2-sol']!.cost_per_solve;
    expect(recipeBySlug('context-folding').results.map((x) => x.value)).toEqual([
      `${fmtTimes(foldSpend.ratio)} (95% range ${foldSpend.ci95[0].toFixed(2)} to ${foldSpend.ci95[1].toFixed(2)})`,
      `${fmtPts(foldPass.delta)} points (95% range ${fmtPts(foldPass.ci95[0])} to ${fmtPts(foldPass.ci95[1])})`,
      `${fmtTimes(foldApiSol.ratio)} (95% range ${foldApiSol.ci95[0].toFixed(2)} to ${foldApiSol.ci95[1].toFixed(2)})`,
    ]);

    // 4. rule-placement-and-hooks: H10 turn counts & overhead, shared-brain-access exposure, review-proven-bugs H1 told
    const h10 = readJson<{ cells: { cell: string; followed: { k: number; n: number }; cost: { per_trial: number } }[] }>(
      'docs/benchmarks/2026-11-20-h10-rule-placement-rerun/results/instruction-followed-h10.json',
    );
    const cell = (id: string) => h10.cells.find((c) => c.cell === id)!;
    const sb = readJson<{
      comparisons: { block: string; measure: string; a: string; b: string; scope: string; rate_a: number; fix_arm_exposure: { k: number; n: number } }[];
    }>('docs/benchmarks/2026-11-21-shared-brain-access/results/shared-brain-access.json');
    const sbBots = sb.comparisons.find((c) => c.block === 'bots' && c.measure === 'exposure' && c.a === 'open' && c.b === 'labelled' && c.scope === 'pooled')!;
    const sbInst = sb.comparisons.find((c) => c.block === 'installer' && c.measure === 'exposure' && c.a === 'open' && c.b === 'labelled' && c.scope === 'pooled')!;
    const rev = readJson<{ cells: { cell: string; told?: { any: { rate: { variant: number; reference: number }; delta: number; ci95: [number, number] } } }[] }>(
      'docs/benchmarks/2026-12-review-proven-bugs/results/analysis/analysis.json',
    );
    const revH1 = rev.cells.find((c) => c.cell === 'H1')!.told!.any;
    const hookRec = recipeBySlug('rule-placement-and-hooks');
    const ccHook = cell('claude-code-opus-gbrain-route-hook-mu-v031-dev');
    const ccSys = cell('claude-code-opus-gbrain-route-system-mu-v031-dev');
    const ccTool = cell('claude-code-opus-gbrain-route-tool-mu-v031-dev');
    expect(hookRec.results.map((x) => x.value)).toEqual([
      '30 of 30 turns each (0 to 4 of 30 with no rule)',
      `${ccHook.followed.k} of ${ccHook.followed.n} with the per-turn hook, ${ccSys.followed.k} of ${ccSys.followed.n} in the system prompt (${ccTool.followed.k} of ${ccTool.followed.n} with no rule)`,
      `${sbBots.fix_arm_exposure.k} of ${sbBots.fix_arm_exposure.n} on team bots and ${sbInst.fix_arm_exposure.k} of ${sbInst.fix_arm_exposure.n} on coding harnesses (${fmtPct(sbBots.rate_a)} of paired tries on team bots with an open shared memory, whether or not the bot repeated the page)`,
      `${fmtPts(revH1.delta)} points (95% range ${fmtPts(revH1.ci95[0])} to ${fmtPts(revH1.ci95[1])}), ${fmtPct(revH1.rate.variant)} against ${fmtPct(revH1.rate.reference)}`,
    ]);

    // Every recipe result also matches its cited report with direction and sign intact (not bare unsigned substrings)
    let checked = 0;
    for (const r of data.recipes) {
      expect(r.results.length).toBeGreaterThan(0);
      for (const res of r.results) {
        const src = readFileSync(join(ROOT, res.source), 'utf8').replace(/,(?=\d{3})/g, '');
        const signedTokens = res.value.replace(/,(?=\d{3})/g, '').match(/[+-]\d+(?:\.\d+)?/g) ?? [];
        for (const st of signedTokens) {
          // OI-4 prose writes "lifts owner recall by 9.9 percentage points (95% range +6.0 to +13.7 points; OI-4 B minus G = -9.9"
          const oiLiftPhrase = r.slug === 'owner-identity-card' && st === '+9.9'
            && src.includes('lifts owner recall by 9.9 percentage points')
            && src.includes('OI-4 B minus G = -9.9');
          expect({ recipe: r.slug, value: res.value, token: st, found: oiLiftPhrase || src.includes(st) }).toEqual({
            recipe: r.slug,
            value: res.value,
            token: st,
            found: true,
          });
        }
        checked++;
      }
    }
    expect(checked).toBe(12);
  });

  test('figures parsed from benchmark notes match the tables they summarise', () => {
    const neon = bench('gemini-neon-scoreboard-2026-12');
    const report = readFileSync(join(ROOT, neon.report), 'utf8');
    const pick = decision('gemini-neon');
    const billedLine = pick.watch_out.find((w) => /upper bound, not Google's bill/.test(w))!;
    expect(billedLine).toBeDefined();
    const billed = new Map<string, number>();
    for (const r of neon.rows) {
      const line = report.split('\n').find((l) => l.startsWith(`| ${r.harness} (`))!;
      expect(line).toBeDefined();
      const cells = line.split('|').map((c) => c.trim());
      const merged = /^\$[\d.]+ \/ (\$[\d.]+)$/.exec(cells.find((c) => /^\$[\d.]+ \/ \$[\d.]+$/.test(c))!)![1]!;
      expect(billedLine).toContain(`${merged} on ${r.harness}`);
      billed.set(r.id, Number(merged.slice(1)));
      const marked = /^(\d+) \(([\d.]+)%\)$/.exec(cells.find((c) => /^\d+ \([\d.]+%\)$/.test(c))!)!;
      if (r.id === pick.row_id) expect(pick.limit).toContain(`${marked[2]}% of tries hit safety blocks`);
    }
    const billedLow = neon.rows.reduce((a, r) => (billed.get(r.id)! < billed.get(a.id)! ? r : a));
    expect(billedLow.id).not.toBe(pick.row_id);
    expect(pick.limit).toContain(`worst-case cost favours ${billedLow.harness}`);
    expect(pick.alternatives.some((a) => a.row_id === billedLow.id && a.numbers.includes(fmtUsd(billed.get(billedLow.id)!)))).toBe(true);
    expect(pick.watch_out.join(' ')).not.toMatch(/each stop counts as a failed try/);

    const team = decision('team-chat');
    const teamRow = bench(team.benchmark_id).rows.find((r) => r.id === team.row_id)!;
    expect(typeof teamRow.original_pass_rate).toBe('number');
    expect(team.correction).not.toBeNull();
    const correction = readFileSync(join(ROOT, team.correction!.path), 'utf8');
    expect(correction).toContain(`${teamRow.passes}/${teamRow.scored}, ${fmtPct(teamRow.pass_rate)}`);
    const timing = correction.slice(correction.indexOf('| Run | Cell | Published | In turns | Outside turns |'));
    const inTurn = (cell: string): string => /\| [\d.]+ \| ([\d.]+) \|/.exec(timing.split('\n').find((l) => l.startsWith(`| matrix-mu | ${cell}, Opus |`))!)![1]!;
    expect(team.stats.find((s) => s.label === 'Typical time per try')!.detail).toContain(`${inTurn('Claude Code')} s of that is the harness working`);
    expect(team.why).toContain(`took ${inTurn('QM')} s against ${inTurn('Claude Code')} s for Claude Code`);
    expect(files['index.html']!).toContain(`${team.correction!.path}"`);

    for (const d of data.decisions) {
      const text = [d.limit, d.why, ...d.watch_out].join(' ');
      expect(text).not.toMatch(/count as ties|as a tie\b/);
    }
    for (const b of data.benchmarks) expect(b.plain.limits.join(' ')).not.toMatch(/count as ties|as a tie\b/);

    const shootout = bench('frontier-shootout-2026-11-tb');
    const top = best(shootout.rows);
    const others = shootout.rows.filter((r) => r.id !== top.id && (r.pass_ci95 ? r.pass_ci95[1] : r.pass_rate) >= (top.pass_ci95 ? top.pass_ci95[0] : top.pass_rate)).length;
    expect(shootout.plain.answer).toContain(`${others} of the other ${shootout.rows.length - 1} setups`);
  });

  test('the page, its styles and its browser script are the modules the build writes', () => {
    expect(files['index.html']).toBe(renderIndexHtml(data));
    expect(files['styles.css']).toBe(renderStylesCss());
    expect(files['app.js']).toBe(renderAppJs());
    expect(files['app.js']!).toContain(APP_JS.trim().slice(0, 200));
    expect(files['styles.css']!).toContain(STYLES_CSS.trim().slice(0, 200));
    expect(() => new Function(APP_JS)).not.toThrow();

    const html = files['index.html']!;
    const text = (t: string): string => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    for (const d of data.decisions) {
      const tab = html.slice(html.indexOf(`id="tab-${d.id}"`), html.indexOf(`id="panel-${d.id}"`));
      expect(tab).toContain(`<span class="job-name">${text(d.job)}</span>`);
      expect(tab).toContain(`<span class="job-limit">${text(d.limit)}</span>`);
      expect(html).toContain(`id="panel-${d.id}"`);
    }
    const lookedUp = [...new Set([...APP_JS.matchAll(/\bel\('([a-z0-9-]+)'\)/g)].map((m) => m[1]!))];
    expect(lookedUp).toContain('sort-select');
    expect(lookedUp.length).toBeGreaterThan(10);
    expect(lookedUp.filter((id) => !html.includes(`id="${id}"`))).toEqual([]);

    const phone = STYLES_CSS.slice(STYLES_CSS.indexOf('@media (max-width: 860px)'));
    expect(phone.length).toBeGreaterThan(200);
    expect(phone).not.toMatch(/\.job-limit\s*\{[^}]*display:\s*none/);
    expect(STYLES_CSS).toContain('[data-theme="dark"]');
    expect(STYLES_CSS).not.toMatch(/https?:\/\//);
  });

  test('a figure keeps the outcome its report measured', () => {
    const access = data.recipes.flatMap((r) => r.results).find((x) => /shared-brain-access/.test(x.source) && x.value.includes('53.5%'))!;
    const report = readFileSync(join(ROOT, access.source), 'utf8');
    expect(report).toContain('whether or not the bot then repeated them');
    expect(access.outcome).toContain('handed the agent a page the asker may not read');
    expect(access.value).toContain('whether or not the bot repeated the page');
    expect(`${access.outcome} ${access.value}`).not.toMatch(/wrong person|leak/i);

    const review = bench('review-proven-bugs-2026-12');
    const plainRows = review.rows.filter((r) => /^Plain review/.test(r.setup));
    expect(plainRows.length).toBeGreaterThan(0);
    for (const r of plainRows) {
      expect(r.version).not.toContain('gstack v');
      expect(r.call_plain).not.toContain('never ran without being asked');
    }
    const qm = plainRows.find((r) => r.harness === 'QM')!;
    expect(qm.call_plain).toContain('QM ran the plain review only');
    for (const r of review.rows.filter((x) => !/^Plain review/.test(x.setup))) expect(r.version).toMatch(/^gstack v[\d.]+$/);
  });

  test('rates on hand-built tests print the way their reports print them', () => {
    const fromSource = (v: number) => `${(v * 100).toFixed(1)}%`;
    const ret = bench('return-to-project-2026-12');
    const agg = JSON.parse(readFileSync(join(ROOT, 'docs/benchmarks/2026-12-return-to-project/custodian-aggregates.json'), 'utf8')) as Record<string, unknown>;
    const found: { return_score: number; return_score_ci: [number, number] }[] = [];
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') {
        const o = v as Record<string, unknown>;
        if (typeof o.return_score === 'number' && Array.isArray(o.return_score_ci)) found.push(o as never);
        Object.values(o).forEach(walk);
      }
    };
    walk(agg);
    expect(found.length).toBeGreaterThan(0);
    const report = readFileSync(join(ROOT, ret.report), 'utf8');
    const shown = ret.rows.filter((r) => r.secondary_metric?.ci95);
    expect(shown.length).toBeGreaterThan(0);
    for (const r of shown) {
      const src = found.find((a) => Math.abs(a.return_score - r.secondary_metric!.value) < 1e-5 && Math.abs(a.return_score_ci[0] - r.secondary_metric!.ci95![0]) < 1e-5 && Math.abs(a.return_score_ci[1] - r.secondary_metric!.ci95![1]) < 1e-5)!;
      expect({ row: r.id, found: src !== undefined }).toEqual({ row: r.id, found: true });
      expect(fmtPct(r.secondary_metric!.value)).toBe(fromSource(src.return_score));
      expect(fmtPct(r.secondary_metric!.ci95![0])).toBe(fromSource(src.return_score_ci[0]));
      expect(fmtPct(r.secondary_metric!.ci95![1])).toBe(fromSource(src.return_score_ci[1]));
    }
    expect(report).toContain('64.4%');
    expect(shown.some((r) => fmtPct(r.secondary_metric!.ci95![0]) === '64.4%')).toBe(true);
    expect(shown.some((r) => fmtPct(r.secondary_metric!.ci95![0]) === '64.3%')).toBe(false);
  });

  test('a verdict label says what the study decided, not that the tested change worked', () => {
    const joint = data.studies.find((st) => st.folder === '2026-11-06-prompt-archaeology-joint')!;
    expect(joint.verdict).toBe('KEEP');
    expect(joint.verdict_quote).toContain('not safe');
    expect(files['app.js']).toContain("'KEEP': 'Verdict: keep'");
    expect(files['app.js']).not.toContain('Worked');
    expect(files['index.html']).not.toContain('>Worked<');
    const fresh = data.benchmarks.find((b) => b.id === 'frontier-shootout-2026-11-fresh')!;
    expect(fresh.plain.answer).not.toContain('too close to separate');
    expect(fresh.plain.answer).toContain('they were not compared with each other');
    expect(fresh.rows.filter((r) => /^within \d+ points of Claude Opus 5\.5/.test(r.call)).length).toBe(fresh.rows.length - 1);
  });

  test('a cost ratio names what it is measured against', () => {
    const team = bench('matrix-mu-2026-11');
    const d = decision('team-chat');
    const ratios = d.alternatives.filter((a) => /\dx /.test(a.numbers));
    expect(ratios.length).toBeGreaterThan(0);
    for (const a of ratios) {
      const r = team.rows.find((x) => x.id === a.row_id)!;
      const low = team.rows.find((x) => x.model === r.model && x.cheapest)!;
      expect(a.numbers).toContain(fmtTimes(r.vs_cheapest!.ratio!));
      expect(a.numbers).toMatch(new RegExp(`(${low.harness.replace(/[()]/g, '\\$&')}|the cheapest harness) on the same model`));
      expect(a.numbers).not.toContain('lowest cost in this test');
    }
    expect(team.plain.answer).toContain('the cheapest harness on the same model');
    expect(files['app.js']).toContain("the cheapest harness on this model, on the tasks both ran");
  });

  test('every tie the authors disclose is flagged on the picks that name its subject', () => {
    const subjects: [RegExp, string, RegExp][] = [
      [/openclaw/i, 'OpenClaw', /benefactor of OpenClaw/], [/hermes/i, 'Hermes', /investor in Hermes/], [/\bqm\b/i, 'QM', /QM is a project/],
      [/\bgpt|openai|codex/i, 'OpenAI', /OpenAI began/], [/particle/i, 'Particle', /investor in Particle/], [/gstack/i, 'gstack', /^gstack is/], [/gbrain/i, 'gbrain', /^gbrain is/],
    ];
    let flagged = 0;
    for (const d of data.decisions) {
      const named = [d.pick, d.headline, ...d.alternatives.map((a) => a.use)].join(' ; ');
      for (const [re, name, line] of subjects) {
        if (!re.test(named)) continue;
        flagged++;
        expect({ pick: d.id, name, shown: d.also_disclosed.includes(name) || line.test(d.disclosure ?? '') }).toEqual({ pick: d.id, name, shown: true });
      }
      for (const name of d.also_disclosed) expect(data.disclosures.some((l) => l.includes(name))).toBe(true);
    }
    expect(flagged).toBeGreaterThan(7);
    expect(files['index.html']).toContain('<a href="#conflicts">disclosed ties</a>');
    expect(files['index.html']).toContain('id="conflicts"');
  });

  test('plain wording leaves run identifiers alone', () => {
    expect(plainify('Run gbrain-arm-2026-10, 15 cells, 1,500 trials')).toBe('Run gbrain-arm-2026-10, 15 setups, 1,500 tries');
    expect(plainify('told +13.5 points, Holm p 0.00030. With particle-1: +11.3, Holm p = 0.0020.'))
      .toBe('told +13.5 points, p = 0.00030 after correcting for multiple comparisons. With particle-1: +11.3, p = 0.0020 after correcting for multiple comparisons.');
    expect(data.studies.filter((st) => /\d\. after correcting for multiple comparisons/.test(st.summary_plain))).toEqual([]);
    expect(data.studies.some((st) => st.summary_plain.includes('gbrain-arm-2026-10'))).toBe(true);
    expect(data.studies.filter((st) => /gbrain-setup-/.test(st.summary_plain))).toEqual([]);
  });

  test('text shown by default carries no research shorthand', () => {
    const visible: string[] = [];
    for (const d of data.decisions) {
      visible.push(d.job, d.job_hint, d.pick, d.headline, d.limit, d.pick_note ?? '', d.glance, d.why, d.rule, d.tested, ...d.watch_out,
        ...d.stats.flatMap((s) => [s.label, s.value, s.detail]), ...d.alternatives.flatMap((a) => [a.when, a.use, a.numbers]));
    }
    for (const b of data.benchmarks) {
      visible.push(b.plain.name, b.plain.question, b.plain.answer, b.plain.how, b.plain.settings, ...b.plain.limits);
      for (const r of b.rows) visible.push(r.call_plain);
    }
    for (const p of data.principles) visible.push(p.plain, p.plain_why);
    expect(data.principles.length).toBe(7);
    for (const r of data.recipes) visible.push(r.caveat_plain, ...r.results.flatMap((x) => [x.outcome, x.value]));
    const hits = visible.filter((s) => findJargon(s).length > 0);
    advisory('scripts/scoreboard/site-guide.ts', 'Site text uses research shorthand', () => {
      expect(hits).toEqual([]);
    });

    const html = files['index.html']!;
    const shown = html.replace(/<details[\s\S]*?<\/details>/g, ' ').replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ');
    advisory('docs/site/index.html', 'Site text uses research shorthand', () => {
      expect(findJargon(shown)).toEqual([]);
    });
    expect(html).toContain('Which AI model and agent harness should you use?');
    for (const d of data.decisions) expect(shown).toContain(d.headline.replace(/&/g, '&amp;'));
  });

  test('follow-up precision, robustness, deep-link, and rank-tag guards hold', () => {
    // 1. Principle 4 names Hermes Agent (13.3%) and Claude Code without overgeneralizing past Codex (100%) and OpenClaw (90.0%)
    const p4 = data.principles.find((p) => p.n === 4)!;
    expect(p4.plain_why).toContain('Hermes Agent (13.3%)');
    expect(p4.plain_why).toContain('Claude Code');
    expect(p4.plain_why).toContain('Codex (100%)');
    expect(p4.plain_why).toContain('OpenClaw (90.0%)');

    // 2. Context-folding labels both estimators (45.7% pooled 69/151 on chart/table vs 46.1% per-task mean on card & Methods)
    const folding = bench('context-folding-2026-12');
    expect(folding.plain.score_label).toBe('Pooled pass rate');
    const longSessions = decision('long-sessions');
    expect(longSessions.stats.some((s) => s.label === 'Pooled pass rate')).toBe(true);
    expect(longSessions.alternatives.some((a) => a.row_id === 'oc-sol-api-64k' && a.numbers.includes('46.1% per-task mean pass rate'))).toBe(true);
    expect(files['index.html']!).toContain('45.7% pooled from 69 of 151 tries on the chart versus 46.1% per-task mean on the card');

    // 3. Gemini 4 Neon table verdict for OpenClaw carries its spending-cap inconclusive caveat (matching the decision card)
    const neon = bench('gemini-neon-scoreboard-2026-12');
    const neonOpenClaw = neon.rows.find((r) => r.id === 'neon-openclaw')!;
    const neonGeminiCli = neon.rows.find((r) => r.id === 'neon-gemini-cli')!;
    expect(neonOpenClaw.call_plain).toContain('7 of 104 tries hit the spending cap');
    expect(neonOpenClaw.call_plain).toContain('66.3%');
    expect(neonOpenClaw.call_plain).toContain('inconclusive');
    expect(neonOpenClaw.call_plain).toContain('0.1651');
    advisory('scripts/scoreboard/site-guide.ts', 'Site text uses research shorthand', () => {
      expect(findJargon(neonOpenClaw.call_plain)).toEqual([]);
    });
    expect(neonGeminiCli.call_plain).toContain('OpenClaw is inconclusive if its 7 spending-cap stops count as fails');

    // 5. Code-review and return-to-repo cards & plain summaries derive wording from the selected winning row
    const reviewPlainWin = structuredClone(data.benchmarks);
    const revBench1 = reviewPlainWin.find((b) => b.id === 'review-proven-bugs-2026-12')!;
    revBench1.rows.find((r) => r.id === 'h1-plain')!.pass_rate = 0.95;
    const revPlainCard = buildDecisions(reviewPlainWin, data.disclosures, ROOT).find((d) => d.id === 'code-review')!;
    expect(revPlainCard.row_id).toBe('h1-plain');
    expect(revPlainCard.pick_note).toContain('plain review');
    expect(revPlainCard.glance).toStartWith('Plain review:');
    expect(revPlainCard.why).not.toContain('Telling ');
    expect(revPlainCard.disclosure).toBeNull();
    expect(benchmarkPlain(revBench1, ROOT).answer).toContain('with a plain review caught');

    const reviewCodexWin = structuredClone(data.benchmarks);
    const revBench2 = reviewCodexWin.find((b) => b.id === 'review-proven-bugs-2026-12')!;
    revBench2.rows.find((r) => r.id === 'h2-told')!.pass_rate = 0.95;
    const revCodexCard = buildDecisions(reviewCodexWin, data.disclosures, ROOT).find((d) => d.id === 'code-review')!;
    expect(revCodexCard.row_id).toBe('h2-told');
    expect(revCodexCard.pick_note).toContain('$review');
    expect(revCodexCard.glance).toContain('$review');
    expect(benchmarkPlain(revBench2, ROOT).answer).toContain('$review');

    const returnGbrainWin = structuredClone(data.benchmarks);
    const rtpBench = returnGbrainWin.find((b) => b.id === 'return-to-project-2026-12')!;
    rtpBench.rows.find((r) => r.id === 'cc-opus-gbrain')!.pass_rate = 0.95;
    const rtpGbrainCard = buildDecisions(returnGbrainWin, data.disclosures, ROOT).find((d) => d.id === 'return-to-repo')!;
    expect(rtpGbrainCard.row_id).toBe('cc-opus-gbrain');
    expect(rtpGbrainCard.headline).toBe('Use a memory database (gbrain)');
    expect(rtpGbrainCard.stats.map((s) => s.label)).toContain('Return score with gbrain');
    expect(rtpGbrainCard.stats.map((s) => s.label)).toContain('Full passes with gbrain');
    expect(rtpGbrainCard.why).not.toContain('plain Markdown files');
    expect(rtpGbrainCard.alternatives.some((a) => a.row_id === 'cc-opus-gbrain')).toBe(false);
    expect(rtpGbrainCard.alternatives.filter((a) => a.row_id === 'codex-sol-gbrain').length).toBe(1);
    expect(rtpGbrainCard.alternatives.every((a) => !a.use.includes('instead of gbrain'))).toBe(true);
    expect(benchmarkPlain(rtpBench, ROOT).answer).toStartWith('Use a memory database (gbrain).');

    const returnGstackWin = structuredClone(data.benchmarks);
    const rtpGstackBench = returnGstackWin.find((b) => b.id === 'return-to-project-2026-12')!;
    rtpGstackBench.rows.find((r) => r.id === 'cc-opus-gstack')!.pass_rate = 0.95;
    const rtpGstackCard = buildDecisions(returnGstackWin, data.disclosures, ROOT).find((d) => d.id === 'return-to-repo')!;
    const dbAlt = rtpGstackCard.alternatives.find((a) => a.row_id === 'codex-sol-gbrain')!;
    expect(dbAlt.use).toBe('A memory database (gbrain) instead of notes in Codex');

    // Return-to-project full-pass table is also labeled pooled while return score & paired diffs remain per-task means
    const rtpLive = bench('return-to-project-2026-12');
    expect(rtpLive.plain.score_label).toBe('Pooled full-pass rate');
    expect(files['index.html']!).toContain('70.4% from 50 of 71 tries on Claude Code (gbrain), while its return score and paired differences remain per-task means');

    // 6. Gemini 4 Neon all-stages billed costs map by setup id from analysis-cost-with-replaced/analysis.json, not row position
    const reversedNeon = structuredClone(data.benchmarks);
    const neonCopy = reversedNeon.find((b) => b.id === 'gemini-neon-scoreboard-2026-12')!;
    neonCopy.rows.reverse();
    const neonReversedCard = buildDecisions(reversedNeon, data.disclosures, ROOT).find((d) => d.id === 'gemini-neon')!;
    const reversedBilledLine = neonReversedCard.watch_out.find((w) => /upper bound, not Google's bill/.test(w))!;
    expect(reversedBilledLine).toContain('$2.31 on Gemini CLI');
    expect(reversedBilledLine).toContain('$1.98 on Pi');
    expect(reversedBilledLine).toContain('$1.72 on Hermes Agent');
    expect(reversedBilledLine).toContain('$2.57 on OpenClaw');
    expect(benchmarkPlain(neonCopy, ROOT).limits.join(' ')).toContain('$1.72 on Hermes Agent');

    // 7. Every [data-jump] link carries a #compare=<suiteId> deep link instead of bare #compare
    const html = files['index.html']!;
    const jumpLinks = [...html.matchAll(/<a[^>]*data-jump="([^"]+)"[^>]*>/g)];
    expect(jumpLinks.length).toBeGreaterThanOrEqual(data.benchmarks.length + data.decisions.length);
    for (const m of jumpLinks) {
      expect(m[0]).not.toContain('href="#compare"');
      expect(m[0]).toContain(`href="#compare=${encodeURIComponent(m[1]!)}`);
    }

    // 9. Site replaces formal "Rank 1 on cost" wording with plain "Lowest cost per solve" while linking README rankings in Methods
    expect(html).not.toMatch(/Rank 1 on cost|Shares rank 1 on cost/i);
    expect(files['app.js']!).not.toMatch(/Rank 1 on cost|Shares rank 1 on cost/i);
    expect(files['app.js']!).toContain('Lowest cost per solve');
    expect(files['app.js']!).toContain('Lowest cost per solve (shared)');
    expect(html).toContain('README.md#harness-rankings');
    for (const d of data.decisions) expect(d.rule).not.toMatch(/\brank 1\b/i);
    for (const b of data.benchmarks) expect(b.plain.answer).not.toMatch(/\brank 1\b/i);
  });
});
