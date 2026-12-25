// Tests for the zero-backend interactive Pareto web scoreboard (scripts/scoreboard/build-site.ts, docs/site/,
// .github/workflows/pages.yml, and docs/recipes/).
//
// Value: protects=docs/site/ matches committed scoreboard and benchmark receipts byte-for-byte, stays deterministic
// across builds, carries zero broken report/recipe links, zero external CDN dependencies, zero public-safety marker
// leaks, valid Pareto frontier math, and a least-privilege Pages workflow; fails_when=docs/site/ drifts from
// build-site.ts, a report/recipe link breaks, a CDN URL or spend-total/crew marker slips into generated files, a
// subsection Why-null verdict overrides an INCONCLUSIVE planned verdict, or pages.yml widens permissions;
// why_new=first static Pareto web scoreboard for garrytan/g-harness-evals; seam=scripts/scoreboard/build-site.ts CLI
// and exported helpers on the real repository tree plus temp-dir drift checks; no_claim=live GitHub Pages hosting.
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildAll } from '../scripts/scoreboard/build.ts';
import {
  buildSiteFiles,
  CATEGORIES,
  checkOrWriteSite,
  computeParetoIds,
  SITE_DATA_SCHEMA,
  type SiteData,
} from '../scripts/scoreboard/build-site.ts';

const ROOT = resolve(import.meta.dir, '..');
const SITE_DIR = join(ROOT, 'docs/site');
const CLEAN_ENV = {
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: tmpdir(),
  TMPDIR: tmpdir(),
};

const tmps: string[] = [];
afterAll(() => {
  for (const d of tmps) rmSync(d, { recursive: true, force: true });
});

