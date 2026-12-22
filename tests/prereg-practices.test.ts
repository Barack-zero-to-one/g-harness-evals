// The eval-loop practices check (runner/prereg/practices.ts): a new preregistration states the decision (R97), a pilot
// per arm (R111), the judge check per arm (R78) and the half-way look above $500 paid (R113); a declared quick look
// (R112) is exempt; a new run's report names the call it settled and its spend-internal.md the paid and meter spend.
//
// Value: protects=a new plan that skips one of the four practices, or a new results page without its Settled or spend
// lines, fails CI; fails_when=the check passes a plan missing a section, flags a quick look or a grandfathered run, or
// accepts an edited grandfather list; why_new=the org's eval-loop audit (2026-11-19) found nearly a quarter of eval spend
// settled nothing, the largest loss a judge that failed its check after the whole grid ran; seam=fixture preregistrations
// under tests/fixtures/prereg-practices/ read as text; no_claim=that a plan's pilot or judge check was actually run.

import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ATTESTATION_MAP_PATH, ATTESTED, LEDGER_PATH, MAPPED, type ManifestEntry } from '../runner/prereg/prereg.ts';
import {
  checkPractices,
  confusionKappa,
  COST_PROJECTION_FROM,
  familyWeightedMajority,
  freezeDate,
  GRANDFATHERED_PATH,
  HARBOR_CAP_CROSSCHECK_FROM,
  harborCapProblems,
  ipwKappa,
  JUDGE_100_FROM,
  JUDGE_PER_ARM_FROM,
  judgeReceiptProblems,
  minLabelled,
  percent,
  planProblems as planProblemsOn,
  providerFamilies,
  providerFamily,
  FAMILY_WEIGHTED_FROM,
  readGrandfathered,
  receiptProblems,
  STAGE0_FROM,
  stage0ReceiptProblems,
  warnsOnly,
  type StratifiedStratum,
} from '../runner/prereg/practices.ts';

const ROOT = join(import.meta.dir, 'fixtures/prereg-practices');
const plan = (name: string) => readFileSync(join(ROOT, name, 'PREREGISTRATION.md'), 'utf8');
const entry = (folder: string, file = 'PREREGISTRATION.md', id = folder): ManifestEntry => ({ id, preregistration: `${folder}/${file}`, results: [`${folder}/results/**`] });
// The fixtures read under R78's 40-output floor, a plan frozen before 2026-11-22; the floor's own tests pass dates.
const BEFORE = '2026-11-21';
const planProblems = (text: string, frozen = BEFORE) => planProblemsOn(text, frozen);
const check = (entries: ManifestEntry[], opts: { spend?: boolean; old?: string[] } = {}) =>
  checkPractices(entries, ROOT, { spend: opts.spend ?? true, grandfathered: new Set(opts.old ?? []), frozen: () => BEFORE });

describe('a new preregistration states the eval-loop practices', () => {
  test('the passing fixture states all four, and its report and spend lines pass', () => {
    expect(planProblems(plan('pass'))).toEqual([]);
    expect(check([entry('pass')])).toEqual({ grandfathered: 0, checked: 1, problems: [] });
  });

  test('a declared quick look needs only its three-line plan, within $100', () => {
    expect(planProblems(plan('quick-look'))).toEqual([]);
    expect(planProblems(plan('quick-look').replace('$60\n', '$150\n'))).toEqual(['a quick look is at most $100 paid (R112); this one plans $150, so it is a counted run']);
    expect(planProblems(plan('quick-look').replace(/- Stop rule:.*\n/, ''))).toEqual(['a quick look\'s three-line plan has no "Stop rule:" field in "## Eval loop" (R112)']);
  });

  test('missing the decision fails (R97)', () => {
    expect(planProblems(plan('missing-decision'))).toEqual(['no "## What the result changes" section with a bullet for each way the result could come out, at least two (R97)']);
    expect(planProblems(plan('pass').replace(/- \*\*Can't tell[\s\S]*?(?=## Pilot)/, '\n'))).toEqual(['no "## What the result changes" section with a bullet for each way the result could come out, at least two (R97)']);
  });

  test('missing the per-arm pilot fails (R111)', () => {
    expect(planProblems(plan('missing-pilot'))).toEqual(['no "## Pilot" section: a pilot per arm, capped at a tenth of that arm\'s budget (R111)']);
    expect(planProblems(plan('pass').replace('| card | $600 | $60 |', '| card | $600 | $61 |'))).toEqual(['"## Pilot" arm "card": the pilot cap $61 must be above $0 and at most a tenth of the arm\'s $600 budget (R111)']);
    expect(planProblems(plan('pass').replace(/- \*\*Tasks can be supplied:\*\*.*\n/, ''))).toEqual(['"## Pilot" does not say how the pilot shows "tasks can be supplied" (a "Tasks can be supplied:" field) (R111)']);
    expect(planProblems(plan('pass').replace('| card | $600 |', '| card | $700 |'))).toContain('"## Pilot" arm budgets add up to $1300, more than the $1200 paid budget');
  });

  test('missing the judge check fails when a model judge is used, and is not needed without one (R78)', () => {
    expect(planProblems(plan('missing-judge-check'))).toEqual(['a model judge is used but there is no "## Judge check" section, read per arm (R78)']);
    expect(planProblems(plan('pass').replace('| card | 20 | 0.6 |\n', ''))).toEqual(['"## Judge check" has no row for arm "card": the judge is read per arm, not pooled (R78)', '"## Judge check" plans 20 labelled outputs; R78 needs at least 40 for a plan frozen on 2026-11-21']);
    const noJudge = plan('missing-judge-check').replace(/- Model judge:.*\n/, '- Model judge: none\n').replace(/- \*\*Judge passes R78:\*\*.*\n/, '');
    expect(planProblems(noJudge)).toEqual([]);
    expect(planProblems(plan('pass').replace(/- \*\*Judge passes R78:\*\*.*\n/, ''))).toEqual(['"## Pilot" does not say how the pilot shows "judge passes R78" (a "Judge passes R78:" field) (R111)']);
  });

  test('a kappa bar is read as the whole signed number, and every arm needs labelled outputs of its own (R78)', () => {
    for (const bar of ['.1', '-0.6', '0.59']) {
      expect(planProblems(plan('pass').replace('| card | 20 | 0.6 |', `| card | 20 | ${bar} |`))).toEqual(['"## Judge check" arm "card": the kappa bar must be at least 0.6 (R78)']);
    }
    expect(planProblems(plan('pass').replace('| plain | 20 | 0.6 |', '| plain | 40 | 0.6 |').replace('| card | 20 | 0.6 |', '| card | 0 | 0.6 |'))).toEqual(['"## Judge check" arm "card" plans no labelled outputs of its own: the judge is read per arm, not pooled (R78)']);
  });

  test('missing the interim look fails above $500 paid, and is not needed at $500 (R113)', () => {
    expect(planProblems(plan('missing-interim-look'))).toEqual(['the plan is above $500 paid but has no "## Interim look" section: one look at half the units, with stop bounds (R113)']);
    expect(planProblems(plan('missing-interim-look').replace('$1,200', '$500').replaceAll('$600 | $60', '$250 | $25'))).toEqual([]);
    expect(planProblems(plan('pass').replace('32 of 64', '20 of 64'))).toEqual(['"## Interim look" needs "Look at: <n> of <N> units" with n half of N (R113)']);
    expect(planProblems(plan('pass').replace('32 of 64', '500 of 1,000'))).toEqual([]);
    for (const look of ['-32 of 64', '0 of 0', '32 of 64,5']) expect(planProblems(plan('pass').replace('32 of 64', look))).toEqual(['"## Interim look" needs "Look at: <n> of <N> units" with n half of N (R113)']);
  });

  test('a plan inside a fenced example block, backtick or tilde, is not read', () => {
    for (const fence of ['```', '~~~']) {
      expect(planProblems(`# Run\n\n${fence}markdown\n${plan('pass')}${fence}\n`)).toEqual(['no "## Eval loop" section declaring Size (counted run or quick look), Paid budget and Model judge']);
    }
  });

  test('a plan with no Eval loop section, or a template placeholder left in, fails', () => {
    expect(planProblems('# Run\n\n## What the result changes\n')).toEqual(['no "## Eval loop" section declaring Size (counted run or quick look), Paid budget and Model judge']);
    expect(planProblems(plan('pass').replace('- Paid budget: $1,200', '- Paid budget: $<n>'))).toContain('"## Eval loop" has no "Paid budget: $<n>" field');
    expect(planProblems(plan('pass').replace('- Size: counted run', '<!-- - Size: counted run -->'))).toContain('"## Eval loop" Size must be "counted run" or "quick look"');
    expect(planProblems(plan('quick-look').replace('$60\n', '$2k\n'))).toEqual(['"## Eval loop" has no "Paid budget: $<n>" field']);
  });
});

describe('the judge check\'s labelled-output floor follows the plan\'s freeze date (R78; internal-task)', () => {
  const judged = (n: number) => plan('pass').replace('| plain | 20 | 0.6 |', `| plain | ${n} | 0.6 |`).replace('| card | 20 | 0.6 |', `| card | ${n} | 0.6 |`);
  test('a plan frozen before 2026-11-22 needs 40 labelled outputs; one frozen on or after it needs 100', () => {
    expect(JUDGE_100_FROM).toBe('2026-11-22');
    expect([minLabelled('2026-11-21'), minLabelled('2026-11-22'), minLabelled('2027-01-01')]).toEqual([40, 100, 100]);
    expect(planProblemsOn(judged(20), '2026-11-21')).toEqual([]);
    expect(planProblemsOn(judged(20), '2026-11-22')).toEqual(['"## Judge check" plans 40 labelled outputs; R78 needs at least 100 for a plan frozen on 2026-11-22']);
    expect(planProblemsOn(judged(49), '2026-11-22')).toEqual(['"## Judge check" plans 98 labelled outputs; R78 needs at least 100 for a plan frozen on 2026-11-22']);
    expect(planProblemsOn(judged(50), '2026-11-22')).toEqual([]);
    expect(planProblemsOn(judged(19), '2026-11-21')).toEqual(['"## Judge check" plans 38 labelled outputs; R78 needs at least 40 for a plan frozen on 2026-11-21']);
  });

  test('the judge check takes one row per pilot arm: a repeated or unknown arm is a problem and does not count (outside-voice#1)', () => {
    const card = '| card | 20 | 0.6 |';
    expect(planProblemsOn(plan('pass').replace(card, [card, card, card, card].join('\n')), '2026-11-22')).toEqual([
      '"## Judge check" has more than one row for arm "card": one row per pilot arm (R78)',
      '"## Judge check" plans 40 labelled outputs; R78 needs at least 100 for a plan frozen on 2026-11-22',
    ]);
    expect(planProblemsOn(plan('pass').replace(card, `${card}\n| ghost | 60 | 0.6 |`), '2026-11-22')).toEqual([
      '"## Judge check" has a row for arm "ghost", which is not a pilot arm: one row per pilot arm (R78)',
      '"## Judge check" plans 40 labelled outputs; R78 needs at least 100 for a plan frozen on 2026-11-22',
    ]);
  });

  test('the check passes each plan its freeze date', () => {
    expect(checkPractices([entry('pass')], ROOT, { spend: true, grandfathered: new Set(), frozen: () => '2026-11-22' }).problems.map(p => p.problem)).toEqual(['"## Judge check" plans 40 labelled outputs; R78 needs at least 100 for a plan frozen on 2026-11-22']);
    expect(checkPractices([entry('pass')], ROOT, { spend: true, grandfathered: new Set(), frozen: () => '2026-11-21' }).problems).toEqual([]);
  });

  test('a plan freezes when the commit adding it reaches origin/main; until then it freezes no earlier than today', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-practices-freeze-'));
    try {
      const git = (...a: string[]) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir } });
      const later = new Date('2030-06-01T12:00:00Z');
      git('init', '-q');
      writeFileSync(join(dir, 'plan.md'), '# plan\n');
      expect(freezeDate('plan.md', dir, later)).toBe('2030-06-01');
      git('add', 'plan.md');
      git('commit', '-qm', 'Add the plan');
      const committed = git('log', '-1', '--format=%cI').stdout.trim();
      const day = new Date(committed).toISOString().slice(0, 10);
      expect(freezeDate('plan.md', dir, later)).toBe(day);
      writeFileSync(join(dir, 'other.md'), 'x\n');
      git('add', 'other.md');
      git('commit', '-qm', 'Another commit');
      git('update-ref', 'refs/remotes/origin/main', 'HEAD~1');
      expect(freezeDate('plan.md', dir, later)).toBe(day);
      git('update-ref', 'refs/remotes/origin/main', 'HEAD~1');
      writeFileSync(join(dir, 'branch.md'), '# a plan on a branch\n');
      git('add', 'branch.md');
      git('commit', '-qm', 'A plan not yet on main');
      expect(freezeDate('branch.md', dir, later)).toBe('2030-06-01');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('a plan merged onto main freezes at the merge, whatever date its branch commit carries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-practices-merge-'));
    try {
      const git = (date: string, ...a: string[]) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
      const text = plan('pass');
      git('2026-11-01T12:00:00Z', 'init', '-q', '-b', 'main');
      writeFileSync(join(dir, 'README.md'), 'x\n');
      git('2026-11-01T12:00:00Z', 'add', 'README.md');
      git('2026-11-01T12:00:00Z', 'commit', '-qm', 'Start');
      git('2026-11-01T12:00:00Z', 'checkout', '-qb', 'prereg');
      writeFileSync(join(dir, 'plan.md'), text);
      git('2026-11-20T12:00:00Z', 'add', 'plan.md');
      git('2026-11-20T12:00:00Z', 'commit', '-qm', 'Add the plan, dated before the rule');
      git('2026-11-20T12:00:00Z', 'update-ref', 'refs/remotes/origin/main', 'main');
      expect(freezeDate('plan.md', dir, new Date('2026-11-21T23:00:00Z'))).toBe('2026-11-21');
      expect(planProblemsOn(text, freezeDate('plan.md', dir, new Date('2026-11-21T23:00:00Z')))).toEqual([]);
      git('2026-11-22T01:00:00Z', 'checkout', '-q', 'main');
      git('2026-11-22T01:00:00Z', 'merge', '-q', '--no-ff', '-m', 'Merge the plan', 'prereg');
      git('2026-11-22T01:00:00Z', 'update-ref', 'refs/remotes/origin/main', 'main');
      expect(freezeDate('plan.md', dir, new Date('2030-06-01T12:00:00Z'))).toBe('2026-11-22');
      expect(planProblemsOn(text, freezeDate('plan.md', dir))).toEqual(['"## Judge check" plans 40 labelled outputs; R78 needs at least 100 for a plan frozen on 2026-11-22']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('which experiments the check reads', () => {
  test('a grandfathered experiment is not read, and neither is its run folder\'s report', () => {
    expect(check([entry('missing-decision')], { old: ['missing-decision'] })).toEqual({ grandfathered: 1, checked: 0, problems: [] });
    const extension = check([entry('missing-settled'), entry('missing-settled', 'prereg-harbor-s01.json', 'old-shard')], { old: ['old-shard'] });
    expect(extension.problems).toEqual([]);
  });

  test('a new shard JSON is covered by its folder\'s Markdown plan, and fails with none', () => {
    expect(check([entry('pass'), entry('pass', 'prereg-harbor-s01.json', 'pass-s01')]).problems).toEqual([]);
    expect(check([entry('pass', 'prereg-harbor-s01.json', 'pass-s01')]).problems).toEqual([{ id: 'pass-s01', file: 'pass/prereg-harbor-s01.json', problem: 'no Markdown preregistration is registered from pass, so nothing states this experiment\'s eval-loop practices' }]);
    expect(check([entry('missing-decision'), entry('missing-decision', 'prereg-harbor-s01.json', 'new-shard')], { old: ['missing-decision'] }).problems).toEqual([]);
  });

  test('the checked-in grandfather list holds every experiment registered when the check landed, and an edit fails', () => {
    const old = readGrandfathered(join(import.meta.dir, '..'));
    expect(old.size).toBe(131);
    expect(old.has('frontier-shootout-2026-11')).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), 'he-practices-'));
    try {
      mkdirSync(join(dir, 'runner/prereg'), { recursive: true });
      copyFileSync(join(import.meta.dir, '..', GRANDFATHERED_PATH), join(dir, GRANDFATHERED_PATH));
      expect(readGrandfathered(dir).size).toBe(131);
      const list = JSON.parse(readFileSync(join(dir, GRANDFATHERED_PATH), 'utf8'));
      list.experiments.push('a-new-plan-2026-11');
      writeFileSync(join(dir, GRANDFATHERED_PATH), JSON.stringify(list, null, 2) + '\n');
      expect(() => readGrandfathered(dir)).toThrow(/is frozen: a new preregistration states the eval-loop practices/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('which plan problems only warn', () => {
  test('wording, the pilot share and the half-way look warn; money, judge and Stage 0 problems do not', () => {
    const p = plan('pass');
    const only = (text: string) => planProblems(text).map((x) => [warnsOnly(x), x.slice(0, 40)]);
    for (const text of [plan('missing-decision'), plan('missing-interim-look'), p.replace('| card | $600 | $60 |', '| card | $600 | $61 |')]) {
      expect(only(text).length).toBeGreaterThan(0);
      expect(only(text).filter(([w]) => !w)).toEqual([]);
    }
    for (const text of ['# A plan\n', plan('missing-pilot'), plan('missing-judge-check'), p.replace('| card | $600 | $60 |', '| card | $600 | $601 |'), p.replace('| card | $600 | $60 |', '| card | $600 | $0 |'), p.replace('| card | 20 | 0.6 |', '| card | 20 | 0.5 |')]) {
      expect(only(text).length).toBeGreaterThan(0);
      expect(only(text).some(([w]) => !w)).toBe(true);
    }
    expect(planProblems(plan('missing-cost-projection'), COST_PROJECTION_FROM).some((x) => x.includes('Cost projection') && !warnsOnly(x))).toBe(true);
    expect(warnsOnly('no "- **Settled:**" line naming the ship-or-kill call this result settled, or "none"')).toBe(true);
    expect(warnsOnly('a new problem nobody has sorted yet')).toBe(false);
  });
});

describe('prereg.ts runs the practices check', () => {
  test('both modes fail a newly registered plan that skips the practices, and pass it once it states them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-practices-cli-'));
    try {
      const git = (...a: string[]) => expect(spawnSync('git', ['-C', dir, ...a], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir } }).status).toBe(0);
      const prereg = 'docs/benchmarks/new-plan/PREREGISTRATION.md';
      mkdirSync(join(dir, 'runner/prereg'), { recursive: true });
      mkdirSync(join(dir, 'docs/benchmarks/new-plan'), { recursive: true });
      copyFileSync(join(import.meta.dir, '..', GRANDFATHERED_PATH), join(dir, GRANDFATHERED_PATH));
      writeFileSync(join(dir, 'docs/benchmarks/preregistrations.json'), JSON.stringify({ schema_version: 1, experiments: [{ id: 'new-plan', preregistration: prereg, results: ['docs/benchmarks/new-plan/results/**'] }] }));
      writeFileSync(join(dir, LEDGER_PATH), JSON.stringify({ schema_version: 1, note: 'synthetic', label: ATTESTED, cutover: '2000-01-01T00:00:00.000Z', experiments: [] }));
      writeFileSync(join(dir, ATTESTATION_MAP_PATH), JSON.stringify({ schema_version: 1, note: 'synthetic', label: MAPPED, attestations: {}, exceptions: [] }));
      writeFileSync(join(dir, prereg), '# A new plan\n');
      git('init', '-q');
      git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'add', '-A');
      git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'Register');
      const run = (mode?: string, env: Record<string, string> = {}) => spawnSync(process.execPath, [join(import.meta.dir, '..', 'runner/prereg/prereg.ts'), ...(mode ? [mode] : [])], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, HE_CHECKS_BLOCK: '0', ...env } });
      for (const mode of [[], ['--public']]) {
        const bad = run(mode[0]);
        expect([mode, bad.status, bad.stderr]).toEqual([mode, 1, expect.stringContaining(`prereg-practices: new-plan: ${prereg}: no "## Eval loop" section`)]);
      }
      const passingCliPlan = plan('pass')
        .replace('## Pilot', [
          '## Stage 0',
          '',
          '- Stage-0 spend: $12',
          '- Unforced activation: 64%',
          '- Baseline pass rate: 48%',
          '- Plain-arm false-positive marker rate: 4%',
          '',
          '## Pilot',
        ].join('\n'))
        .replace('| plain | 20 | 0.6 |', '| plain | 50 | 0.6 |')
        .replace('| card | 20 | 0.6 |', [
          '| card | 50 | 0.6 |',
          '',
          '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
          '- Panel families: anthropic, google, xai',
        ].join('\n'));
      writeFileSync(join(dir, prereg), passingCliPlan);
      copyFileSync(join(ROOT, 'pass', 'plan-cost-receipt.json'), join(dir, 'docs/benchmarks/new-plan/plan-cost-receipt.json'));
      git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'add', '-A');
      git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'State the practices');
      for (const mode of [[], ['--public']]) {
        const ok = run(mode[0]);
        expect([mode, ok.status, ok.stdout]).toEqual([mode, 0, expect.stringContaining('prereg-practices: 1 new experiments checked, 0 grandfathered, 0 problems')]);
      }
      const state = (text: string) => {
        writeFileSync(join(dir, prereg), text);
        git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qam', 'Edit the plan');
      };
      state(passingCliPlan.replace('## What the result changes', '## Something else'));
      const wording = run('--public');
      expect([wording.status, wording.stdout]).toEqual([0, expect.stringContaining(`::warning file=${prereg},title=A preregistration or report misses a line::no "## What the result changes" section`)]);
      expect(wording.stdout).toContain('0 problems, 1 warnings');
      expect(run('--public', { HE_CHECKS_BLOCK: '1' }).status).toBe(1);
      state(passingCliPlan.replace('| card | 50 | 0.6 |', '| card | 50 | 0.5 |'));
      const judge = run('--public');
      expect([judge.status, judge.stderr]).toEqual([1, expect.stringContaining('the kappa bar must be at least 0.6')]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 20_000);
});

describe('a new run\'s results carry the call it settled and its spend', () => {
  test('a report with no Settled line fails', () => {
    expect(check([entry('missing-settled')]).problems).toEqual([{ id: 'missing-settled', file: 'missing-settled/report.md', problem: 'no "- **Settled:**" line naming the ship-or-kill call this result settled, or "none"' }]);
  });

  test('spend-internal.md without the meter spend line fails in the private check, and the public check does not read it', () => {
    expect(check([entry('missing-spend')]).problems).toEqual([{ id: 'missing-spend', file: 'missing-spend/spend-internal.md', problem: 'no "- **Meter spend:** $<n>" line' }]);
    expect(check([entry('missing-spend')], { spend: false }).problems).toEqual([]);
    expect(check([entry('missing-decision')]).problems.map(p => p.file)).toEqual(['missing-decision/PREREGISTRATION.md']);
  });
});

describe('a counted plan above $500 states its pilot-priced projection before it freezes', () => {
  const NO_SECTION = 'the plan is above $500 paid but has no "## Cost projection" section with its spend stop and its pilot-priced projection from scripts/plan-cost.ts';
  // The rule starts at COST_PROJECTION_FROM, after R78's 100-output floor, so these plans plan 50 labelled outputs per arm.
  const judged = (text: string) => text.replace('| plain | 20 | 0.6 |', '| plain | 50 | 0.6 |').replace('| card | 20 | 0.6 |', '| card | 50 | 0.6 |');
  const planProblems = (text: string, frozen = COST_PROJECTION_FROM) => planProblemsOn(judged(text), frozen);
  const checkAt = (frozen: string, name: string) => checkPractices([entry(name)], ROOT, { spend: true, grandfathered: new Set(), frozen: () => frozen }).problems.filter(p => !/R78 needs/.test(p.problem));

  test('a plan frozen before COST_PROJECTION_FROM is not asked for one', () => {
    expect(COST_PROJECTION_FROM).toBe('2026-11-23');
    expect(planProblems(plan('missing-cost-projection'), '2026-11-22')).toEqual([]);
    expect(checkAt('2026-11-22', 'missing-cost-projection')).toEqual([]);
  });

  test('missing the section fails above $500 and is not needed at $500', () => {
    expect(planProblems(plan('missing-cost-projection'))).toEqual([NO_SECTION]);
    expect(planProblems(plan('missing-cost-projection').replace('$1,200', '$500').replaceAll('$600 | $60', '$250 | $25').replace(/## Interim look[\s\S]*$/, ''))).toEqual([]);
  });

  test('each field is required, and a projection past the stop fails', () => {
    expect(planProblems(plan('pass').replace(/- Spend stop:.*\n/, ''))).toEqual(['"## Cost projection" has no "Spend stop: $<n>" field']);
    expect(planProblems(plan('pass').replace(/- Pilot-priced projection:.*\n/, ''))).toEqual(['"## Cost projection" has no "Pilot-priced projection: $<n>" field (the TOTAL scripts/plan-cost.ts printed from the pilot)']);
    expect(planProblems(plan('pass').replace(/- Projection receipt:.*\n/, ''))).toEqual(['"## Cost projection" has no "Projection receipt:" field naming the plan-cost receipt committed in the plan folder']);
    expect(planProblems(plan('pass').replace('- Pilot-priced projection: $980.40', '- Pilot-priced projection: $1,350'))).toEqual(['"## Cost projection": the pilot-priced projection $1350 passes the spend stop $1200; shrink the plan or raise the stop before it freezes']);
  });

  test('the committed receipt must exist, be priced in full and match the plan', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-practices-receipt-'));
    try {
      const folder = 'plan';
      mkdirSync(join(dir, folder));
      const receipt = JSON.parse(readFileSync(join(ROOT, 'pass', 'plan-cost-receipt.json'), 'utf8'));
      const write = (r: unknown) => writeFileSync(join(dir, folder, 'plan-cost-receipt.json'), JSON.stringify(r));
      const problems = (text = plan('pass')) => receiptProblems(text, folder, dir);
      expect(problems()).toEqual(['"## Cost projection" names the receipt plan-cost-receipt.json, which is not in the repository; commit scripts/plan-cost.ts\'s --out receipt in the plan folder']);
      write(receipt);
      expect(problems()).toEqual([]);
      expect(problems(plan('pass').replace('- Projection receipt: plan-cost-receipt.json', '- Projection receipt: plan/plan-cost-receipt.json'))).toEqual([]);
      write({ ...receipt, projection: { ...receipt.projection, total_usd: 1010 } });
      expect(problems()).toEqual(['"## Cost projection" says $980.4 but its receipt\'s total is $1010.00']);
      write({ ...receipt, stop_usd: 1500 });
      expect(problems()).toEqual(['"## Cost projection" says the spend stop is $1200 but its receipt priced against $1500']);
      write({ ...receipt, projection: { ...receipt.projection, unpriced: ['card'] } });
      expect(problems()).toEqual(['the projection receipt plan-cost-receipt.json leaves cells unpriced (card): every arm is priced from its own pilot before the plan freezes']);
      write({ schema: 'something-else' });
      expect(problems()).toEqual(['the projection receipt plan-cost-receipt.json is not a plan-cost/1 receipt']);
      expect(receiptProblems(plan('quick-look'), folder, dir)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('checkPractices reads the receipt beside each new plan', () => {
    expect(checkAt(COST_PROJECTION_FROM, 'missing-cost-projection')).toEqual([{ id: 'missing-cost-projection', file: 'missing-cost-projection/PREREGISTRATION.md', problem: NO_SECTION }]);
    expect(checkAt(COST_PROJECTION_FROM, 'pass')).toEqual([]);
  });
});
const MODERN = '2026-12-02';

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function modernMarkdown(overrides: {
  budget?: string;
  judge?: string;
  stage0?: string;
  pilotRows?: string;
  judgeRows?: string;
  judgeExtra?: string;
  interim?: string;
  cost?: string;
} = {}): string {
  const budget = overrides.budget ?? '$1,200';
  const judge = overrides.judge ?? 'openai/gpt-6.2-astra';
  const stage0 = overrides.stage0 ?? [
    '## Stage 0',
    '',
    '- Stage-0 spend: $12',
    '- Unforced activation: 64%',
    '- Baseline pass rate: 48%',
    '- Plain-arm false-positive marker rate: 4%',
  ].join('\n');
  const pilotRows = overrides.pilotRows ?? [
    '| plain | $600 | $60 |',
    '| card | $600 | $60 |',
  ].join('\n');
  const judgeRows = overrides.judgeRows ?? [
    '| Arm | Labelled outputs | Kappa bar |',
    '|---|---:|---:|',
    '| plain | 50 | 0.6 |',
    '| card | 50 | 0.6 |',
  ].join('\n');
  const judgeExtra = overrides.judgeExtra ?? [
    '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
    '- Panel families: anthropic, google, xai',
  ].join('\n');
  const interim = overrides.interim ?? (budget === '$1,200' ? [
    '## Interim look',
    '',
    '- Look at: 32 of 64 units',
    '- Stop bounds: stop if the two-sided 99% CI excludes 0',
  ].join('\n') : '');
  const cost = overrides.cost ?? (budget === '$1,200' ? [
    '## Cost projection',
    '',
    '- Spend stop: $1,200',
    '- Pilot-priced projection: $980.40',
    '- Projection receipt: plan-cost-receipt.json',
  ].join('\n') : '');

  return [
    '# Eval plan',
    '',
    '## Eval loop',
    '',
    '- Size: counted run',
    `- Paid budget: ${budget}`,
    `- Model judge: ${judge}`,
    '',
    '## What the result changes',
    '',
    '- **Card beats plain by >= 10 pp:** ship the card default.',
    '- **Null or regression:** keep plain and investigate.',
    '',
    stage0,
    '',
    '## Pilot',
    '',
    '| Arm | Arm budget | Pilot cap |',
    '|---|---:|---:|',
    pilotRows,
    '',
    '- **Part under test ran:** pilot transcripts confirm each arm invokes its expected path.',
    '- **Judge passes R78:** pilot outputs pass blind cross-family panel calibration.',
    '- **Tasks can be supplied:** pilot confirms all tasks build and start cleanly.',
    '',
    '## Judge check',
    '',
    judgeRows,
    '',
    judgeExtra,
    '',
    interim,
    '',
    cost,
    '',
  ].filter(Boolean).join('\n');
}

describe('Stage-0 mechanical smoke check (R139, from STAGE0_FROM)', () => {
  test('plans frozen before STAGE0_FROM are exempt; plans on or after STAGE0_FROM require Stage 0', () => {
    expect(STAGE0_FROM).toBe('2026-12-02');
    const noStage0 = modernMarkdown({ stage0: '' });
    expect(planProblemsOn(noStage0, '2026-12-01')).toEqual([]);
    expect(planProblemsOn(noStage0, MODERN)).toEqual([
      'no "## Stage 0" section recording the <$25 mechanical smoke check (>=50% unforced activation, <75% baseline ceiling, plain-arm FP <10% or >=40 pp lift) (R139)',
    ]);
    expect(planProblemsOn(modernMarkdown(), MODERN)).toEqual([]);
    expect(planProblemsOn(plan('quick-look'), MODERN)).toEqual([]);
  });

  test('enforces spend <$25, activation >=50%, baseline <75%, and plain-arm FP <10% or >=40 pp lift (including float boundary 0.60 - 0.20)', () => {
    expect(planProblemsOn(modernMarkdown({
      stage0: [
        '## Stage 0',
        '- Stage-0 spend: $25',
        '- Unforced activation: 49%',
        '- Baseline pass rate: 75%',
        '- Plain-arm false-positive marker rate: 12%',
      ].join('\n'),
    }), MODERN)).toEqual([
      '"## Stage 0" unforced activation 49% is below the 50% minimum (R139)',
      '"## Stage 0" baseline pass rate 75% must be below the 75% ceiling (R139)',
      '"## Stage 0" plain-arm false-positive marker rate 12% is at or above 10% and treatment-minus-control lift (37.0 pp) is below 40 pp (R139)',
      '"## Stage 0" spend $25 must be under $25 (R139)',
    ]);
    // 20% plain-arm FP passes when treatment activation is 60% (exact 40 pp lift under IEEE-754 0.60 - 0.20).
    expect(planProblemsOn(modernMarkdown({
      stage0: [
        '## Stage 0',
        '- Stage-0 spend: $24.99',
        '- Unforced activation: 60%',
        '- Baseline pass rate: 74.9%',
        '- Plain-arm false-positive marker rate: 20%',
      ].join('\n'),
    }), MODERN)).toEqual([]);
    expect(planProblemsOn(modernMarkdown({
      stage0: [
        '## Stage 0',
        '- Stage-0 spend: $24.50',
        '- Unforced activation: 59%',
        '- Baseline pass rate: 74%',
        '- Plain-arm false-positive marker rate: 20%',
      ].join('\n'),
    }), MODERN)).toEqual([
      '"## Stage 0" plain-arm false-positive marker rate 20% is at or above 10% and treatment-minus-control lift (39.0 pp) is below 40 pp (R139)',
    ]);
  });

  test('rejects comparator qualifiers and negative dollar amounts in Stage-0 and budget fields', () => {
    expect(percent('64%')).toBe(64);
    expect(percent('64% (target >=50%)')).toBe(64);
    expect(percent('observed 0% (<10% ceiling)')).toBe(0);
    for (const bad of ['>=50%', '<50%', '<75%', '<10%', '<= 10%', 'at least 50%', 'at most 10%', 'under 10%', 'below 75%', 'target 60%', 'max 10%', 'up to 10%']) {
      expect(percent(bad)).toBeNull();
    }
    const qualified = modernMarkdown({
      stage0: [
        '## Stage 0',
        '- Stage-0 spend: <$20',
        '- Unforced activation: >= 50%',
        '- Baseline pass rate: < 75%',
        '- Plain-arm false-positive marker rate: at most 10%',
      ].join('\n'),
    });
    expect(planProblemsOn(qualified, MODERN)).toEqual([
      '"## Stage 0" has no observed "Unforced activation: <n>%" field (R139)',
      '"## Stage 0" has no observed "Baseline pass rate: <n>%" (or "Baseline ceiling: <n>%") field (R139)',
      '"## Stage 0" has no observed "Plain-arm false-positive marker rate: <n>%" field (R139)',
      '"## Stage 0" has no "Stage-0 spend: $<n>" field under $25 (R139)',
    ]);
    // Negative dollar amounts are rejected (never parsed as positive by skipping "-").
    expect(planProblemsOn(modernMarkdown({
      stage0: [
        '## Stage 0',
        '- Stage-0 spend: -$5',
        '- Unforced activation: 64%',
        '- Baseline pass rate: 48%',
        '- Plain-arm false-positive marker rate: 4%',
      ].join('\n'),
    }), MODERN)).toEqual([
      '"## Stage 0" has no "Stage-0 spend: $<n>" field under $25 (R139)',
    ]);
    expect(planProblemsOn(plan('quick-look').replace('$60\n', '-$60\n'), BEFORE)).toEqual([
      '"## Eval loop" has no "Paid budget: $<n>" field',
    ]);
  });

  test('verifies committed stage0/1 receipt, sha256 pin, value agreement, and symlink rejection (in-folder and escaping)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-stage0-receipt-'));
    try {
      const folder = 'plan';
      mkdirSync(join(dir, folder), { recursive: true });
      const receipt = {
        schema: 'stage0/1',
        unforced_activation_rate: 0.64,
        baseline_pass_rate: 0.48,
        plain_arm_fp_rate: 0.04,
        spend_usd: 12,
      };
      const raw = JSON.stringify(receipt);
      const sha = sha256Hex(raw);
      writeFileSync(join(dir, folder, 'stage0.json'), raw);
      const md = modernMarkdown({
        stage0: [
          '## Stage 0',
          '- Stage-0 spend: $12',
          '- Unforced activation: 64%',
          '- Baseline pass rate: 48%',
          '- Plain-arm false-positive marker rate: 4%',
          '- Stage-0 receipt: stage0.json',
          `- Stage-0 receipt sha256: ${sha}`,
        ].join('\n'),
      });
      expect(stage0ReceiptProblems(md, folder, dir, MODERN)).toEqual([]);
      expect(stage0ReceiptProblems(md.replace(sha, '0'.repeat(64)), folder, dir, MODERN)).toEqual([
        `"## Stage 0" Stage-0 receipt stage0.json has sha256 ${sha}, not the declared ${'0'.repeat(64)} (R139)`,
      ]);
      // Tampered values mismatch Markdown.
      writeFileSync(join(dir, folder, 'stage0.json'), JSON.stringify({ ...receipt, unforced_activation_rate: 0.72 }));
      expect(stage0ReceiptProblems(md.replace(/- Stage-0 receipt sha256:.*\n?/, ''), folder, dir, MODERN)).toEqual([
        '"## Stage 0" says unforced activation 64.0% but receipt stage0.json records 72.0% (R139)',
      ]);
      // Receipt boundary violations fail even without Markdown discrepancy.
      writeFileSync(join(dir, folder, 'stage0.json'), JSON.stringify({ ...receipt, unforced_activation_rate: 0.6, plain_arm_fp_rate: 0.2, spend_usd: 24.5 }));
      expect(stage0ReceiptProblems(md
        .replace('- Unforced activation: 64%', '- Unforced activation: 60%')
        .replace('- Plain-arm false-positive marker rate: 4%', '- Plain-arm false-positive marker rate: 20%')
        .replace('- Stage-0 spend: $12', '- Stage-0 spend: $24.50')
        .replace(/- Stage-0 receipt sha256:.*\n?/, ''), folder, dir, MODERN)).toEqual([]);
      writeFileSync(join(dir, folder, 'stage0.json'), 'null');
      expect(stage0ReceiptProblems(md.replace(/- Stage-0 receipt sha256:.*\n?/, ''), folder, dir, MODERN)).toEqual([
        'the Stage-0 receipt stage0.json is not a stage0/1 receipt with rates in [0, 1] (R139)',
      ]);
      // Out-of-folder symlink AND in-folder symlink AND symlinked parent dir are all rejected (lstatSync).
      writeFileSync(join(dir, 'outside.json'), raw);
      writeFileSync(join(dir, folder, 'real-stage0.json'), raw);
      symlinkSync(join(dir, 'outside.json'), join(dir, folder, 'escape.json'));
      symlinkSync(join(dir, folder, 'real-stage0.json'), join(dir, folder, 'in-folder-link.json'));
      mkdirSync(join(dir, folder, 'real-sub'));
      writeFileSync(join(dir, folder, 'real-sub', 'stage0.json'), raw);
      symlinkSync(join(dir, folder, 'real-sub'), join(dir, folder, 'link-sub'));
      mkdirSync(join(dir, folder, 'dir-receipt.json'));
      for (const badPath of ['escape.json', 'in-folder-link.json', 'link-sub/stage0.json', 'dir-receipt.json']) {
        expect(stage0ReceiptProblems(md.replace('stage0.json', badPath).replace(/- Stage-0 receipt sha256:.*\n?/, ''), folder, dir, MODERN)).toEqual([
          `"## Stage 0" names an invalid Stage-0 receipt path ${badPath} (R139)`,
        ]);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('CommonMark fenced blocks require matching fence char and length so nested backticks cannot break out', () => {
    const wrapped = [
      '# Run',
      '',
      '````markdown',
      '```',
      modernMarkdown(),
      '````',
      '',
    ].join('\n');
    expect(planProblemsOn(wrapped, MODERN)).toEqual([
      'no "## Eval loop" section declaring Size (counted run or quick look), Paid budget and Model judge',
    ]);
    // A fence with trailing info text on a supposed closing line does not close the fence.
    const fakeClose = [
      '# Run',
      '',
      '```markdown',
      '```not-a-close',
      modernMarkdown(),
      '```',
      '',
    ].join('\n');
    expect(planProblemsOn(fakeClose, MODERN)).toEqual([
      'no "## Eval loop" section declaring Size (counted run or quick look), Paid budget and Model judge',
    ]);
  });
});

describe('per-arm and per-pairing judge minimums and pilot hygiene (R78, from JUDGE_PER_ARM_FROM)', () => {
  test('requires >=20 labelled outputs per arm, or >=25 per pairing across >=2 pairings with >=10 per arm', () => {
    expect(JUDGE_PER_ARM_FROM).toBe('2026-12-02');
    // 6 arms at 18 each = 108 >= 100 total, but < 20/arm!
    const sixArmsLow = modernMarkdown({
      budget: '$480',
      pilotRows: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'].map(a => `| ${a} | $80 | $8 |`).join('\n'),
      judgeRows: [
        '| Arm | Labelled outputs | Kappa bar |',
        '|---|---:|---:|',
        ...['a1', 'a2', 'a3', 'a4', 'a5', 'a6'].map(a => `| ${a} | 18 | 0.6 |`),
      ].join('\n'),
    });
    expect(planProblemsOn(sixArmsLow, '2026-12-01')).toEqual([]);
    expect(planProblemsOn(sixArmsLow, MODERN)).toHaveLength(6);

    // 2 pairings across 6 arms (3 arms per pairing, 18 each -> 54 per pairing >= 25, 18 per arm >= 10, 108 total >= 100).
    const sixArmsPaired = modernMarkdown({
      budget: '$480',
      judge: 'openai/gpt-6.2-astra + anthropic/claude-opus-5-5',
      pilotRows: ['a1', 'a2', 'a3', 'b1', 'b2', 'b3'].map(a => `| ${a} | $80 | $8 |`).join('\n'),
      judgeRows: [
        '| Arm | Labelled outputs | Kappa bar | Judge pairing |',
        '|---|---:|---:|---|',
        '| a1 | 18 | 0.6 | claude/astra |',
        '| a2 | 18 | 0.6 | claude/astra |',
        '| a3 | 18 | 0.6 | claude/astra |',
        '| b1 | 18 | 0.6 | openai/opus |',
        '| b2 | 18 | 0.6 | openai/opus |',
        '| b3 | 18 | 0.6 | openai/opus |',
      ].join('\n'),
      judgeExtra: [
        '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
        '- Panel families: google, xai, deepseek',
      ].join('\n'),
    });
    expect(planProblemsOn(sixArmsPaired, MODERN)).toEqual([]);

    // Single shared pairing does NOT waive the 20/arm floor.
    const singlePairing = modernMarkdown({
      budget: '$480',
      pilotRows: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'].map(a => `| ${a} | $80 | $8 |`).join('\n'),
      judgeRows: [
        '| Arm | Labelled outputs | Kappa bar | Judge pairing |',
        '|---|---:|---:|---|',
        ...['a1', 'a2', 'a3', 'a4', 'a5', 'a6'].map(a => `| ${a} | 18 | 0.6 | claude/astra |`),
      ].join('\n'),
    });
    expect(planProblemsOn(singlePairing, MODERN).some(p => p.includes('a single shared pairing does not waive the per-arm floor'))).toBe(true);

    // Same-family pairing is rejected.
    const selfJudge = sixArmsPaired.replace('| a1 | 18 | 0.6 | claude/astra |', '| a1 | 18 | 0.6 | claude/opus |');
    expect(planProblemsOn(selfJudge, MODERN).some(p => p.includes('to grade its own model family'))).toBe(true);
  });

  test('rejects duplicate arm rows in ## Pilot (case-insensitive)', () => {
    const dupPilot = modernMarkdown({
      budget: '$1,200',
      pilotRows: [
        '| plain | $400 | $40 |',
        '| Plain | $400 | $40 |',
        '| card | $400 | $40 |',
      ].join('\n'),
    });
    expect(planProblemsOn(dupPilot, MODERN)).toContain(
      '"## Pilot" has more than one row for arm "Plain": one row per arm (R111)',
    );
  });
});

describe('R138 family-weighted majority, independent panel families, and can\'t-tell cap', () => {
  test('familyWeightedMajority canonicalizes aliases, splits weight per family, and throws on unknown/multi-family', () => {
    expect(FAMILY_WEIGHTED_FROM).toBe('2026-12-02');
    // 2 Google voters share 1.0 weight (0.5 each) against 1 OpenAI (1.0) and 1 Anthropic (1.0).
    const res = familyWeightedMajority([
      { family: 'google', model: 'gemini-4-neon', label: 'pass' },
      { family: 'Gemini', model: 'gemini-4-carbon', label: 'pass' },
      { family: 'openai', model: 'gpt-6.2-astra', label: 'fail' },
      { family: 'Claude', model: 'claude-opus-5-5', label: 'fail' },
    ]);
    expect(res.label).toBe('fail');
    expect(res.tie).toBe(false);
    expect(res.total_weight).toBe(3);
    expect(res.weights.pass).toBeCloseTo(1, 10);
    expect(res.weights.fail).toBeCloseTo(2, 10);

    // Exact 2-vs-2 family tie resolves to "can't tell".
    const tie = familyWeightedMajority([
      { family: 'google', label: 'pass' },
      { family: 'x-ai', label: 'pass' },
      { family: 'openai', label: 'fail' },
      { family: 'anthropic', label: 'fail' },
    ]);
    expect(tie.label).toBe("can't tell");
    expect(tie.tie).toBe(true);

    // Unknown or multi-family voter fails loudly.
    expect(() => familyWeightedMajority([{ family: 'mystery-lab', label: 'pass' }])).toThrow(/unknown provider family/);
    expect(() => familyWeightedMajority([{ family: 'google + openai', label: 'pass' }])).toThrow(/ambiguous multi-family/);
  });

  test('disallows bare R138 and negated/raw-majority wording in Panel weighting', () => {
    for (const bad of [
      'R138',
      'per R138',
      'raw majority (R138)',
      'simple majority',
      '1 vote per model',
      'not family-weighted',
      'without family-weighted majority',
      'instead of family-weighted majority, use equal-model voting',
    ]) {
      const md = modernMarkdown({
        judgeExtra: [
          `- Panel weighting: ${bad}`,
          '- Panel families: anthropic, google, xai',
        ].join('\n'),
      });
      expect(planProblemsOn(md, MODERN)).toEqual([
        '"## Judge check" has no "Panel weighting:" field specifying family-weighted majority (1 vote per provider family; ties count as "can\'t tell") (R138)',
      ]);
    }
  });

  test('excludes all families of multi-model and per-pairing judges, supports per-arm panels, and requires >=3 distinct families', () => {
    expect(providerFamilies('openai/gpt-6.2-astra + anthropic/claude-opus-5-5')).toEqual(['openai', 'anthropic']);
    expect(providerFamily('GPT-6.2 Astra (runs use Claude Opus 5.5)')).toBe('openai');
    expect(providerFamily('unknown-model-v1')).toBeNull();

    // Multi-model judge excludes BOTH families from a shared panel.
    const multiBad = modernMarkdown({
      judge: 'anthropic/claude-opus-5-5 + openai/gpt-6.2-astra',
      judgeExtra: [
        '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
        '- Panel families: openai, google, xai',
      ].join('\n'),
    });
    expect(planProblemsOn(multiBad, MODERN)).toEqual([
      '"## Judge check" panel_families includes the judge\'s own provider family "openai"; exclude the judge\'s family and seat an independent replacement family (R138)',
    ]);

    // Per-pairing arm judges exclude every arm's judge from a shared panel.
    const pairingSharedBad = modernMarkdown({
      judge: 'openai/gpt-6.2-astra',
      judgeRows: [
        '| Arm | Labelled outputs | Kappa bar | Judge pairing | Judge model |',
        '|---|---:|---:|---|---|',
        '| plain | 50 | 0.6 | claude/astra | openai/gpt-6.2-astra |',
        '| card | 50 | 0.6 | openai/opus | anthropic/claude-opus-5-5 |',
      ].join('\n'),
      judgeExtra: [
        '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
        '- Panel families: anthropic, google, xai',
      ].join('\n'),
    });
    expect(planProblemsOn(pairingSharedBad, MODERN)).toEqual([
      '"## Judge check" panel_families includes the judge\'s own provider family "anthropic"; exclude the judge\'s family and seat an independent replacement family (R138)',
    ]);

    // Per-arm Panel families column lets each arm exclude its own arm judge.
    const perArmPanelsGood = modernMarkdown({
      judge: 'openai/gpt-6.2-astra + anthropic/claude-opus-5-5',
      judgeRows: [
        '| Arm | Labelled outputs | Kappa bar | Judge pairing | Judge model | Panel families |',
        '|---|---:|---:|---|---|---|',
        '| plain | 50 | 0.6 | claude/astra | openai/gpt-6.2-astra | anthropic, google, xai |',
        '| card | 50 | 0.6 | openai/opus | anthropic/claude-opus-5-5 | openai, google, deepseek |',
      ].join('\n'),
      judgeExtra: '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
    });
    expect(planProblemsOn(perArmPanelsGood, MODERN)).toEqual([]);

    // Neon + Carbon + Opus is 3 models but only 2 distinct families (google + anthropic) -> MUST seat a 4th family!
    const twoDistinctFamilies = modernMarkdown({
      judgeExtra: [
        '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
        '- Panel families: google/gemini-4-neon, google/gemini-4-carbon, anthropic/claude-opus-5-5',
      ].join('\n'),
    });
    expect(planProblemsOn(twoDistinctFamilies, MODERN).some(p => p.includes('only 2 distinct provider families'))).toBe(true);

    // Seating a 4th family (xai, deepseek, or meta) passes.
    const fourModelsThreeFamilies = modernMarkdown({
      judgeExtra: [
        '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
        '- Panel families: google/gemini-4-neon, google/gemini-4-carbon, anthropic/claude-opus-5-5, xai/grok-4.7',
      ].join('\n'),
    });
    expect(planProblemsOn(fourModelsThreeFamilies, MODERN)).toEqual([]);

    // Multi-family string in a single panel_families token is rejected.
    const smuggled = modernMarkdown({
      judgeExtra: [
        '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
        '- Panel families: anthropic/google, xai',
      ].join('\n'),
    });
    expect(planProblemsOn(smuggled, MODERN).some(p => p.includes('names multiple families'))).toBe(true);

    // Unknown judge model fails closed.
    const unknownJudge = modernMarkdown({ judge: 'custom-unrecognized-judge-v1' });
    expect(planProblemsOn(unknownJudge, MODERN).some(p => p.includes('cannot resolve provider family from judge model'))).toBe(true);
  });

  test('enforces <=15% can\'t-tell cap (percent or decimal) and rejects qualifiers in observed fraction', () => {
    const okPctCap = modernMarkdown({
      judgeExtra: [
        '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
        '- Panel families: anthropic, google, meta',
        '- Can\'t tell cap: <= 12%',
        '- Can\'t tell fraction: 12%',
      ].join('\n'),
    });
    expect(planProblemsOn(okPctCap, MODERN)).toEqual([]);

    // Decimal cap (<= 0.12) also works.
    expect(planProblemsOn(okPctCap.replace('<= 12%', '<= 0.12'), MODERN)).toEqual([]);

    const overCap = okPctCap.replace('- Can\'t tell fraction: 12%', '- Can\'t tell fraction: 13%');
    expect(planProblemsOn(overCap, MODERN)).toEqual([
      '"## Judge check" dropped "can\'t tell" fraction 13.0% exceeds the 12.0% calibration ceiling (R138)',
    ]);

    const over15Cap = okPctCap.replace('- Can\'t tell cap: <= 12%', '- Can\'t tell cap: 20%');
    expect(planProblemsOn(over15Cap, MODERN).some(p => p.includes('at most 15%'))).toBe(true);

    const qualifiedObs = okPctCap.replace('- Can\'t tell fraction: 12%', '- Can\'t tell fraction: <= 10%');
    expect(planProblemsOn(qualifiedObs, MODERN)).toEqual([
      '"## Judge check" "Can\'t tell fraction:" must be an observed percentage or rate in [0, 15%] (R138)',
    ]);
  });
});

describe('stratified IPW kappa, abstention rejection, multiclass parity, and rescore invariance (R78, R138)', () => {
  const stratMarkdown = (receiptName: string, extraLines: string[] = [], tableRows?: string) => modernMarkdown({
    judgeRows: tableRows ?? [
      '| Arm | Labelled outputs | Kappa bar |',
      '|---|---:|---:|',
      '| plain | 50 | 0.6 |',
      '| card | 50 | 0.6 |',
    ].join('\n'),
    judgeExtra: [
      '- Sampling: stratified',
      '- IPW kappa bar: 0.6',
      '- Per-arm FP/FN parity: reported per arm from panel confusion counts',
      '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
      '- Panel families: anthropic, google, xai',
      `- Judge check receipt: ${receiptName}`,
      ...extraLines,
    ].join('\n'),
  });

  const unstratMarkdown = (receiptName: string, extraLines: string[] = [], tableRows?: string) => modernMarkdown({
    judgeRows: tableRows ?? [
      '| Arm | Labelled outputs | Kappa bar |',
      '|---|---:|---:|',
      '| plain | 50 | 0.6 |',
      '| card | 50 | 0.6 |',
    ].join('\n'),
    judgeExtra: [
      '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
      '- Panel families: anthropic, google, xai',
      `- Judge check receipt: ${receiptName}`,
      ...extraLines,
    ].join('\n'),
  });

  test('ipwKappa catches stratified kappa inflation and accepts exact 0.60 boundary under float epsilon', () => {
    const inflated = ipwKappa([
      { name: 'oversampled-hard', population_n: 80, sample_n: 60, confusion: { pass: { pass: 29, fail: 1 }, fail: { pass: 1, fail: 29 } } },
      { name: 'dominant-easy', population_n: 920, sample_n: 40, confusion: { pass: { pass: 14, fail: 6 }, fail: { pass: 6, fail: 14 } } },
    ]);
    expect('problem' in inflated).toBe(false);
    if (!('problem' in inflated)) {
      expect(inflated.raw_kappa).toBeGreaterThan(0.6);
      expect(inflated.ipw_kappa).toBeLessThan(0.6);
    }
    // Exact mathematical kappa = 0.60 where IEEE-754 gives 0.5999999999999999.
    const boundary = confusionKappa({ pass: { pass: 17, fail: 6 }, fail: { pass: 9, fail: 72 } });
    expect('problem' in boundary).toBe(false);
    if (!('problem' in boundary)) expect(boundary.kappa).toBeCloseTo(0.6, 12);

    const dir = mkdtempSync(join(tmpdir(), 'he-judge-boundary-'));
    try {
      mkdirSync(join(dir, 'plan'));
      writeFileSync(join(dir, 'plan', 'boundary.json'), JSON.stringify({
        schema: 'judge-check/1',
        cant_tell_fraction: 0.04,
        confusion: { pass: { pass: 34, fail: 12 }, fail: { pass: 18, fail: 144 } },
        per_arm_confusion: {
          plain: { pass: { pass: 17, fail: 6 }, fail: { pass: 9, fail: 72 } },
          card: { pass: { pass: 17, fail: 6 }, fail: { pass: 9, fail: 72 } },
        },
      }));
      const md = unstratMarkdown('boundary.json', [], [
        '| Arm | Labelled outputs | Kappa bar |',
        '|---|---:|---:|',
        '| plain | 104 | 0.6 |',
        '| card | 104 | 0.6 |',
      ].join('\n'));
      expect(judgeReceiptProblems(md, 'plan', dir, MODERN)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('rejects abstention labels inside confusion matrices and reconciles cant_tell_count/total_presented', () => {
    for (const label of ["can't tell", 'cant_tell', 'abstain', 'dropped', 'unsure', 'n/a', 'undecided', 'tie']) {
      const res = confusionKappa({
        pass: { pass: 40, fail: 2, [label]: 3 },
        fail: { pass: 2, fail: 40, [label]: 3 },
        [label]: { pass: 0, fail: 0, [label]: 10 },
      });
      expect('problem' in res).toBe(true);
      if ('problem' in res) expect(res.problem).toContain('abstention label');
    }
    const dir = mkdtempSync(join(tmpdir(), 'he-judge-abstain-'));
    try {
      mkdirSync(join(dir, 'plan'));
      const basePerArm = {
        plain: { tp: 34, fp: 1, tn: 14, fn: 1 },
        card: { tp: 34, fp: 2, tn: 13, fn: 1 },
      };
      // Consistent cant_tell_count (10 / 110 = 9.09%) and total_presented (110) passes.
      writeFileSync(join(dir, 'plan', 'ok-counts.json'), JSON.stringify({
        schema: 'judge-check/1',
        cant_tell_fraction: 0.091,
        cant_tell_count: 10,
        total_presented: 110,
        per_arm_fp_fn: basePerArm,
      }));
      expect(judgeReceiptProblems(unstratMarkdown('ok-counts.json'), 'plan', dir, MODERN)).toEqual([]);

      // Contradictory cant_tell_count (25 / 125 = 20%) while claiming cant_tell_fraction=0.05 fails!
      writeFileSync(join(dir, 'plan', 'bad-counts.json'), JSON.stringify({
        schema: 'judge-check/1',
        cant_tell_fraction: 0.05,
        cant_tell_count: 25,
        total_presented: 125,
        per_arm_fp_fn: basePerArm,
      }));
      const errs = judgeReceiptProblems(unstratMarkdown('bad-counts.json'), 'plan', dir, MODERN);
      expect(errs.some(p => p.includes('does not match cant_tell_count/(labelled+cant_tell_count)'))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('enforces mandatory arm tags on stratified multi-arm strata, per-arm IPW bars, and single-arm stratified direct checks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-judge-strat-arms-'));
    try {
      mkdirSync(join(dir, 'plan'));
      // Multi-arm stratified receipt WITHOUT arm tags on strata is REJECTED even when per_arm_fp_fn is supplied.
      const untaggedStrata: StratifiedStratum[] = [
        { name: 'hard', population_n: 200, sample_n: 50, confusion: { pass: { pass: 34, fail: 1 }, fail: { pass: 1, fail: 14 } } },
        { name: 'easy', population_n: 800, sample_n: 50, confusion: { pass: { pass: 34, fail: 2 }, fail: { pass: 1, fail: 13 } } },
      ];
      writeFileSync(join(dir, 'plan', 'untagged.json'), JSON.stringify({
        schema: 'judge-check/1',
        sampling: 'stratified',
        cant_tell_fraction: 0.05,
        strata: untaggedStrata,
        per_arm_fp_fn: {
          plain: { tp: 34, fp: 1, tn: 14, fn: 1 },
          card: { tp: 34, fp: 2, tn: 13, fn: 1 },
        },
      }));
      expect(judgeReceiptProblems(stratMarkdown('untagged.json'), 'plan', dir, MODERN)).toEqual([
        'the judge-check receipt untagged.json strata must tag every stratum with its "arm" to verify per-arm IPW kappa bars and per-arm floors (R78)',
      ]);

      // Arm-tagged strata passes when both arms clear their per-arm raw/IPW bars and parity (even when per_arm_fp_fn is omitted!).
      const taggedStrata: StratifiedStratum[] = [
        { arm: 'plain', name: 'hard', population_n: 100, sample_n: 25, confusion: { pass: { pass: 17, fail: 1 }, fail: { pass: 0, fail: 7 } } },
        { arm: 'plain', name: 'easy', population_n: 400, sample_n: 25, confusion: { pass: { pass: 17, fail: 0 }, fail: { pass: 1, fail: 7 } } },
        { arm: 'card', name: 'hard', population_n: 100, sample_n: 25, confusion: { pass: { pass: 17, fail: 1 }, fail: { pass: 0, fail: 7 } } },
        { arm: 'card', name: 'easy', population_n: 400, sample_n: 25, confusion: { pass: { pass: 17, fail: 1 }, fail: { pass: 1, fail: 6 } } },
      ];
      writeFileSync(join(dir, 'plan', 'tagged-ok.json'), JSON.stringify({
        schema: 'judge-check/1',
        sampling: 'stratified',
        judge_model: 'openai/gpt-6.2-astra',
        panel_weighting: 'family-weighted-majority',
        panel_families: ['anthropic', 'google', 'xai'],
        cant_tell_fraction: 0.05,
        strata: taggedStrata,
      }));
      expect(judgeReceiptProblems(stratMarkdown('tagged-ok.json'), 'plan', dir, MODERN)).toEqual([]);

      // Per-arm IPW bar catches one arm failing its IPW bar even when pooled IPW kappa passes!
      const badCardIpw: StratifiedStratum[] = [
        { arm: 'plain', name: 'hard', population_n: 100, sample_n: 25, confusion: { pass: { pass: 12, fail: 0 }, fail: { pass: 0, fail: 13 } } },
        { arm: 'plain', name: 'easy', population_n: 400, sample_n: 25, confusion: { pass: { pass: 12, fail: 0 }, fail: { pass: 0, fail: 13 } } },
        { arm: 'card', name: 'hard', population_n: 40, sample_n: 30, confusion: { pass: { pass: 15, fail: 0 }, fail: { pass: 0, fail: 15 } } },
        { arm: 'card', name: 'easy', population_n: 460, sample_n: 20, confusion: { pass: { pass: 7, fail: 3 }, fail: { pass: 3, fail: 7 } } },
      ];
      writeFileSync(join(dir, 'plan', 'card-ipw-fail.json'), JSON.stringify({
        schema: 'judge-check/1',
        sampling: 'stratified',
        cant_tell_fraction: 0.05,
        strata: badCardIpw,
      }));
      const cardIpwErrs = judgeReceiptProblems(stratMarkdown('card-ipw-fail.json'), 'plan', dir, MODERN);
      expect(cardIpwErrs.some(p => p.includes('strata for arm "card" has IPW kappa') && p.includes('below its 0.6 bar'))).toBe(true);

      // Single-arm stratified plan without arm tags checks the single arm's own floor/raw/IPW bar directly.
      const singleArmMd = modernMarkdown({
        budget: '$400',
        pilotRows: '| solo | $400 | $40 |',
        judgeRows: [
          '| Arm | Labelled outputs | Kappa bar | IPW kappa bar |',
          '|---|---:|---:|---:|',
          '| solo | 100 | 0.6 | 0.7 |',
        ].join('\n'),
        judgeExtra: [
          '- Sampling: stratified',
          '- Per-arm FP/FN parity: single arm only',
          '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
          '- Panel families: anthropic, google, xai',
          '- Judge check receipt: single-arm-strat.json',
        ].join('\n'),
      });
      writeFileSync(join(dir, 'plan', 'single-arm-strat.json'), JSON.stringify({
        schema: 'judge-check/1',
        sampling: 'stratified',
        cant_tell_fraction: 0.04,
        strata: [
          { name: 'hard', population_n: 200, sample_n: 50, confusion: { pass: { pass: 23, fail: 2 }, fail: { pass: 2, fail: 23 } } },
          { name: 'easy', population_n: 800, sample_n: 50, confusion: { pass: { pass: 22, fail: 3 }, fail: { pass: 3, fail: 22 } } },
        ],
      }));
      expect(planProblemsOn(singleArmMd, MODERN)).toEqual([]);
      // Needs arm tags when hasPerArmIpwBars is set (because IPW kappa bar column is per-arm); add arm tag and verify!
      expect(judgeReceiptProblems(singleArmMd, 'plan', dir, MODERN).some(p => p.includes('tag every stratum with its "arm"'))).toBe(true);
      const singleArmTopIpw = singleArmMd
        .replace('| Arm | Labelled outputs | Kappa bar | IPW kappa bar |', '| Arm | Labelled outputs | Kappa bar |')
        .replace('|---|---:|---:|---:|', '|---|---:|---:|')
        .replace('| solo | 100 | 0.6 | 0.7 |', '| solo | 100 | 0.6 |')
        .replace('- Sampling: stratified', '- Sampling: stratified\n- IPW kappa bar: 0.7');
      expect(judgeReceiptProblems(singleArmTopIpw, 'plan', dir, MODERN)).toEqual([]);

      // Stratified plan with receipt sampling="unstratified" is rejected.
      writeFileSync(join(dir, 'plan', 'contradict-sampling.json'), JSON.stringify({
        schema: 'judge-check/1',
        sampling: 'unstratified',
        cant_tell_fraction: 0.05,
        strata: taggedStrata,
      }));
      expect(judgeReceiptProblems(stratMarkdown('contradict-sampling.json'), 'plan', dir, MODERN)).toContain(
        'the judge-check receipt contradict-sampling.json declares sampling="unstratified" but the plan specifies stratified sampling (R78)',
      );
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('enforces zero-support dummy class stripping AND true multiclass one-vs-rest parity + rescore invariance', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-judge-multiclass-'));
    try {
      mkdirSync(join(dir, 'plan'));
      // Zero-support 3rd dummy class CANNOT bypass binary FPR parity (plain FPR=1/15=6.7%, card FPR=5/15=33.3% -> 26.7 pp gap).
      writeFileSync(join(dir, 'plan', 'dummy-3rd.json'), JSON.stringify({
        schema: 'judge-check/1',
        cant_tell_fraction: 0.05,
        per_arm_confusion: {
          plain: {
            pass: { pass: 34, fail: 1, dummy: 0 },
            fail: { pass: 1, fail: 14, dummy: 0 },
            dummy: { pass: 0, fail: 0, dummy: 0 },
          },
          card: {
            pass: { pass: 34, fail: 5, dummy: 0 },
            fail: { pass: 1, fail: 10, dummy: 0 },
            dummy: { pass: 0, fail: 0, dummy: 0 },
          },
        },
      }));
      expect(judgeReceiptProblems(unstratMarkdown('dummy-3rd.json'), 'plan', dir, MODERN)).toEqual([
        'the judge-check receipt dummy-3rd.json per-arm FPR spread 26.7 pp exceeds the 20.0 pp parity bound (R78)',
      ]);

      // True 3-class active confusion matrices: balanced passes.
      const mcBalanced = {
        plain: {
          good: { good: 16, ok: 1, bad: 0 },
          ok: { good: 1, ok: 15, bad: 1 },
          bad: { good: 0, ok: 1, bad: 15 },
        },
        card: {
          good: { good: 16, ok: 1, bad: 0 },
          ok: { good: 1, ok: 15, bad: 1 },
          bad: { good: 0, ok: 1, bad: 15 },
        },
      };
      writeFileSync(join(dir, 'plan', 'mc-ok.json'), JSON.stringify({
        schema: 'judge-check/1',
        cant_tell_fraction: 0.04,
        per_arm_confusion: mcBalanced,
      }));
      expect(judgeReceiptProblems(unstratMarkdown('mc-ok.json'), 'plan', dir, MODERN)).toEqual([]);

      // True 3-class skewed: class "bad" has high FNR on card (6/16 = 37.5%) vs plain (1/16 = 6.3%) -> 31.3 pp spread -> FAILS!
      const mcSkewed = {
        plain: mcBalanced.plain,
        card: {
          good: { good: 16, ok: 1, bad: 1 },
          ok: { good: 1, ok: 15, bad: 5 },
          bad: { good: 0, ok: 1, bad: 10 },
        },
      };
      writeFileSync(join(dir, 'plan', 'mc-skewed.json'), JSON.stringify({
        schema: 'judge-check/1',
        cant_tell_fraction: 0.04,
        per_arm_confusion: mcSkewed,
      }));
      const mcSkewErrs = judgeReceiptProblems(unstratMarkdown('mc-skewed.json'), 'plan', dir, MODERN);
      expect(mcSkewErrs.some(p => p.includes('class "bad" per-arm FNR spread') && p.includes('exceeds the 20.0 pp parity bound'))).toBe(true);

      // Multiclass cannot be rescored with binary rescored_per_arm_fp_fn.
      writeFileSync(join(dir, 'plan', 'mc-bad-bin-rescore.json'), JSON.stringify({
        schema: 'judge-check/1',
        cant_tell_fraction: 0.04,
        per_arm_confusion: mcSkewed,
        skewed_strata_rescored: true,
        skewed_strata_rescore_note: 'attempted binary rescore on 3-class matrix',
        rescored_per_arm_fp_fn: {
          plain: { tp: 34, fp: 1, tn: 14, fn: 1 },
          card: { tp: 34, fp: 1, tn: 14, fn: 1 },
        },
      }));
      expect(judgeReceiptProblems(unstratMarkdown('mc-bad-bin-rescore.json'), 'plan', dir, MODERN).some(
        p => p.includes('is non-binary and cannot be rescored with binary rescored_per_arm_fp_fn'),
      )).toBe(true);

      // Multiclass rescore that PRESERVES judge predicted row totals (card good=18, ok=21, bad=11) passes!
      writeFileSync(join(dir, 'plan', 'mc-rescore-ok.json'), JSON.stringify({
        schema: 'judge-check/1',
        cant_tell_fraction: 0.04,
        per_arm_confusion: mcSkewed,
        skewed_strata_rescored: true,
        skewed_strata_rescore_note: 'full 3-family panel rescored skewed "ok"->"bad" discrepancies',
        rescored_per_arm_confusion: {
          plain: mcBalanced.plain,
          card: {
            good: { good: 16, ok: 1, bad: 1 }, // row sum = 18 (unchanged)
            ok: { good: 1, ok: 19, bad: 1 },   // row sum = 21 (unchanged; 4 panel labels flipped bad->ok)
            bad: { good: 0, ok: 1, bad: 10 },  // row sum = 11 (unchanged)
          },
        },
      }));
      expect(judgeReceiptProblems(unstratMarkdown('mc-rescore-ok.json'), 'plan', dir, MODERN)).toEqual([]);

      // Multiclass rescore that MUTATES judge predicted row totals fails!
      writeFileSync(join(dir, 'plan', 'mc-rescore-mutated.json'), JSON.stringify({
        schema: 'judge-check/1',
        cant_tell_fraction: 0.04,
        per_arm_confusion: mcSkewed,
        skewed_strata_rescored: true,
        skewed_strata_rescore_note: 'rewrote judge predictions',
        rescored_per_arm_confusion: mcBalanced,
      }));
      expect(judgeReceiptProblems(unstratMarkdown('mc-rescore-mutated.json'), 'plan', dir, MODERN).some(
        p => p.includes('changed judge predicted total'),
      )).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('enforces binary class-denominator FPR/FNR parity and judge predicted-class marginal invariance on rescores', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-judge-rescore-'));
    try {
      mkdirSync(join(dir, 'plan'));
      // Plain: tp=34, fp=1, tn=14, fn=1 (pred_pos=35, pred_neg=15, FPR=6.7%, FNR=2.9%).
      // Card:  tp=34, fp=5, tn=10, fn=1 (pred_pos=39, pred_neg=11, FPR=33.3%, FNR=2.9%).
      // FPR gap = 26.7 pp > 20 pp (fails!).
      const skewed = {
        plain: { tp: 34, fp: 1, tn: 14, fn: 1 },
        card: { tp: 34, fp: 5, tn: 10, fn: 1 },
      };
      // Authentic panel rescore: 3 card outputs judge predicted positive flip panel label fail->pass (pred_pos=39 unchanged, pred_neg=11 unchanged).
      // Card rescored: tp=37, fp=2, tn=10, fn=1 (FPR=2/12=16.7%, FNR=1/38=2.6%, gap=10.0 pp <= 20 pp -> PASSES!).
      const authenticRescore = {
        plain: { tp: 34, fp: 1, tn: 14, fn: 1 },
        card: { tp: 37, fp: 2, tn: 10, fn: 1 },
      };
      // Mutated judge prediction rescore: pred_pos drops 39->36, pred_neg rises 11->14 -> REJECTED!
      const mutatedJudgeRescore = {
        plain: { tp: 34, fp: 1, tn: 14, fn: 1 },
        card: { tp: 34, fp: 2, tn: 13, fn: 1 },
      };

      writeFileSync(join(dir, 'plan', 'skewed.json'), JSON.stringify({
        schema: 'judge-check/1',
        cant_tell_fraction: 0.05,
        per_arm_fp_fn: skewed,
      }));
      expect(judgeReceiptProblems(unstratMarkdown('skewed.json'), 'plan', dir, MODERN)).toEqual([
        'the judge-check receipt skewed.json per-arm FPR spread 26.7 pp exceeds the 20.0 pp parity bound (R78)',
      ]);

      // Bare skewed_strata_rescored=true without note + rescored counts is rejected.
      writeFileSync(join(dir, 'plan', 'bare-rescore.json'), JSON.stringify({
        schema: 'judge-check/1',
        cant_tell_fraction: 0.05,
        per_arm_fp_fn: skewed,
        skewed_strata_rescored: true,
      }));
      expect(judgeReceiptProblems(unstratMarkdown('bare-rescore.json'), 'plan', dir, MODERN)).toEqual([
        'the judge-check receipt bare-rescore.json sets skewed_strata_rescored=true without skewed_strata_rescore_note documenting the panel rescore (R78)',
        'the judge-check receipt bare-rescore.json sets skewed_strata_rescored=true without rescored_per_arm_fp_fn counts proving post-rescore parity (R78)',
      ]);

      // Authentic panel rescore (preserving pred_pos/pred_neg) passes!
      writeFileSync(join(dir, 'plan', 'ok-rescore.json'), JSON.stringify({
        schema: 'judge-check/1',
        cant_tell_fraction: 0.05,
        per_arm_fp_fn: skewed,
        skewed_strata_rescored: true,
        skewed_strata_rescore_note: 'full 3-family panel rescored 3 disputed card outputs',
        rescored_per_arm_fp_fn: authenticRescore,
      }));
      expect(judgeReceiptProblems(unstratMarkdown('ok-rescore.json'), 'plan', dir, MODERN)).toEqual([]);

      // Mutated judge predicted-class totals are rejected!
      writeFileSync(join(dir, 'plan', 'mutated-rescore.json'), JSON.stringify({
        schema: 'judge-check/1',
        cant_tell_fraction: 0.05,
        per_arm_fp_fn: skewed,
        skewed_strata_rescored: true,
        skewed_strata_rescore_note: 'claimed rescore while shifting judge predictions',
        rescored_per_arm_fp_fn: mutatedJudgeRescore,
      }));
      expect(judgeReceiptProblems(unstratMarkdown('mutated-rescore.json'), 'plan', dir, MODERN)).toEqual([
        'the judge-check receipt mutated-rescore.json rescored_per_arm_fp_fn["card"] changed judge predicted-class totals (pred_pos 39->36, pred_neg 11->14); panel rescoring can change panel labels, never the judge\'s predictions (R78)',
      ]);

      // Stray rescored_per_arm_confusion without a per_arm_confusion baseline is rejected!
      writeFileSync(join(dir, 'plan', 'stray-rescored-conf.json'), JSON.stringify({
        schema: 'judge-check/1',
        cant_tell_fraction: 0.05,
        per_arm_fp_fn: skewed,
        skewed_strata_rescored: true,
        skewed_strata_rescore_note: 'full panel rescore',
        rescored_per_arm_fp_fn: authenticRescore,
        rescored_per_arm_confusion: {
          plain: { pass: { pass: 34, fail: 1 }, fail: { pass: 1, fail: 14 } },
          card: { pass: { pass: 37, fail: 2 }, fail: { pass: 1, fail: 10 } },
        },
      }));
      expect(judgeReceiptProblems(unstratMarkdown('stray-rescored-conf.json'), 'plan', dir, MODERN)).toContain(
        'the judge-check receipt stray-rescored-conf.json cannot validate rescored_per_arm_confusion without a per_arm_confusion baseline (R78)',
      );

      // Zero actual negatives fails closed (cannot compare FPR across arms).
      writeFileSync(join(dir, 'plan', 'zero-neg.json'), JSON.stringify({
        schema: 'judge-check/1',
        cant_tell_fraction: 0.05,
        per_arm_fp_fn: {
          plain: { tp: 48, fp: 0, tn: 0, fn: 2 },
          card: { tp: 38, fp: 1, tn: 9, fn: 2 },
        },
      }));
      expect(judgeReceiptProblems(unstratMarkdown('zero-neg.json'), 'plan', dir, MODERN).some(
        p => p.includes('per_arm_fp_fn["plain"] has 0 actual negatives (fp + tn = 0)'),
      )).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('judge-check/1 receipts verify sha256, judge_model, panel_weighting, cant_tell agreement, prototype keys, symlinks, and checkPractices integration', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-judge-receipt-int-'));
    try {
      const folder = 'plan';
      mkdirSync(join(dir, folder), { recursive: true });
      const writeRec = (name: string, obj: unknown) => {
        const s = typeof obj === 'string' ? obj : JSON.stringify(obj);
        writeFileSync(join(dir, folder, name), s);
        return sha256Hex(s);
      };

      // Pooled confusion alone without per_arm_fp_fn or per_arm_confusion fails.
      writeRec('pooled-only.json', {
        schema: 'judge-check/1',
        cant_tell_fraction: 0.12,
        confusion: { pass: { pass: 41, fail: 9 }, fail: { pass: 9, fail: 41 } },
      });
      const stricterMd = unstratMarkdown('pooled-only.json', ['- Can\'t tell cap: <= 10%'], [
        '| Arm | Labelled outputs | Kappa bar |',
        '|---|---:|---:|',
        '| plain | 60 | 0.75 |',
        '| card | 60 | 0.75 |',
      ].join('\n'));
      expect(judgeReceiptProblems(stricterMd, folder, dir, MODERN)).toEqual([
        'the judge-check receipt pooled-only.json dropped "can\'t tell" fraction 12.0% exceeds the 10.0% calibration ceiling (R138)',
        'the judge-check receipt pooled-only.json must attribute calibration counts to each planned arm via per_arm_fp_fn or per_arm_confusion (pooled confusion alone cannot verify per-arm floors or per-arm kappa) (R78)',
        'the judge-check receipt pooled-only.json has 100 labelled outputs, below the required 120 (R78)',
        'the judge-check receipt pooled-only.json has raw sample kappa 0.640, below 0.75 (R78)',
      ]);

      // Wrong judge_model, bad panel_weighting, and cant_tell disagreement with Markdown are all caught.
      writeRec('bad-meta.json', {
        schema: 'judge-check/1',
        judge_model: 'anthropic/claude-opus-5-5',
        panel_weighting: 'raw-majority',
        cant_tell_fraction: 0.08,
        per_arm_fp_fn: {
          plain: { tp: 34, fp: 1, tn: 14, fn: 1 },
          card: { tp: 34, fp: 2, tn: 13, fn: 1 },
        },
      });
      const metaErrs = judgeReceiptProblems(unstratMarkdown('bad-meta.json', ['- Can\'t tell fraction: 4%']), folder, dir, MODERN);
      expect(metaErrs).toEqual([
        'the judge-check receipt bad-meta.json judge_model "anthropic/claude-opus-5-5" does not match the plan\'s declared judge model ("openai/gpt-6.2-astra") (R138)',
        'the judge-check receipt bad-meta.json panel_weighting must be "family-weighted-majority" (1 vote per provider family; ties count as "can\'t tell") (R138)',
        'the judge-check receipt bad-meta.json reports cant_tell_fraction 8.0%, which disagrees with the plan\'s 4.0% (R138)',
      ]);

      // Prototype key "__proto__" via JSON.parse is rejected cleanly.
      writeRec('proto.json', '{"schema":"judge-check/1","cant_tell_fraction":0.05,"per_arm_fp_fn":{"__proto__":{"tp":34,"fp":1,"tn":14,"fn":1},"plain":{"tp":34,"fp":1,"tn":14,"fn":1},"card":{"tp":34,"fp":2,"tn":13,"fn":1}}}');
      expect(judgeReceiptProblems(unstratMarkdown('proto.json'), folder, dir, MODERN).some(
        p => p.includes('forbidden reserved arm key "__proto__"'),
      )).toBe(true);

      // End-to-end checkPractices with committed plan-cost, stage0/1, and judge-check/1 receipts all passing + symlinked prereg rejected.
      copyFileSync(join(ROOT, 'pass', 'plan-cost-receipt.json'), join(dir, folder, 'plan-cost-receipt.json'));
      const stage0Sha = writeRec('stage0.json', {
        schema: 'stage0/1',
        unforced_activation_rate: 0.64,
        baseline_pass_rate: 0.48,
        plain_arm_fp_rate: 0.04,
        spend_usd: 12,
      });
      const judgeSha = writeRec('judge.json', {
        schema: 'judge-check/1',
        judge_model: 'openai/gpt-6.2-astra',
        panel_weighting: 'family-weighted-majority',
        panel_families: ['anthropic', 'google', 'xai'],
        cant_tell_fraction: 0.05,
        per_arm_fp_fn: {
          plain: { tp: 34, fp: 1, tn: 14, fn: 1 },
          card: { tp: 34, fp: 2, tn: 13, fn: 1 },
        },
      });
      const fullPlan = modernMarkdown({
        stage0: [
          '## Stage 0',
          '- Stage-0 spend: $12',
          '- Unforced activation: 64%',
          '- Baseline pass rate: 48%',
          '- Plain-arm false-positive marker rate: 4%',
          '- Stage-0 receipt: stage0.json',
          `- Stage-0 receipt sha256: ${stage0Sha}`,
        ].join('\n'),
        judgeExtra: [
          '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
          '- Panel families: anthropic, google, xai',
          '- Can\'t tell fraction: 5%',
          '- Judge check receipt: judge.json',
          `- Judge check receipt sha256: ${judgeSha}`,
        ].join('\n'),
      });
      writeFileSync(join(dir, folder, 'PREREGISTRATION.md'), fullPlan);
      expect(checkPractices([entry(folder)], dir, { spend: false, grandfathered: new Set(), frozen: () => MODERN })).toEqual({
        grandfathered: 0,
        checked: 1,
        problems: [],
      });

      // In-folder symlink on judge-check receipt AND symlinked preregistration file are both rejected.
      symlinkSync(join(dir, folder, 'judge.json'), join(dir, folder, 'judge-link.json'));
      expect(judgeReceiptProblems(fullPlan.replace('judge.json', 'judge-link.json').replace(/- Judge check receipt sha256:.*\n?/, ''), folder, dir, MODERN)).toEqual([
        '"## Judge check" names an invalid judge-check receipt path judge-link.json (R78)',
      ]);
      symlinkSync(join(dir, folder, 'PREREGISTRATION.md'), join(dir, folder, 'LINK.md'));
      expect(checkPractices([entry(folder, 'LINK.md', 'linked-plan')], dir, { spend: false, grandfathered: new Set(), frozen: () => MODERN }).problems).toEqual([
        { id: 'linked-plan', file: 'plan/LINK.md', problem: 'preregistration path plan/LINK.md is invalid or symlinked' },
      ]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
describe('Pass 1 review regressions: multiclass guard, stratified rescored_strata, exact drop cap, panel binding, pairing uniqueness, 4-tuple orientation, rescore reconciliation, tie rule, freeze gating, and git committed receipts', () => {
  test('1. binary per_arm_fp_fn cannot disable multiclass one-vs-rest parity', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-reg-mc-fpfn-'));
    try {
      mkdirSync(join(dir, 'plan'));
      writeFileSync(join(dir, 'plan', 'mc-with-fpfn.json'), JSON.stringify({
        schema: 'judge-check/1',
        cant_tell_fraction: 0.04,
        per_arm_confusion: {
          plain: {
            good: { good: 16, ok: 1, bad: 0 },
            ok: { good: 1, ok: 15, bad: 1 },
            bad: { good: 0, ok: 1, bad: 15 },
          },
          card: {
            good: { good: 16, ok: 1, bad: 1 },
            ok: { good: 1, ok: 15, bad: 5 },
            bad: { good: 0, ok: 1, bad: 10 },
          },
        },
        per_arm_fp_fn: {
          plain: { tp: 31, fp: 2, tn: 15, fn: 2 },
          card: { tp: 31, fp: 3, tn: 10, fn: 6 },
        },
      }));
      const md = modernMarkdown({
        judgeExtra: [
          '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
          '- Panel families: anthropic, google, xai',
          '- Judge check receipt: mc-with-fpfn.json',
        ].join('\n'),
      });
      const errs = judgeReceiptProblems(md, 'plan', dir, MODERN);
      expect(errs.some(p => p.includes('binary per_arm_fp_fn cannot summarize multi-class'))).toBe(true);
      expect(errs.some(p => p.includes('class "bad" per-arm FNR spread') && p.includes('exceeds the 20.0 pp parity bound'))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('2. stratified rescores require rescored_strata and recompute post-rescore IPW population kappa', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-reg-strat-rescore-'));
    try {
      mkdirSync(join(dir, 'plan'));
      const md = modernMarkdown({
        judgeExtra: [
          '- Sampling: stratified',
          '- IPW kappa bar: 0.6',
          '- Per-arm FP/FN parity: reported per arm',
          '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
          '- Panel families: anthropic, google, xai',
          '- Judge check receipt: strat-rescore.json',
        ].join('\n'),
      });
      // Original: plain FPR=1/15=6.7%, card FPR=5/15=33.3% (26.7 pp gap -> skewed).
      const origStrata: StratifiedStratum[] = [
        { arm: 'plain', name: 'hard', population_n: 50, sample_n: 30, confusion: { pass: { pass: 20, fail: 0 }, fail: { pass: 1, fail: 9 } } },
        { arm: 'plain', name: 'easy', population_n: 450, sample_n: 20, confusion: { pass: { pass: 14, fail: 1 }, fail: { pass: 0, fail: 5 } } },
        { arm: 'card', name: 'hard', population_n: 50, sample_n: 30, confusion: { pass: { pass: 20, fail: 4 }, fail: { pass: 0, fail: 6 } } },
        { arm: 'card', name: 'easy', population_n: 450, sample_n: 20, confusion: { pass: { pass: 14, fail: 1 }, fail: { pass: 1, fail: 4 } } },
      ];
      // Without rescored_strata -> REJECTED!
      writeFileSync(join(dir, 'plan', 'strat-rescore.json'), JSON.stringify({
        schema: 'judge-check/1',
        sampling: 'stratified',
        cant_tell_fraction: 0.05,
        strata: origStrata,
        skewed_strata_rescored: true,
        skewed_strata_rescore_note: 'panel rescored skewed card stratum',
        rescored_per_arm_fp_fn: {
          plain: { tp: 34, fp: 1, tn: 14, fn: 1 },
          card: { tp: 37, fp: 2, tn: 10, fn: 1 },
        },
      }));
      expect(judgeReceiptProblems(md, 'plan', dir, MODERN).some(
        p => p.includes('without rescored_strata proving post-rescore IPW population kappa'),
      )).toBe(true);

      // Rescored_strata where dominant 90%-population easy stratum loses agreement (IPW kappa drops well below 0.60) -> REJECTED!
      const badIpwRescoreStrata: StratifiedStratum[] = [
        { arm: 'plain', name: 'hard', population_n: 50, sample_n: 30, confusion: { pass: { pass: 20, fail: 0 }, fail: { pass: 1, fail: 9 } } },
        { arm: 'plain', name: 'easy', population_n: 450, sample_n: 20, confusion: { pass: { pass: 14, fail: 1 }, fail: { pass: 0, fail: 5 } } },
        { arm: 'card', name: 'hard', population_n: 50, sample_n: 30, confusion: { pass: { pass: 24, fail: 0 }, fail: { pass: 0, fail: 6 } } },
        // Preserves card/easy judge predicted totals (pred_pass=15, pred_fail=5), but flips 4 panel labels -> IPW kappa collapses!
        { arm: 'card', name: 'easy', population_n: 450, sample_n: 20, confusion: { pass: { pass: 12, fail: 3 }, fail: { pass: 3, fail: 2 } } },
      ];
      writeFileSync(join(dir, 'plan', 'strat-rescore.json'), JSON.stringify({
        schema: 'judge-check/1',
        sampling: 'stratified',
        cant_tell_fraction: 0.05,
        strata: origStrata,
        skewed_strata_rescored: true,
        skewed_strata_rescore_note: 'panel rescored card strata',
        rescored_strata: badIpwRescoreStrata,
      }));
      expect(judgeReceiptProblems(md, 'plan', dir, MODERN).some(
        p => p.includes('rescored_strata for arm "card" has IPW kappa') && p.includes('below its 0.6 bar'),
      )).toBe(true);

      // Clean rescored_strata preserving population_n, sample_n, judge predicted totals per stratum, passing IPW kappa and parity -> PASSES!
      const goodRescoreStrata: StratifiedStratum[] = [
        { arm: 'plain', name: 'hard', population_n: 50, sample_n: 30, confusion: { pass: { pass: 20, fail: 0 }, fail: { pass: 1, fail: 9 } } },
        { arm: 'plain', name: 'easy', population_n: 450, sample_n: 20, confusion: { pass: { pass: 14, fail: 1 }, fail: { pass: 0, fail: 5 } } },
        { arm: 'card', name: 'hard', population_n: 50, sample_n: 30, confusion: { pass: { pass: 23, fail: 1 }, fail: { pass: 0, fail: 6 } } },
        { arm: 'card', name: 'easy', population_n: 450, sample_n: 20, confusion: { pass: { pass: 14, fail: 1 }, fail: { pass: 1, fail: 4 } } },
      ];
      writeFileSync(join(dir, 'plan', 'strat-rescore.json'), JSON.stringify({
        schema: 'judge-check/1',
        sampling: 'stratified',
        cant_tell_fraction: 0.05,
        strata: origStrata,
        skewed_strata_rescored: true,
        skewed_strata_rescore_note: 'full 3-family panel rescored 3 disputed card/hard outputs',
        rescored_strata: goodRescoreStrata,
      }));
      expect(judgeReceiptProblems(md, 'plan', dir, MODERN)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('3. exact count-derived cant_tell fraction is checked strictly against the 15% cap', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-reg-exact-cap-'));
    try {
      mkdirSync(join(dir, 'plan'));
      // 18 / 118 = 15.254% > 15% hard ceiling, even though rounded cant_tell_fraction=0.15 is within 0.005 display tolerance!
      writeFileSync(join(dir, 'plan', 'over-exact.json'), JSON.stringify({
        schema: 'judge-check/1',
        cant_tell_fraction: 0.15,
        cant_tell_count: 18,
        total_presented: 118,
        per_arm_fp_fn: {
          plain: { tp: 34, fp: 1, tn: 14, fn: 1 },
          card: { tp: 34, fp: 2, tn: 13, fn: 1 },
        },
      }));
      const md = modernMarkdown({
        judgeExtra: [
          '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
          '- Panel families: anthropic, google, xai',
          '- Judge check receipt: over-exact.json',
        ].join('\n'),
      });
      expect(judgeReceiptProblems(md, 'plan', dir, MODERN)).toEqual([
        'the judge-check receipt over-exact.json exact count-derived "can\'t tell" fraction 15.25% (18/118) exceeds the 15.0% calibration ceiling (R138)',
      ]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('4. receipt panel_families must match plan Panel families and never drop other planned judges', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-reg-panel-bind-'));
    try {
      mkdirSync(join(dir, 'plan'));
      const baseFp = {
        plain: { tp: 34, fp: 1, tn: 14, fn: 1 },
        card: { tp: 34, fp: 2, tn: 13, fn: 1 },
      };
      // Plan declares anthropic, google, xai; receipt declares deepseek, meta, qwen -> REJECTED!
      writeFileSync(join(dir, 'plan', 'wrong-panel.json'), JSON.stringify({
        schema: 'judge-check/1',
        judge_model: 'openai/gpt-6.2-astra',
        panel_weighting: 'family-weighted-majority',
        panel_families: ['deepseek', 'meta', 'qwen'],
        cant_tell_fraction: 0.04,
        per_arm_fp_fn: baseFp,
      }));
      const md = modernMarkdown({
        judgeExtra: [
          '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
          '- Panel families: anthropic, google, xai',
          '- Judge check receipt: wrong-panel.json',
        ].join('\n'),
      });
      expect(judgeReceiptProblems(md, 'plan', dir, MODERN)).toEqual([
        'the judge-check receipt wrong-panel.json panel_families (deepseek, meta, qwen) does not match the plan\'s declared Panel families (anthropic, google, xai) (R138)',
      ]);

      // Multi-judge plan (openai + anthropic): naming only openai in receipt.judge_model does NOT drop anthropic from exclusion!
      writeFileSync(join(dir, 'plan', 'multi-judge-sneak.json'), JSON.stringify({
        schema: 'judge-check/1',
        judge_model: 'openai/gpt-6.2-astra',
        panel_weighting: 'family-weighted-majority',
        panel_families: ['anthropic', 'google', 'xai'],
        cant_tell_fraction: 0.04,
        per_arm_fp_fn: baseFp,
      }));
      const multiJudgeMd = modernMarkdown({
        judge: 'openai/gpt-6.2-astra + anthropic/claude-opus-5-5',
        judgeExtra: [
          '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
          '- Panel families: google, xai, deepseek',
          '- Judge check receipt: multi-judge-sneak.json',
        ].join('\n'),
      });
      const multiErrs = judgeReceiptProblems(multiJudgeMd, 'plan', dir, MODERN);
      expect(multiErrs.some(p => p.includes('includes the judge\'s own provider family "anthropic"'))).toBe(true);
      expect(multiErrs.some(p => p.includes('does not match the plan\'s declared Panel families'))).toBe(true);

      // Short judge name ("Opus 5.5") matches full receipt judge_model ("anthropic/claude-opus-5-5") and rejects Sonnet.
      writeFileSync(join(dir, 'plan', 'short-judge.json'), JSON.stringify({
        schema: 'judge-check/1',
        judge_model: 'anthropic/claude-opus-5-5',
        panel_weighting: 'family-weighted-majority',
        panel_families: ['openai', 'google', 'xai'],
        cant_tell_fraction: 0.04,
        per_arm_fp_fn: baseFp,
      }));
      const shortMd = modernMarkdown({
        judge: 'Opus 5.5',
        judgeExtra: [
          '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
          '- Panel families: openai, google, xai',
          '- Judge check receipt: short-judge.json',
        ].join('\n'),
      });
      expect(judgeReceiptProblems(shortMd, 'plan', dir, MODERN)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('5. pairing rows reject pooled multi-family tested lists and handle single provider/model slugs cleanly', () => {
    const pooledPairing = modernMarkdown({
      budget: '$400',
      pilotRows: '| a1 | $200 | $20 |\n| a2 | $200 | $20 |',
      judgeRows: [
        '| Arm | Labelled outputs | Kappa bar | Judge pairing |',
        '|---|---:|---:|---|',
        '| a1 | 25 | 0.6 | claude + gemini -> astra |',
        '| a2 | 75 | 0.6 | particle -> astra |',
      ].join('\n'),
    });
    expect(planProblemsOn(pooledPairing, MODERN).some(
      p => p.includes('pools multiple tested model families'),
    )).toBe(true);

    // Single provider/model slug in pairing column with explicit Judge model is NOT mis-split as self-judging.
    const slugWithExplicitJudge = modernMarkdown({
      budget: '$400',
      judge: 'anthropic/claude-opus-5-5',
      pilotRows: '| a1 | $200 | $20 |\n| a2 | $200 | $20 |',
      judgeRows: [
        '| Arm | Labelled outputs | Kappa bar | Judge pairing | Judge model |',
        '|---|---:|---:|---|---|',
        '| a1 | 50 | 0.6 | openai/gpt-6.2-sol | anthropic/claude-opus-5-5 |',
        '| a2 | 50 | 0.6 | google/gemini-4-neon | anthropic/claude-opus-5-5 |',
      ].join('\n'),
      judgeExtra: [
        '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
        '- Panel families: openai, google, xai',
      ].join('\n'),
    });
    expect(planProblemsOn(slugWithExplicitJudge, MODERN)).toEqual([]);
  });

  test('6. custom binary label reconciliation compares full 4-tuple under each orientation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-reg-orient-'));
    try {
      mkdirSync(join(dir, 'plan'));
      // Matrix rows [34, 1] and [4, 11] vs tp=34, fp=4, fn=1, tn=11: NEITHER orientation produces that assignment!
      writeFileSync(join(dir, 'plan', 'bad-orient.json'), JSON.stringify({
        schema: 'judge-check/1',
        cant_tell_fraction: 0.04,
        per_arm_confusion: {
          plain: { alpha: { alpha: 34, beta: 1 }, beta: { alpha: 4, beta: 11 } },
          card: { alpha: { alpha: 34, beta: 1 }, beta: { alpha: 4, beta: 11 } },
        },
        per_arm_fp_fn: {
          plain: { tp: 34, fp: 4, fn: 1, tn: 11 },
          card: { tp: 34, fp: 4, fn: 1, tn: 11 },
        },
      }));
      const md = modernMarkdown({
        judgeExtra: [
          '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
          '- Panel families: anthropic, google, xai',
          '- Judge check receipt: bad-orient.json',
        ].join('\n'),
      });
      expect(judgeReceiptProblems(md, 'plan', dir, MODERN).some(
        p => p.includes('under either binary label orientation'),
      )).toBe(true);

      // Matching orientation (alpha=pos: tp=34, fp=1, fn=4, tn=11) passes!
      writeFileSync(join(dir, 'plan', 'bad-orient.json'), JSON.stringify({
        schema: 'judge-check/1',
        cant_tell_fraction: 0.04,
        per_arm_confusion: {
          plain: { alpha: { alpha: 34, beta: 1 }, beta: { alpha: 4, beta: 11 } },
          card: { alpha: { alpha: 34, beta: 1 }, beta: { alpha: 4, beta: 11 } },
        },
        per_arm_fp_fn: {
          plain: { tp: 34, fp: 1, fn: 4, tn: 11 },
          card: { tp: 34, fp: 1, fn: 4, tn: 11 },
        },
      }));
      expect(judgeReceiptProblems(md, 'plan', dir, MODERN)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('7. rescored_per_arm_fp_fn and rescored_per_arm_confusion are reconciled cell-by-cell', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-reg-resc-reconcile-'));
    try {
      mkdirSync(join(dir, 'plan'));
      writeFileSync(join(dir, 'plan', 'divergent-rescore.json'), JSON.stringify({
        schema: 'judge-check/1',
        cant_tell_fraction: 0.05,
        per_arm_confusion: {
          plain: { pass: { pass: 34, fail: 1 }, fail: { pass: 1, fail: 14 } },
          card: { pass: { pass: 34, fail: 5 }, fail: { pass: 1, fail: 10 } },
        },
        per_arm_fp_fn: {
          plain: { tp: 34, fp: 1, tn: 14, fn: 1 },
          card: { tp: 34, fp: 5, tn: 10, fn: 1 },
        },
        skewed_strata_rescored: true,
        skewed_strata_rescore_note: 'panel rescored card arm',
        rescored_per_arm_confusion: {
          plain: { pass: { pass: 34, fail: 1 }, fail: { pass: 1, fail: 14 } },
          card: { pass: { pass: 37, fail: 2 }, fail: { pass: 1, fail: 10 } },
        },
        // Contradicts rescored_per_arm_confusion (claims card has 0 errors while keeping pred_pos=39, pred_neg=11).
        rescored_per_arm_fp_fn: {
          plain: { tp: 34, fp: 1, tn: 14, fn: 1 },
          card: { tp: 39, fp: 0, tn: 11, fn: 0 },
        },
      }));
      const md = modernMarkdown({
        judgeExtra: [
          '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
          '- Panel families: anthropic, google, xai',
          '- Judge check receipt: divergent-rescore.json',
        ].join('\n'),
      });
      expect(judgeReceiptProblems(md, 'plan', dir, MODERN).some(
        p => p.includes('rescored_per_arm_fp_fn["card"]'),
      )).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('8. Panel weighting rejects plurality, tie-breakers, and missing tie-drop rule; prose stratum mentions do not force stratified mode; percent hedges/parens', () => {
    for (const badWeighting of [
      'family-weighted plurality; ties go to the lead reviewer',
      'family-weighted majority; ties go to Opus',
      'family-weighted majority',
    ]) {
      const md = modernMarkdown({
        judgeExtra: [
          `- Panel weighting: ${badWeighting}`,
          '- Panel families: anthropic, google, xai',
        ].join('\n'),
      });
      expect(planProblemsOn(md, MODERN)).toEqual([
        '"## Judge check" has no "Panel weighting:" field specifying family-weighted majority (1 vote per provider family; ties count as "can\'t tell") (R138)',
      ]);
    }

    // Explicit "- Stratified sampling: no" and plain prose mentioning "stratum" do NOT falsely trigger stratified mode.
    const nonStrat = modernMarkdown({
      judgeExtra: [
        '- Stratified sampling: no',
        '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
        '- Panel families: anthropic, google, xai',
        '',
        'Results are later broken out by task stratum in the report appendix.',
      ].join('\n'),
    });
    expect(planProblemsOn(nonStrat, MODERN)).toEqual([]);

    // percent() rejects "about"/"around" hedges and parses clean parenthesized percent when none appears outside.
    expect(percent('about 62%')).toBeNull();
    expect(percent('around 62%')).toBeNull();
    expect(percent('31/50 runs (62%)')).toBe(62);
    expect(percent('31/50 runs (>=62%)')).toBeNull();
  });

  test('9. plans frozen before 2026-12-02 with legacy Receipt fields are not held to new Stage-0/judge-check receipt schemas', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-reg-legacy-date-'));
    try {
      const folder = 'legacy';
      mkdirSync(join(dir, folder), { recursive: true });
      copyFileSync(join(ROOT, 'pass', 'plan-cost-receipt.json'), join(dir, folder, 'plan-cost-receipt.json'));
      writeFileSync(join(dir, folder, 'legacy-judge.json'), JSON.stringify({ note: 'old format without cant_tell_fraction' }));
      const legacyMd = plan('pass')
        .replace('| plain | 20 | 0.6 |', '| plain | 50 | 0.6 |')
        .replace('| card | 20 | 0.6 |', '| card | 50 | 0.6 |\n\n- Receipt: legacy-judge.json');
      writeFileSync(join(dir, folder, 'PREREGISTRATION.md'), legacyMd);
      expect(checkPractices([entry(folder)], dir, { spend: false, grandfathered: new Set(), frozen: () => '2026-11-25' }).problems).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('10. in a git repository, untracked or dirty-working-tree receipts fail until committed in HEAD', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-reg-git-receipt-'));
    try {
      const git = (...a: string[]) => expect(spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir },
      }).status).toBe(0);
      const folder = 'plan';
      mkdirSync(join(dir, folder), { recursive: true });
      const receipt = {
        schema: 'stage0/1',
        unforced_activation_rate: 0.64,
        baseline_pass_rate: 0.48,
        plain_arm_fp_rate: 0.04,
        spend_usd: 12,
      };
      const md = modernMarkdown({
        stage0: [
          '## Stage 0',
          '- Stage-0 spend: $12',
          '- Unforced activation: 64%',
          '- Baseline pass rate: 48%',
          '- Plain-arm false-positive marker rate: 4%',
          '- Stage-0 receipt: stage0.json',
        ].join('\n'),
      });
      writeFileSync(join(dir, folder, 'PREREGISTRATION.md'), md);
      git('init', '-q');
      git('add', 'plan/PREREGISTRATION.md');
      git('commit', '-qm', 'Add plan without receipt');

      // Untracked receipt in working tree -> REJECTED!
      writeFileSync(join(dir, folder, 'stage0.json'), JSON.stringify(receipt));
      expect(stage0ReceiptProblems(md, folder, dir, MODERN)).toEqual([
        'the Stage-0 receipt stage0.json is not committed in HEAD (commit the receipt before running the check) (R139)',
      ]);

      // Committed receipt matching HEAD -> PASSES!
      git('add', 'plan/stage0.json');
      git('commit', '-qm', 'Commit stage0 receipt');
      expect(stage0ReceiptProblems(md, folder, dir, MODERN)).toEqual([]);

      // Modified working-tree receipt differing from HEAD -> REJECTED!
      writeFileSync(join(dir, folder, 'stage0.json'), JSON.stringify({ ...receipt, spend_usd: 12 }) + '\n');
      expect(stage0ReceiptProblems(md, folder, dir, MODERN)).toEqual([
        'the Stage-0 receipt stage0.json differs from its committed HEAD copy (commit or revert working-tree edits before running the check) (R139)',
      ]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('11. sibling prereg-harbor.json cap_usd cross-check catches Paid budget drift on plans frozen >= HARBOR_CAP_CROSSCHECK_FROM', () => {
    expect(HARBOR_CAP_CROSSCHECK_FROM).toBe('2026-12-08');
    const dir = mkdtempSync(join(tmpdir(), 'he-reg-harbor-cap-'));
    try {
      const folder = 'harbor-plan';
      mkdirSync(join(dir, folder), { recursive: true });
      const md500 = [
        '# Harbor Plan',
        '',
        '## Eval loop',
        '- Size: counted run',
        '- Paid budget: $500',
        '- Model judge: none',
        '',
        '## What the result changes',
        '- Ship arm A if it passes.',
        '- Keep arm B if arm A fails.',
        '',
        '## Stage 0',
        '- Stage-0 spend: $9.00',
        '- Unforced activation: 100.0%',
        '- Baseline pass rate: 50.0%',
        '- Plain-arm false-positive marker rate: 0.0%',
        '',
        '## Pilot',
        '| Arm | Arm budget | Pilot cap |',
        '|---|---|---|',
        '| a | $250 | $25 |',
        '| b | $250 | $25 |',
        '- Part under test ran: yes',
        '- Tasks can be supplied: yes',
      ].join('\n');
      writeFileSync(join(dir, folder, 'PREREGISTRATION.md'), md500);

      // No prereg-harbor.json -> passes
      expect(harborCapProblems(md500, folder, dir)).toEqual([]);
      expect(checkPractices([entry(folder)], dir, { spend: false, grandfathered: new Set(), frozen: () => HARBOR_CAP_CROSSCHECK_FROM }).problems).toEqual([]);

      // cap_usd <= Paid budget -> passes
      writeFileSync(join(dir, folder, 'prereg-harbor.json'), JSON.stringify({ schema: 'frontier-harbor/1', cap_usd: 490, reserve_usd: 0 }));
      expect(harborCapProblems(md500, folder, dir)).toEqual([]);
      writeFileSync(join(dir, folder, 'prereg-harbor.json'), JSON.stringify({ schema: 'frontier-harbor/1', cap_usd: 500, reserve_usd: 0 }));
      expect(harborCapProblems(md500, folder, dir)).toEqual([]);

      // Amendment raising cap_usd above Paid budget ($680 > $500) -> rejected on >= 2026-12-08, grandfathered on 2026-12-07
      writeFileSync(join(dir, folder, 'prereg-harbor.json'), JSON.stringify({ schema: 'frontier-harbor/1', cap_usd: 680, reserve_usd: 0 }));
      const errs = harborCapProblems(md500, folder, dir);
      expect(errs).toHaveLength(1);
      expect(errs[0]).toContain('cap_usd $680');
      expect(errs[0]).toContain('Paid budget $500');
      expect(checkPractices([entry(folder)], dir, { spend: false, grandfathered: new Set(), frozen: () => HARBOR_CAP_CROSSCHECK_FROM }).problems.map(p => p.problem)).toEqual(errs);
      expect(checkPractices([entry(folder)], dir, { spend: false, grandfathered: new Set(), frozen: () => '2026-12-07' }).problems).toEqual([]);

      // Malformed JSON or invalid cap_usd -> fails closed
      writeFileSync(join(dir, folder, 'prereg-harbor.json'), '{not-json');
      expect(harborCapProblems(md500, folder, dir)).toEqual(['sibling prereg-harbor.json is not valid JSON']);
      writeFileSync(join(dir, folder, 'prereg-harbor.json'), JSON.stringify({ schema: 'frontier-harbor/1', cap_usd: -10 }));
      expect(harborCapProblems(md500, folder, dir)).toEqual(['sibling prereg-harbor.json has no valid non-negative numeric cap_usd']);

      // Suffixed amendment/shard Harbor plans (prereg-harbor-a1.json, prereg-harbor-s01.json) are also checked
      writeFileSync(join(dir, folder, 'prereg-harbor.json'), JSON.stringify({ schema: 'frontier-harbor/1', cap_usd: 500, reserve_usd: 0 }));
      writeFileSync(join(dir, folder, 'prereg-harbor-a1.json'), JSON.stringify({ schema: 'frontier-harbor/1', cap_usd: 680, reserve_usd: 0 }));
      // Underscore suffixes like prereg-harbor_shard1.json MUST also match, while non-.json files do not
      writeFileSync(join(dir, folder, 'prereg-harbor_shard1.json'), JSON.stringify({ schema: 'frontier-harbor/1', cap_usd: 710, reserve_usd: 0 }));
      writeFileSync(join(dir, folder, 'prereg-harbor-x_json'), '{not-json');
      const suffixedErrs = harborCapProblems(md500, folder, dir);
      expect(suffixedErrs).toHaveLength(2);
      expect(suffixedErrs[0]).toContain('sibling prereg-harbor-a1.json sets cap_usd $680');
      expect(suffixedErrs[1]).toContain('sibling prereg-harbor_shard1.json sets cap_usd $710');
      rmSync(join(dir, folder, 'prereg-harbor-a1.json'));
      rmSync(join(dir, folder, 'prereg-harbor_shard1.json'));
      rmSync(join(dir, folder, 'prereg-harbor-x_json'));

      // Missing or unparseable Paid budget (e.g. "$2k") fails closed when any sibling prereg-harbor*.json exists
      const mdBadBudget = md500.replace('- Paid budget: $500', '- Paid budget: $2k');
      const badBudgetErrs = harborCapProblems(mdBadBudget, folder, dir);
      expect(badBudgetErrs).toHaveLength(1);
      expect(badBudgetErrs[0]).toContain('requires a numeric "## Eval loop" Paid budget');

      // Symlinked prereg-harbor.json -> fails closed
      const outside = join(dir, 'outside.json');
      writeFileSync(outside, JSON.stringify({ cap_usd: 100 }));
      rmSync(join(dir, folder, 'prereg-harbor.json'));
      symlinkSync(outside, join(dir, folder, 'prereg-harbor.json'));
      expect(harborCapProblems(md500, folder, dir)).toEqual(['sibling prereg-harbor.json is invalid or symlinked']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('12. openai/gpt-6.3-astra resolves to family openai and rejects silent substitution with openai/gpt-6.2-astra (R160)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'he-reg-astra-63-'));
    try {
      mkdirSync(join(dir, 'plan'));
      const baseFp = {
        plain: { tp: 30, fp: 2, fn: 3, tn: 15 },
        card: { tp: 31, fp: 2, fn: 2, tn: 15 },
      };
      const md = modernMarkdown({
        judge: 'openai/gpt-6.3-astra',
        judgeExtra: [
          '- Panel weighting: family-weighted majority (1 vote per provider family; ties count as "can\'t tell")',
          '- Panel families: anthropic, google, xai',
          '- Judge check receipt: astra63-ok.json',
        ].join('\n'),
      });
      // Exact openai/gpt-6.3-astra receipt with non-OpenAI panel passes.
      writeFileSync(join(dir, 'plan', 'astra63-ok.json'), JSON.stringify({
        schema: 'judge-check/1',
        judge_model: 'openai/gpt-6.3-astra',
        panel_weighting: 'family-weighted-majority',
        panel_families: ['anthropic', 'google', 'xai'],
        cant_tell_fraction: 0.04,
        per_arm_fp_fn: baseFp,
      }));
      expect(judgeReceiptProblems(md, 'plan', dir, MODERN)).toEqual([]);

      // Substituting openai/gpt-6.2-astra on an openai/gpt-6.3-astra plan is rejected.
      writeFileSync(join(dir, 'plan', 'astra63-ok.json'), JSON.stringify({
        schema: 'judge-check/1',
        judge_model: 'openai/gpt-6.2-astra',
        panel_weighting: 'family-weighted-majority',
        panel_families: ['anthropic', 'google', 'xai'],
        cant_tell_fraction: 0.04,
        per_arm_fp_fn: baseFp,
      }));
      expect(judgeReceiptProblems(md, 'plan', dir, MODERN).some(
        p => p.includes('does not match the plan\'s declared judge model'),
      )).toBe(true);

      // Seating openai on the panel for an openai/gpt-6.3-astra judge is rejected.
      writeFileSync(join(dir, 'plan', 'astra63-ok.json'), JSON.stringify({
        schema: 'judge-check/1',
        judge_model: 'openai/gpt-6.3-astra',
        panel_weighting: 'family-weighted-majority',
        panel_families: ['openai', 'anthropic', 'google'],
        cant_tell_fraction: 0.04,
        per_arm_fp_fn: baseFp,
      }));
      expect(judgeReceiptProblems(md, 'plan', dir, MODERN).some(
        p => p.includes('includes the judge\'s own provider family "openai"'),
      )).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});