describe('scoreboard site generator', () => {
  const filesA = buildSiteFiles(ROOT);
  const data = JSON.parse(filesA['data.json']!) as SiteData;

  test('buildSiteFiles is byte-for-byte deterministic', () => {
    const filesB = buildSiteFiles(ROOT);
    expect(filesB).toEqual(filesA);
  });

  test('committed docs/site/ files match build-site.ts (--check passes)', () => {
    expect(checkOrWriteSite(ROOT, SITE_DIR, true)).toEqual({ ok: true, drifted: [] });
    const res = spawnSync('bun', [join(ROOT, 'scripts/scoreboard/build-site.ts'), '--check'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: CLEAN_ENV,
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('scoreboard-site: up to date');
  });

  test('--check fails and names the drifted file when a site artifact changes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-site-check-'));
    tmps.push(dir);
    expect(checkOrWriteSite(ROOT, dir, false).ok).toBe(false);
    expect(checkOrWriteSite(ROOT, dir, true)).toEqual({ ok: true, drifted: [] });
    writeFileSync(join(dir, 'data.json'), readFileSync(join(dir, 'data.json'), 'utf8') + ' ');
    const res = spawnSync('bun', [join(ROOT, 'scripts/scoreboard/build-site.ts'), '--check', '--out', dir], {
      cwd: ROOT,
      encoding: 'utf8',
      env: CLEAN_ENV,
    });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('data.json');

    // Extra unexpected publishable files in docs/site must also fail --check
    checkOrWriteSite(ROOT, dir, false);
    writeFileSync(join(dir, 'obsolete.html'), '<h1>stale</h1>');
    const extra = checkOrWriteSite(ROOT, dir, true);
    expect(extra.ok).toBe(false);
    expect(extra.drifted).toContain('unexpected:obsolete.html');
  });

  test('data.json satisfies schema, covers all 5 categories, and matches buildAll scoreboard rows', () => {
    expect(data.schema).toBe(SITE_DATA_SCHEMA);
    expect(data.categories.map((c) => c.id)).toEqual(CATEGORIES.map((c) => c.id));
    for (const cat of CATEGORIES) {
      const inCat = data.benchmarks.filter((b) => b.category === cat.id);
      expect(inCat.length).toBeGreaterThanOrEqual(1);
      expect(inCat.every((b) => b.rows.length > 0)).toBe(true);
    }
    expect(data.studies.length).toBeGreaterThanOrEqual(26);
    expect(data.recipes.length).toBe(4);
    expect(data.stats.benchmark_count).toBe(data.benchmarks.length);
    expect(data.stats.published_studies_count).toBe(data.studies.length);
    expect(data.stats.recipe_count).toBe(data.recipes.length);

    for (const b of data.benchmarks) {
      for (const r of b.rows) {
        expect(Number.isFinite(r.pass_rate)).toBe(true);
        expect(r.pass_rate).toBeGreaterThanOrEqual(0);
        expect(r.pass_rate).toBeLessThanOrEqual(1);
        expect(r.passes).toBeGreaterThanOrEqual(0);
        expect(r.passes).toBeLessThanOrEqual(r.scored);
        expect(r.usd_per_trial).toBeGreaterThanOrEqual(0);
        if (r.usd_per_solved !== null) expect(r.usd_per_solved).toBeGreaterThan(0);
      }
    }

    const { tables } = buildAll(ROOT);
    for (const runId of ['frontier-harness-2026-11', 'gemini-neon-scoreboard-2026-12', 'gpt-6.3-astra-scoreboard-2026-12', 'openclaw-2026-12-10-astra-refresh-2026-12', 'matrix-mu-2026-11', 'frontier-shootout-2026-11-tb']) {
      const src = tables.find((t) => t.entry.run_id === runId)!;
      const dst = data.benchmarks.find((b) => b.id === runId)!;
      expect(dst.rows.length).toBe(src.rows.length);
      for (const sr of src.rows) {
        const dr = dst.rows.find((x) => x.id === sr.id)!;
        expect(dr).toBeDefined();
        const bc = src.basis_cost[sr.id];
        const expectedPasses = dr.cost_corrected && bc ? bc.solves : sr.passes;
        const expectedPassRate = dr.cost_corrected && src.basis_pass_rate[sr.id] != null ? src.basis_pass_rate[sr.id]! : sr.pass_rate;
        expect(dr.passes).toBe(expectedPasses);
        expect(Math.abs(dr.pass_rate - expectedPassRate)).toBeLessThan(0.0002);
        if (dr.cost_corrected && bc && bc.usd_per_solve !== null) {
          expect(dr.usd_per_solved!).toBeCloseTo(bc.usd_per_solve, 4);
        }
      }
    }

    // Regression guard #1: frontier-shootout Carbon/Hermes preserves Amendment 6 (73/156 = 46.8%, not 73/153)
    const fsb = data.benchmarks.find((b) => b.id === 'frontier-shootout-2026-11-tb')!;
    const carbonHermes = fsb.rows.find((r) => r.id === 'carbon-hermes')!;
    expect(carbonHermes.passes).toBe(73);
    expect(carbonHermes.scored).toBe(156);
    expect(carbonHermes.pass_rate).toBeCloseTo(0.4679, 4);
    expect(carbonHermes.cost_corrected).toBe(false);

    // The six rows the 2026-12-23 correction changed carry the correction mark and their first-published figures
    const marked = fsb.rows.filter((r) => typeof r.original_pass_rate === 'number' || r.cost_corrected);
    expect(marked.map((r) => r.id).sort()).toEqual(['deepseek-hermes', 'deepseek-pi', 'glm-openclaw', 'glm-pi', 'grok-hermes', 'grok-openclaw']);
    for (const r of marked) {
      const published = `first published: ${(r.original_pass_rate! * 100).toFixed(1)}%, $${r.original_usd_per_solved!.toFixed(2)} per solved task`;
      expect(r.caveats.join(' ')).toContain(published);
      expect(r.pass_rate).toBeLessThan(r.original_pass_rate!);
      expect(r.usd_per_solved!).toBeGreaterThan(r.original_usd_per_solved!);
    }

    // Regression guard #2: matrix-mu Opus uses one consistent corrected basis with receipt seed 7
    const mm = data.benchmarks.find((b) => b.id === 'matrix-mu-2026-11')!;
    const mmOpus = mm.rows.filter((r) => r.model === 'Opus 5.5');
    const ocOpus = mmOpus.find((r) => r.id === 'openclaw-opus-none-mu-v03-dev')!;
    expect(ocOpus.passes).toBe(67);
    expect(ocOpus.scored).toBe(78);
    expect(ocOpus.pass_rate).toBeCloseTo(0.8625, 4);
    expect(ocOpus.usd_per_solved!).toBeCloseTo(0.3972, 4);
    expect(computeParetoIds(mmOpus)).toContain('openclaw-opus-none-mu-v03-dev');
    const hermesOpus = mmOpus.find((r) => r.id === 'hermes-opus-none-mu-v03-dev')!;
    const qmOpus = mmOpus.find((r) => r.id === 'qm-pi-opus-none-mu-v03-dev')!;
    expect(hermesOpus.pass_ci95).toEqual([0.65, 0.9625]);
    expect(qmOpus.pass_ci95).toEqual([0.5625, 0.9125]);

    // Regression guard: frontier-harness sol-codex usd_per_trial matches corrected spend / 104 recorded trials ($0.2559)
    const fh = data.benchmarks.find((b) => b.id === 'frontier-harness-2026-11')!;
    const solCodex = fh.rows.find((r) => r.id === 'sol-codex')!;
    expect(solCodex.usd_per_solved!).toBeCloseTo(0.3059, 4);
    expect(solCodex.usd_per_trial).toBeCloseTo(26.611148 / 104, 4);

    // Regression guard #3: skills-at-scale retains its overall FIX-METHOD verdict and zero study summaries leak work-lane codes
    const sas = data.studies.find((s) => s.folder === '2026-11-skills-at-scale')!;
    expect(sas.verdict).toBe('FIX-METHOD');
    for (const s of data.studies) {
      expect(s.summary).not.toMatch(/\b(?:HARN|GST)-\d+\b/);
    }

    // Distinct run count accounts for the 4 reused shootout Opus comparators in frontier-shootout-2026-11-qm
    expect(data.stats.setup_count).toBe(104);
    expect(data.stats.distinct_setup_count).toBe(100);

    // Regression guard: gemini-neon-scoreboard-2026-12 ranks Pi #1 at $1.1584/solve with Gemini CLI on the Pareto frontier
    const neon = data.benchmarks.find((b) => b.id === 'gemini-neon-scoreboard-2026-12')!;
    expect(neon).toBeDefined();
    expect(neon.rows.length).toBe(4);
    const neonPi = neon.rows.find((r) => r.id === 'neon-pi')!;
    const neonGc = neon.rows.find((r) => r.id === 'neon-gemini-cli')!;
    expect(neonPi.rank).toBe(1);
    expect(neonPi.cheapest).toBe(true);
    expect(neonPi.usd_per_solved!).toBeCloseTo(1.1584, 4);
    expect(neonGc.pass_rate).toBeCloseTo(0.7692, 4);
    expect(computeParetoIds(neon.rows)).toEqual(['neon-pi', 'neon-gemini-cli']);

    // Regression guard: gpt-6.3-astra-scoreboard-2026-12 ranks Codex sole #1 at 87.8% and $0.7610/solve with Pi guarded
    const astra = data.benchmarks.find((b) => b.id === 'gpt-6.3-astra-scoreboard-2026-12')!;
    expect(astra).toBeDefined();
    expect(astra.rows.length).toBe(5);
    const astraCodex = astra.rows.find((r) => r.id === 'astra-codex')!;
    const astraPi = astra.rows.find((r) => r.id === 'astra-pi')!;
    expect(astraCodex.rank).toBe(1);
    expect(astraCodex.cheapest).toBe(true);
    expect(astraCodex.pass_rate).toBeCloseTo(0.8782, 4);
    expect(astraCodex.usd_per_solved!).toBeCloseTo(0.7610, 4);
    expect(astraPi.rank).toBe(2);
    expect(astraPi.pass_guarded).toBe(true);
    expect(computeParetoIds(astra.rows)).toEqual(['astra-codex']);

    // Regression guard: openclaw-2026-12-10-astra-refresh-2026-12 has Codex cheapest ($0.8407, 79.5%) and QM highest pass (80.1%, $0.9539) on Pareto frontier, all 3 sharing rank 1
    const astraRefresh = data.benchmarks.find((b) => b.id === 'openclaw-2026-12-10-astra-refresh-2026-12')!;
    expect(astraRefresh).toBeDefined();
    expect(astraRefresh.rows.length).toBe(3);
    const refCodex = astraRefresh.rows.find((r) => r.id === 'astra-codex')!;
    const refQm = astraRefresh.rows.find((r) => r.id === 'astra-qm')!;
    const refOc = astraRefresh.rows.find((r) => r.id === 'astra-openclaw')!;
    expect(refCodex.rank).toBe(1);
    expect(refCodex.cheapest).toBe(true);
    expect(refCodex.pass_rate).toBeCloseTo(0.7949, 4);
    expect(refCodex.usd_per_solved!).toBeCloseTo(0.8407, 4);
    expect(refQm.rank).toBe(1);
    expect(refQm.pass_rate).toBeCloseTo(0.8013, 4);
    expect(refQm.usd_per_solved!).toBeCloseTo(0.9539, 4);
    expect(refOc.rank).toBe(1);
    expect(refOc.pass_rate).toBeCloseTo(0.7628, 4);
    expect(refOc.usd_per_solved!).toBeCloseTo(0.8760, 4);
    expect(computeParetoIds(astraRefresh.rows)).toEqual(['astra-codex', 'astra-qm']);

    // Regression guard: INCONCLUSIVE planned verdict stays INCONCLUSIVE, distinct from Descriptive / null
    const rev = data.studies.find((s) => s.folder === '2026-12-review-proven-bugs');
    expect(rev).toBeDefined();
    expect(rev!.verdict).toBe('INCONCLUSIVE');

    // Regression guard: unindexed folders never count as indexed frontier studies, multi-verdict stays null, dev checks stay in method
    expect(data.studies.filter((s) => !s.indexed && s.grade === 'frontier')).toEqual([]);
    expect(data.stats.frontier_studies_count).toBe(data.studies.filter((s) => s.indexed && s.grade === 'frontier').length);
    const h10 = data.studies.find((s) => s.folder === '2026-11-20-h10-rule-placement-rerun');
    expect(h10).toBeDefined();
    expect(h10!.verdict).toBeNull();
    for (const f of ['2026-11-09-regression-canary', '2026-11-10-harness-zero-h2h-recall-rerun']) {
      const s = data.studies.find((x) => x.folder === f)!;
      expect(s).toBeDefined();
      expect(s.category).toBe('method');
    }
  });

  test('hand-built benchmarks match their committed analysis.json and export.json numbers exactly', () => {
    const foldAna = JSON.parse(
      readFileSync(join(ROOT, 'docs/benchmarks/2026-11-30-context-folding/results/analysis/analysis.json'), 'utf8'),
    ) as { cells: { cell: string; trials: number; scored: number; passes: number; usd: number }[] };
    const foldBench = data.benchmarks.find((b) => b.id === 'context-folding-2026-12')!;
    expect(foldBench.rows.length).toBe(foldAna.cells.length);
    for (const c of foldAna.cells) {
      const row = foldBench.rows.find((r) => r.id === c.cell)!;
      expect(row).toBeDefined();
      expect(row.passes).toBe(c.passes);
      expect(row.scored).toBe(c.scored);
      expect(row.usd_per_trial).toBeCloseTo(c.usd / c.trials, 4);
      expect(row.usd_per_solved!).toBeCloseTo(c.usd / c.passes, 4);
    }

    const rtpExp = JSON.parse(
      readFileSync(join(ROOT, 'docs/benchmarks/2026-12-return-to-project/sealed-results/export.json'), 'utf8'),
    ) as { cells: Record<string, { n: number; excluded: number; passes: number; usd_total: number }> };
    const rtpBench = data.benchmarks.find((b) => b.id === 'return-to-project-2026-12')!;
    for (const row of rtpBench.rows) {
      const src = rtpExp.cells[row.id]!;
      expect(src).toBeDefined();
      expect(row.passes).toBe(src.passes);
      expect(row.scored).toBe(src.n);
      expect(row.usd_per_trial).toBeCloseTo(src.usd_total / (src.n + src.excluded), 4);
      if (src.passes > 0) expect(row.usd_per_solved!).toBeCloseTo(src.usd_total / src.passes, 4);
    }

    const reviewBench = data.benchmarks.find((b) => b.id === 'review-proven-bugs-2026-12')!;
    expect(reviewBench.caveats.join(' ')).toContain('excludes clean-PR reviews');
    // Regression guard #4: review-proven-bugs cells carry their own analysis.json verdicts (H2 catch gain failed; H3 NO VERDICT)
    const h2Told = reviewBench.rows.find((r) => r.id === 'h2-told')!;
    expect(h2Told.call).toContain('catch-rate gain did not pass');
    expect(h2Told.caveats.join(' ')).toContain('any-severity catch did not pass');
    const h3Plain = reviewBench.rows.find((r) => r.id === 'h3-plain')!;
    expect(h3Plain.call).toContain('NO VERDICT');
    expect(h3Plain.caveats.join(' ')).toContain('NO VERDICT');
    expect(h3Plain.caveats.join(' ')).not.toContain('R139');

    // Context-folding breach caveats identify the counted unit as trials, not requests
    const opusPlainFold = foldBench.rows.find((r) => r.id === 'oc-opus-plain-64k')!;
    expect(opusPlainFold.caveats.join(' ')).toContain('trials failed for at least one over-budget');

    // Every recipe snippet matches its expected playbook code block; project-memory uses repo-relative paths (no /workspace/ collision)
    const pmnRec = data.recipes.find((r) => r.slug === 'project-memory-notes')!;
    expect(pmnRec.snippet).toContain('CLAUDE.md at the repository root');
    expect(pmnRec.snippet).not.toContain('/workspace/');
    expect(pmnRec.alt_snippet).toContain('AGENTS.md at the repository root');
    expect(pmnRec.alt_snippet).not.toContain('/workspace/');
    const oiRec = data.recipes.find((r) => r.slug === 'owner-identity-card')!;
    expect(oiRec.snippet).toContain('# Owner:');
    expect(oiRec.caveat).toContain('shared team gateways');
    expect(oiRec.caveat_plain).toContain('shared team gateways');
    expect(oiRec.caveat_plain).toContain('organization-wide prompt');

    // Regression check: plain review-proven-bugs rows never show a gstack version pill; installed/told rows do
    for (const r of reviewBench.rows) {
      if (r.id.endsWith('-plain')) {
        expect(r.version).not.toContain('gstack v1.105.4.0');
      } else {
        expect(r.version).toBe('gstack v1.105.4.0');
      }
    }

    // 2026-10-25-gbrain-scoped categorizes under multi-user, and reports.json 'also' follow-ups surface on SiteStudy
    const gbrainScoped = data.studies.find((s) => s.folder === '2026-10-25-gbrain-scoped')!;
    expect(gbrainScoped.category).toBe('multi-user');
    const installerStudy = data.studies.find((s) => s.folder === '2026-11-01-installer-cc-codex')!;
    expect(installerStudy.also).toEqual(['docs/benchmarks/2026-11-01-installer-cc-codex/report-acl.md']);
    const startStudy = data.studies.find((s) => s.folder === '2026-11-01-tool-discipline-start')!;
    expect(startStudy.also).toEqual(['docs/benchmarks/2026-11-01-tool-discipline-start/report-hermes-r2.md']);

    // Recipe docs preserve grace-period / requester_scope_required note and bounded readSync snippet
    const ruleDoc = readFileSync(join(ROOT, 'docs/recipes/rule-placement-and-hooks.md'), 'utf8');
    expect(ruleDoc).toContain('access.serves_since');
    expect(ruleDoc).toContain('14-day');
    expect(ruleDoc).toContain('requester_scope_required');
    const foldDoc = readFileSync(join(ROOT, 'docs/recipes/context-folding.md'), 'utf8');
    expect(foldDoc).toContain('readSync(');
    expect(foldDoc).not.toContain('readFileSync(');

    const foldRec = data.recipes.find((r) => r.slug === 'context-folding')!;
    expect(foldRec.snippet).toContain('"he-fold"');
    expect(foldRec.snippet).toContain('"contextEngine"');
    expect(foldRec.caveat).toContain('isolated single-session process only');
    const ruleRec = data.recipes.find((r) => r.slug === 'rule-placement-and-hooks')!;
    expect(ruleRec.snippet).toContain('UserPromptSubmit');
    expect(ruleRec.caveat).toContain('22% to 48%');
  });

  test('the simulated week matches its committed analysis files and shows the stricter count', () => {
    type Arm = { trials: number; memory_score: number; memory_score_ci: number[]; checks: { memory?: number }; memory_checks: number; all_required_passed: number; usd_total: number };
    const read = (p: string) => JSON.parse(readFileSync(join(ROOT, 'docs/benchmarks', p), 'utf8'));
    const nov = read('2026-11-22-always-on-week/results/analysis/analysis.json') as { arms: Record<string, Arm>; paired: Record<string, { mean_difference: number; ci: number[] }> };
    const dec = read('2026-12-05-always-on-week-qm/results/analysis/analysis.json') as { arms: Record<string, Arm> };
    const week = data.benchmarks.find((b) => b.id === 'always-on-week-2026-11')!;
    const sources: Record<string, Arm> = { ...nov.arms, 'qm-opus-native-week-2026-12': dec.arms['qm-opus-native-week']! };
    expect(week.rows.map((r) => r.id).sort()).toEqual(Object.keys(sources).sort());
    for (const row of week.rows) {
      const src = sources[row.id]!;
      expect(row.passes).toBe(src.checks.memory ?? 0);
      expect(row.scored).toBe(src.memory_checks);
      expect(row.pass_rate).toBeCloseTo(src.memory_score, 5);
      expect(row.pass_rate).toBeCloseTo(row.passes / row.scored, 5);
      expect(row.pass_ci95![0]).toBeCloseTo(src.memory_score_ci[0]!, 5);
      expect(row.pass_ci95![1]).toBeCloseTo(src.memory_score_ci[1]!, 5);
      expect(row.usd_per_trial).toBeCloseTo(src.usd_total / src.trials, 3);
      expect(row.usd_per_solved).toBeNull();
      expect(row.secondary_metric).toMatchObject({ passes: src.all_required_passed, scored: src.trials });
    }
    const gbrain = week.rows.find((r) => r.id === 'cc-opus-gbrain-week')!;
    const pair = nov.paired['cc-opus-gbrain-week - cc-opus-files-week']!;
    expect(gbrain.vs_baseline!.delta).toBeCloseTo(pair.mean_difference, 5);
    expect(gbrain.vs_baseline!.ci95![0]).toBeCloseTo(pair.ci[0]!, 5);
    expect(week.plain.answer).toContain('94 of 120 memory checks, against 47 for plain notes and 0 with no memory');
    expect(week.plain.answer).toContain('11 of 40 with gbrain, 6 with notes and 0 with no memory');
    expect(week.plain.limits[0]).toContain('gbrain saved every message by itself');
  });

  test('the memory guide says where gbrain loses as well as where it wins, and links every line', () => {
    const g = data.memory_guide;
    const back = data.benchmarks.find((b) => b.id === 'return-to-project-2026-12')!;
    const codex = back.rows.find((r) => r.id === 'codex-sol-gbrain')!;
    expect(g.file[0]!.found).toContain(`gbrain lost in Codex (79.2% against ${(codex.pass_rate * 100).toFixed(1)}%)`);
    expect(codex.reader_note).toContain("this test can't say why gbrain lost in Codex");
    for (const i of [...g.file, ...g.gbrain]) {
      expect(i.url).toMatch(/^https:\/\/github\.com\/garrytan\/(?:g-harness-evals|gbrain-evals)\/blob\/main\/docs\/benchmarks\/.+\.md$/);
      const local = i.url.split('/g-harness-evals/blob/main/')[1];
      if (local) expect(existsSync(join(ROOT, local))).toBe(true);
    }
    expect([...g.file, ...g.gbrain].filter((i) => /\b(?:arms?|cells?|Holm|MDD)\b/.test(`${i.when} ${i.found}`))).toEqual([]);
  });

  test('every benchmark report, study report, reproduce link, and recipe path resolves on disk', () => {
    for (const b of data.benchmarks) {
      expect(existsSync(join(ROOT, b.report))).toBe(true);
    }
    for (const s of data.studies) {
      expect(existsSync(join(ROOT, s.report))).toBe(true);
      for (const a of s.also) expect(existsSync(join(ROOT, a))).toBe(true);
      if (s.reproduce) expect(existsSync(join(ROOT, s.reproduce))).toBe(true);
    }
    for (const r of data.recipes) {
      expect(existsSync(join(ROOT, r.recipe_path))).toBe(true);
      expect(existsSync(join(ROOT, r.report_path))).toBe(true);
      expect(r.snippet.length).toBeGreaterThan(20);
    }
    const disclosures = JSON.parse(readFileSync(join(ROOT, 'docs/scoreboard/disclosures.json'), 'utf8')) as {
      lines: Record<string, string>;
    };
    expect(data.disclosures).toEqual(Object.values(disclosures.lines));
  });

  test('generated site has zero external CDN dependencies, stays under 2 MB/file, and passes style/safety guards', () => {
    const cdnRe = /https?:\/\/(?:cdn\.|unpkg\.com|jsdelivr\.net|fonts\.googleapis\.com|fonts\.gstatic\.com|cdnjs\.)/i;
    const spendTotalRe = /(?:all-in|eval total|program total|total spend|total eval spend)[^\n]{0,80}\$[0-9]|\$[0-9][^\n]{0,80}(?:all-in|eval total|program total|total spend|total eval spend)/i;
    const internalRe = new RegExp('\\b(?:crew threads?|needs' + '_you|Capy Drive|Capt' + 'ain)\\b');

    expect(() => new Function(filesA['app.js'])).not.toThrow();
    expect(filesA['app.js']).toContain('/^gstack installed \\(no trigger\\)$/');

    for (const [name, content] of Object.entries(filesA)) {
      const bytes = Buffer.byteLength(content, 'utf8');
      expect(bytes).toBeGreaterThan(200);
      expect(bytes).toBeLessThan(2 * 1024 * 1024);
      expect(cdnRe.test(content)).toBe(false);
      expect(spendTotalRe.test(content)).toBe(false);
      expect(internalRe.test(content)).toBe(false);
      expect(/\(R\d+\)/.test(content)).toBe(false);
      expect(content.includes('\u2014')).toBe(false);
      expect(name).toMatch(/\.(json|html|css|js)$/);
    }
  });

  test('computeParetoIds returns exact non-dominated frontier sorted by ascending cost', () => {
    const ids = computeParetoIds([
      { id: 'cheap-low', usd_per_solved: 0.2, pass_rate: 0.5 },
      { id: 'dominated-1', usd_per_solved: 0.4, pass_rate: 0.5 },
      { id: 'dominated-2', usd_per_solved: 0.6, pass_rate: 0.65 },
      { id: 'mid-good', usd_per_solved: 0.5, pass_rate: 0.75 },
      { id: 'expensive-best', usd_per_solved: 1.2, pass_rate: 0.9 },
      { id: 'no-solves', usd_per_solved: null, pass_rate: 0.0 },
      { id: 'zero-cost', usd_per_solved: 0, pass_rate: 0.95 },
    ]);
    expect(ids).toEqual(['cheap-low', 'mid-good', 'expensive-best']);
  });

  test('.github/workflows/pages.yml splits read-only build from OIDC deploy with SHA-pinned actions', () => {
    const wfText = readFileSync(join(ROOT, '.github/workflows/pages.yml'), 'utf8');
    type JobShape = {
      if?: string;
      needs?: string;
      'runs-on': string;
      permissions?: Record<string, string>;
      steps: { uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> }[];
    };
    const wf = Bun.YAML.parse(wfText) as {
      permissions: Record<string, string>;
      concurrency: { group: string; 'cancel-in-progress': boolean };
      jobs: { build: JobShape; deploy: JobShape };
    };
    expect(wf.permissions).toEqual({ contents: 'read' });
    expect(wf.concurrency['cancel-in-progress']).toBe(false);
    expect(wf.concurrency.group).toContain("refs/heads/main");

    expect(wf.jobs.build.permissions).toEqual({ contents: 'read' });
    expect(wf.jobs.build.if).toContain("refs/heads/main");
    expect(wf.jobs.build['runs-on']).toBe('ubuntu-latest');
    const buildGuardIdx = wf.jobs.build.steps.findIndex((s) => s.run?.includes('git ls-remote') && s.run?.includes('refs/heads/main'));
    const checkStepIdx = wf.jobs.build.steps.findIndex((s) => s.run?.includes('build-site.ts --check'));
    const uploadIdx = wf.jobs.build.steps.findIndex((s) => s.uses?.startsWith('actions/upload-pages-artifact@'));
    expect(buildGuardIdx).toBeGreaterThanOrEqual(0);
    expect(wf.jobs.build.steps[buildGuardIdx]?.env?.EXPECTED_SHA).toBe('${{ github.sha }}');
    expect(wf.jobs.build.steps[buildGuardIdx]?.run).not.toContain('${{');
    expect(checkStepIdx).toBeGreaterThan(buildGuardIdx);
    expect(uploadIdx).toBeGreaterThan(checkStepIdx);
    expect(wf.jobs.build.steps[uploadIdx]?.with?.path).toBe('docs/site');

    expect(wf.jobs.deploy.needs).toBe('build');
    expect(wf.jobs.deploy.permissions).toEqual({ pages: 'write', 'id-token': 'write' });
    expect(wf.jobs.deploy.if).toContain("refs/heads/main");
    expect(wf.jobs.deploy['runs-on']).toBe('ubuntu-latest');
    expect(wf.jobs.deploy.steps.length).toBe(2);
    expect(wf.jobs.deploy.steps[0]?.uses).toBeUndefined();
    expect(wf.jobs.deploy.steps[0]?.env?.EXPECTED_SHA).toBe('${{ github.sha }}');
    expect(wf.jobs.deploy.steps[0]?.run).toContain('git ls-remote');
    expect(wf.jobs.deploy.steps[0]?.run).toContain('refs/heads/main');
    expect(wf.jobs.deploy.steps[0]?.run).not.toContain('${{');
    expect(wf.jobs.deploy.steps[0]?.run).not.toContain('bun');
    expect(wf.jobs.deploy.steps[1]?.uses).toMatch(/^actions\/deploy-pages@[0-9a-f]{40}$/);
    expect(wfText).not.toContain('enablement:');

    for (const step of [...wf.jobs.build.steps, ...wf.jobs.deploy.steps]) {
      if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
    }
  });
});
