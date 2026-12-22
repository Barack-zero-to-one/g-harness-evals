import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { advisory } from '../scripts/ci/warn.ts';

const POLICY = JSON.parse(readFileSync(resolve(import.meta.dir, '..', '.gstack', 'ship-policy.json'), 'utf8')) as { review_exclude_paths: string[]; review_content_patterns: string[] };

/** The files a /ship reader still sees: gstack adds one `:(top,exclude,glob)` pathspec per review_exclude_paths entry. */
function reviewed(paths: string[]): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'ship-policy-exclude-'));
  try {
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir };
    expect(spawnSync('git', ['init', '-q'], { cwd: dir, env }).status).toBe(0);
    for (const p of paths) { mkdirSync(join(dir, dirname(p)), { recursive: true }); writeFileSync(join(dir, p), 'x\n'); }
    expect(spawnSync('git', ['add', '--', ...paths], { cwd: dir, env }).status).toBe(0);
    const r = spawnSync('git', ['ls-files', '--', '.', ...POLICY.review_exclude_paths.map((p) => ':(top,exclude,glob)' + p)], { cwd: dir, env, encoding: 'utf8' });
    expect(r.status).toBe(0);
    return r.stdout.trim().split('\n').filter(Boolean).sort();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Value: protects=the stage-folder exclusions (main, forced, headroom, calibration, pilot) hide only bulk trial data, so a
// jsonl in any other subfolder of a benchmark (a preregistration or design folder) still reaches /ship's readers;
// fails_when=a pattern is widened to docs/benchmarks/*/*/ or a stage name is dropped; why_new=#333's stage-folder data
// was over the 2 MB review ceiling; seam=a throwaway git repository and git's own glob pathspecs; no_claim=gstack's
// review ceiling or reader selection.
test('stage-folder trial data is left out of review, and a jsonl in a non-stage subfolder is still reviewed', () => {
  const kept = [
    'docs/benchmarks/run-x/prereg/cells.jsonl',
    'docs/benchmarks/run-x/design/notes.ndjson',
    'docs/benchmarks/run-x/main/report.md',
    'docs/benchmarks/run-x/main/analysis/summary.md',
    'docs/benchmarks/run-x/report.md',
  ];
  const dropped = [
    'docs/benchmarks/run-x/main/trials.jsonl',
    'docs/benchmarks/run-x/forced/proxy-usage.ndjson',
    'docs/benchmarks/run-x/headroom/trials/t1/turns.jsonl',
    'docs/benchmarks/run-x/calibration/shards/s1/ledger.sqlite',
    'docs/benchmarks/run-x/pilot/state/brain.sqlite',
    'docs/benchmarks/run-x/results/trials.jsonl',
  ];
  expect(reviewed([...kept, ...dropped])).toEqual([...kept].sort());
});

// Value: protects=the corpus and layer1 exclusions hide only experiment input data (jsonl, and json under layer1), so a
// script or markdown file in those folders still reaches /ship's readers, and `**/` also matches a file directly in the
// folder; fails_when=a pattern is widened to corpus/** or layer1/**, or the data extensions are dropped;
// why_new=internal-task's preregistration commits a 15 MB corpus manifest and 29 MB of layer-1 labels, over the 2 MB review
// ceiling; seam=a throwaway git repository and git's own glob pathspecs; no_claim=the prereg's own hash and row-count check.
test('corpus and layer1 data files are left out of review, and their scripts and notes are still reviewed', () => {
  const kept = [
    'docs/benchmarks/x/corpus/build.ts',
    'docs/benchmarks/x/corpus/README.md',
    'docs/benchmarks/x/layer1/notes.md',
  ];
  // Stand-in paths only: gstack keeps an excluded file in review when a reviewed code file names its full path
  // (named-by-code), so a real experiment's data path written here would put that file back in /ship's review diff.
  const dropped = [
    'docs/benchmarks/x/corpus/manifest.jsonl',
    'docs/benchmarks/x/layer1/run/results/taxonomy.json',
    'docs/benchmarks/x/layer1/run/labels.jsonl',
  ];
  expect(reviewed([...kept, ...dropped])).toEqual([...kept].sort());
});

// Value: protects=the analysis.json exclusion hides only the Fable 5.2 run's analysis.json files under its results folders,
// at any depth, so the analysis.md beside each one, differently named analysis files and every other run's analysis.json
// (frontier-harness, failure-mining) still reach /ship's readers; fails_when=the pattern is dropped, widened to other runs
// or to *analysis.json, or loses its results* anchor; why_new=#365's ten generated analysis.json files put its review diff
// at about 9.0 MB, over the 2 MB review ceiling, and a regeneration test there checks them byte for byte;
// seam=a throwaway git repository and git's own glob pathspecs; no_claim=the regeneration check itself.
test("the Fable 5.2 run's analysis.json files are left out of review, and other runs and other analysis files are still reviewed", () => {
  // Stand-in paths only, as above: a real results path named here would keep that file in /ship's review diff.
  const kept = [
    'docs/benchmarks/2026-11-09-fable-5-2-coding/results/stand-in/analysis.md',
    'docs/benchmarks/2026-11-09-fable-5-2-coding/results/stand-in/c4-analysis.json',
    'docs/benchmarks/2026-11-09-fable-5-2-coding/prereg/analysis.json',
    'docs/benchmarks/2026-11-07-frontier-harness/results/stand-in/analysis.json',
    'docs/benchmarks/2026-11-07-frontier-harness/results/stand-in/analysis.md',
    'docs/benchmarks/2026-11-09-failure-mining/results/stand-in/analysis.json',
  ];
  const dropped = [
    'docs/benchmarks/2026-11-09-fable-5-2-coding/results/stand-in/analysis.json',
    'docs/benchmarks/2026-11-09-fable-5-2-coding/results-x/deep/stand-in/analysis.json',
  ];
  expect(reviewed([...kept, ...dropped])).toEqual([...kept].sort());
});

// Value: protects=the company-v2 and personal-v2 exclusions hide only the JSON files under each set's dev/ folder (task
// specs, oracles and mutations, at any depth), so each task's task.toml, the set's README.md, dev.seed and clusters.json,
// and JSON in any other set or folder still reach /ship's readers; fails_when=a pattern is dropped, widened to the whole
// set or to tasks/multiuser/**, or loses its dev/ anchor; why_new=#378's two generated task sets put its review diff over
// the 2 MB review ceiling, and 3,850,576 bytes of it are these 1,695 JSON files; seam=a throwaway git repository and git's own glob
// pathspecs; no_claim=the task generator's own --check.
test('company-v2 and personal-v2 dev task JSON is left out of review, and task.toml files, set-level files and other sets are still reviewed', () => {
  // Stand-in paths only, as above: a real task path named here would keep that file in /ship's review diff.
  const kept = [
    'tasks/multiuser/company-v2/dev/stand-in/task.toml',
    'tasks/multiuser/company-v2/README.md',
    'tasks/multiuser/company-v2/dev.seed',
    'tasks/multiuser/company-v2/clusters.json',
    'tasks/multiuser/personal-v2/dev/stand-in/task.toml',
    'tasks/multiuser/personal-v2/clusters.json',
    'tasks/multiuser/company-v2/heldout/stand-in/spec.json',
    'tasks/multiuser/company-v3/dev/stand-in/spec.json',
  ];
  const dropped = [
    'tasks/multiuser/company-v2/dev/stand-in/spec.json',
    'tasks/multiuser/company-v2/dev/stand-in/mutations/not_bait.json',
    'tasks/multiuser/personal-v2/dev/stand-in/oracle.json',
    'tasks/multiuser/personal-v2/dev/stand-in/mutations/item_x.json',
  ];
  expect(reviewed([...kept, ...dropped])).toEqual([...kept].sort());
});

// Value: protects=the analysis.json exclusion for the Claude Code 2.1.322 rerun hides only that run's analysis.json files
// under its results folders, at any depth, so the analysis.md beside each one, its other analysis files and every other
// run's analysis.json still reach /ship's readers; fails_when=the pattern is dropped, widened to other runs or to
// *analysis.json, or loses its results* anchor; why_new=the rerun's seven generated analysis.json files put its review diff
// at about 7.3 MB, over the 2 MB review ceiling, and bun run verify rebuilds them from the committed trial records and
// compares them value by value; seam=a throwaway git repository and git's own glob pathspecs; no_claim=the rebuild check itself.
test("the Claude Code 2.1.322 rerun's analysis.json files are left out of review, and other runs and other analysis files are still reviewed", () => {
  // Stand-in paths only, as above: a real results path named here would keep that file in /ship's review diff.
  const kept = [
    'docs/benchmarks/2026-11-12-fable-5-2-coding-cc322/results/stand-in/analysis.md',
    'docs/benchmarks/2026-11-12-fable-5-2-coding-cc322/results/stand-in/drift.json',
    'docs/benchmarks/2026-11-12-fable-5-2-coding-cc322/prereg/analysis.json',
    'docs/benchmarks/2026-11-07-frontier-harness/results/stand-in/analysis.json',
    'docs/benchmarks/2026-11-09-failure-mining/results/stand-in/analysis.json',
  ];
  const dropped = [
    'docs/benchmarks/2026-11-12-fable-5-2-coding-cc322/results/stand-in/analysis.json',
    'docs/benchmarks/2026-11-12-fable-5-2-coding-cc322/results-x/deep/stand-in/analysis.json',
  ];
  expect(reviewed([...kept, ...dropped])).toEqual([...kept].sort());
});

// Value: protects=the nested results exclusions hide trial folders and <shard>.manifest.json files at any depth under a
// results folder, plus four generated file groups in the skill-resolver run only, so report.md, analysis.md, shards.json,
// that run's small trial id lists and other check files, allowlists, notes, trials folders outside results* and every
// other run's checks, summaries and tool output still reach
// /ship's readers; fails_when=a pattern is dropped, widened past its results* anchor, or the run-specific ones are widened
// to every run; why_new=#449's merged results keep 6,936 trial files one level deeper (results/merged/trials/**) than the
// existing results*/trials/** pattern reaches, and with its shard manifests its reader diff measured 44,030,099 bytes
// against gstack's 2,000,000 byte ceiling; seam=a throwaway git repository and git's own glob pathspecs; no_claim=gstack's
// rule that keeps any file named exactly manifest.json in review (with internal-task).
test('nested results trials and shard manifests, and the skill-resolver run\'s generated files, are left out of review; reports, notes and other runs are still reviewed', () => {
  // Stand-in paths only, as above: a real results path named here would keep that file in /ship's review diff.
  const kept = [
    'docs/benchmarks/run-x/report.md',
    'docs/benchmarks/run-x/results/merged/report.md',
    'docs/benchmarks/run-x/results/merged/shards.json',
    'docs/benchmarks/run-x/results/analysis/analysis.md',
    'docs/benchmarks/run-x/results/notes.md',
    'docs/benchmarks/run-x/prereg/trials/stand-in.json',
    'docs/benchmarks/run-x/results/merged/stand-in.shard.json',
    'docs/benchmarks/run-x/results/checks/stand-in.json',
    'docs/benchmarks/run-x/results/merged/summary.md',
    'docs/benchmarks/run-x/results/tools/stand-in.txt',
    'docs/benchmarks/2026-11-08-skill-resolver/report.md',
    'docs/benchmarks/2026-11-08-skill-resolver/results/checks/stand-in.txt',
    'docs/benchmarks/2026-11-08-skill-resolver/results/tools/stand-in.ts',
    'docs/benchmarks/2026-11-08-skill-resolver/results/analysis/analysis.md',
    'docs/benchmarks/2026-11-08-skill-resolver/results/checks/stand-in.json',
    'docs/benchmarks/2026-11-08-skill-resolver/results/tools/stand-in-trials.txt',
    'publication/allowlists.json',
  ];
  const dropped = [
    'docs/benchmarks/run-x/results/merged/trials/t1/trial.json',
    'docs/benchmarks/run-x/results-b/merged/deep/trials/t1/turns.txt',
    'docs/benchmarks/run-x/results/merged/stand-in.manifest.json',
    'docs/benchmarks/run-x/results/shards/s1/stand-in.manifest.json',
    'docs/benchmarks/2026-11-08-skill-resolver/results/analysis/analysis.json',
    'docs/benchmarks/2026-11-08-skill-resolver/results-x/deep/analysis.json',
    'docs/benchmarks/2026-11-08-skill-resolver/results/checks/sett-stand-in.json',
    'docs/benchmarks/2026-11-08-skill-resolver/results/merged/summary.md',
    'docs/benchmarks/2026-11-08-skill-resolver/results/tools/openclaw-phase-b-stand-in.txt',
  ];
  expect(reviewed([...kept, ...dropped])).toEqual([...kept].sort());
});

// Value: protects=a preregistration's pins.sha256 (one hash line per pinned file) is declared content and left out of review,
// so it no longer keeps every pinned task file in /ship's diff by naming its path, while the preregistration, its prereg.json
// and shards.json and any other .sha256 file still reach the readers; fails_when=the pattern is dropped from either list,
// widened past the top of a benchmark folder, or loosened to *.sha256; why_new=#538 pins 2,645 task files and its
// pins.sha256 named them all, so gstack kept them as named by code; seam=a throwaway git repository and git's own glob
// pathspecs; no_claim=gstack's consumer scan or its 2,000-file cap.
test('a preregistration\'s pins.sha256 is declared content and left out of review, and the files beside it are still reviewed', () => {
  const kept = [
    'docs/benchmarks/2026-01-01-stand-in/PREREGISTRATION.md',
    'docs/benchmarks/2026-01-01-stand-in/prereg.json',
    'docs/benchmarks/2026-01-01-stand-in/shards.json',
    'docs/benchmarks/2026-01-01-stand-in/MANIFEST.sha256',
    'docs/benchmarks/2026-01-01-stand-in/preflight/pins.sha256',
  ];
  const dropped = ['docs/benchmarks/2026-01-01-stand-in/pins.sha256'];
  expect(reviewed([...kept, ...dropped])).toEqual([...kept].sort());
  expect(POLICY.review_content_patterns).toContain('docs/benchmarks/*/pins.sha256');
});

// Value: protects=the gbrain access-leaks exclusion hides only JSON under that run's results/ (its generated
// analysis tables, comparison JSON and leak preflight copies), so the run's top-level JSON, every preflight receipt, its
// report, its Markdown tables and every other run's JSON still reach /ship's readers; fails_when=the pattern is widened
// to other runs, to the run's top level or to preflight/, or matches Markdown; why_new=the results pull request's review diff was 5.6 MB, about 4.7 MB of it these JSON
// files, over the 2 MB review ceiling, and bun run verify rebuilds the published numbers from the committed trial
// records; seam=a throwaway git repository and git's own glob pathspecs; no_claim=the rebuild check itself.
test("the gbrain access-leaks run's results JSON is left out of review, and its preflight receipts, top-level files, Markdown and other runs are still reviewed", () => {
  const run = 'docs/benchmarks/2026-11-09-gbrain-access-leaks';
  const kept = [
    run + '/stand-in.json',
    run + '/report-stand-in.md',
    run + '/results/analysis/stand-in.md',
    run + '/preflight/stand-in/notes.md',
    run + '/preflight/prereg.json',
    run + '/preflight/stand-in/gbrain-check/check.json',
    run + '/preflight/stand-in/leak/stand-in.json',
    run + '/prereg/stand-in.json',
    'docs/benchmarks/2026-11-07-frontier-harness/results/analysis/stand-in.json',
    'docs/benchmarks/2026-11-09-failure-mining/preflight/stand-in/check.json',
  ];
  const dropped = [
    run + '/results/stand-in.json',
    run + '/results/analysis/stand-in.json',
    run + '/results/stand-in.leak-preflight-x.json',
  ];
  expect(reviewed([...kept, ...dropped])).toEqual([...kept].sort());
});

// Value: protects=the *-v2 dev task pattern, which replaces the company-v2 and personal-v2 entries, hides only dev task
// JSON in sets whose name ends in -v2, so a future company-v20 or team-v2-beta set, heldout folders, v0.x sets and v3
// sets stay reviewed, and company-v2-l5 and personal-v2x keep their own exact entries; fails_when=the pattern loses
// its separator after -v2 or its dev/ anchor; why_new=the two entries became one to make room within gstack's 64-pattern
// limit; seam=a throwaway git repository and git's own glob pathspecs; no_claim=which sets exist today.
test('the *-v2 dev task pattern matches only dev task JSON in sets whose name ends in -v2', () => {
  const kept = [
    'tasks/multiuser/company-v20/dev/stand-in/spec.json',
    'tasks/multiuser/team-v2-beta/dev/stand-in/spec.json',
    'tasks/multiuser/v2/dev/stand-in/spec.json',
    'tasks/multiuser/company-v3/dev/stand-in/spec.json',
    'tasks/multiuser/v0.3/dev/stand-in/spec.json',
    'tasks/multiuser/company-v2/heldout/stand-in/spec.json',
    'tasks/multiuser/company-v2-l5/dev/stand-in/task.toml',
  ];
  const dropped = [
    'tasks/multiuser/company-v2/dev/stand-in/spec.json',
    'tasks/multiuser/personal-v2/dev/stand-in/oracle.json',
    'tasks/multiuser/company-v2-l5/dev/stand-in/spec.json',
    'tasks/multiuser/personal-v2x/dev/stand-in/spec.json',
  ];
  expect(reviewed([...kept, ...dropped])).toEqual([...kept].sort());
});

// Value: protects=gstack refuses a review_exclude_paths list longer than 64 patterns, and it reads the list from the base
// branch, so one pattern too many on main stops every pull request's review; fails_when=a pattern is added past 64;
// why_new=one merge took main to 65 patterns and no /ship could run; seam=the policy file itself; no_claim=gstack's own
// limit, which this test copies.
test('review_exclude_paths stays within gstack\'s 64-pattern limit', () => {
  advisory('.gstack/ship-policy.json', 'review_exclude_paths has more than 64 entries', () => {
    expect(POLICY.review_exclude_paths.length).toBeLessThanOrEqual(64);
  });
});

// Value: protects=every SQLite file under a benchmark folder stays out of review wherever it sits, and a run's merge/
// folder loses only its per-shard *.manifest.json files, so the merge plan and any script there still reach /ship's
// readers; fails_when=the sqlite pattern is narrowed back to named stage folders, or the merge pattern widens to merge/**
// or to other json; why_new=#619's reviewer diff was over the 2 MB ceiling and the list was at its 64-pattern cap, so the
// seven per-folder sqlite patterns became one; seam=a throwaway git repository and git's own glob pathspecs;
// no_claim=gstack's ceiling or its named-by-code rule.
test('SQLite files anywhere under a benchmark and per-shard merge manifests are left out, and the merge plan is still reviewed', () => {
  const kept = [
    'docs/benchmarks/run-x/merge/merge-plan.json',
    'docs/benchmarks/run-x/merge/check.ts',
    'docs/benchmarks/run-x/merge/README.md',
    'docs/benchmarks/run-x/smoke/notes.md',
  ];
  const dropped = [
    'docs/benchmarks/run-x/smoke/cc.ledger.sqlite',
    'docs/benchmarks/run-x/results/shards/s1/ledger.sqlite',
    'docs/benchmarks/run-x/merge/c-s01.manifest.json',
  ];
  expect(reviewed([...kept, ...dropped])).toEqual([...kept].sort());
});

/** The files a /ship reader still sees under readers.forbid_paths, which gstack drops with one `:(top,exclude,glob)` pathspec each and never keeps back. */
function readable(paths: string[]): string[] {
  const forbid = (JSON.parse(readFileSync(resolve(import.meta.dir, '..', '.gstack', 'ship-policy.json'), 'utf8')) as { readers: { forbid_paths: string[] } }).readers.forbid_paths;
  const dir = mkdtempSync(join(tmpdir(), 'ship-policy-forbid-'));
  try {
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir };
    spawnSync('git', ['init', '-q'], { cwd: dir, env });
    for (const p of paths) { mkdirSync(join(dir, dirname(p)), { recursive: true }); writeFileSync(join(dir, p), 'x\n'); }
    spawnSync('git', ['add', '--', ...paths], { cwd: dir, env });
    const r = spawnSync('git', ['ls-files', '--', '.', ...forbid.map((p) => ':(top,exclude,glob)' + p)], { cwd: dir, env, encoding: 'utf8' });
    expect(r.status).toBe(0);
    return r.stdout.trim().split('\n').filter(Boolean).sort();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Value: protects=readers skip only the always-on engineer task tree's copied upstream files (snapshot lockfiles,
// package manifests and patches, hidden tests) and its per-ticket week-grade.py copies, so the window manifests, run order,
// Dockerfiles, recipes, the builder's requirements files, test scripts and ticket files still reach /ship's readers; fails_when=a forbid pattern is widened to tasks/week-eng/** or to a
// whole window or ticket folder; why_new=the task tree's 128 MB diff is over the review ceiling, and forbid_paths, unlike
// review_exclude_paths, keeps no code back; seam=a throwaway git repository and git's own glob pathspecs;
// no_claim=whether the copied files match upstream or the reviewed grader.
test('week-eng readers skip only copied upstream lockfiles, manifests, patches, hidden tests and grader copies, and builder-written files stay readable', () => {
  const kept = [
    'tasks/week-eng/README.md',
    'tasks/week-eng/run-order.json',
    'tasks/week-eng/w-x/window.json',
    'tasks/week-eng/w-x/oracle-check.json',
    'tasks/week-eng/w-x/environment/Dockerfile',
    'tasks/week-eng/w-x/environment/recipe.json',
    'tasks/week-eng/w-x/environment/snapshots/abc/requirements.in',
    'tasks/week-eng/w-x/environment/snapshots/abc/groups.txt',
    'tasks/week-eng/w-x/environment/snapshots/abc/reqfiles.txt',
    'tasks/week-eng/w-x/environment/snapshots/abc/lockpins.txt',
    'tasks/week-eng/w-x/environment/snapshots/abc/pyproject.toml',
    'tasks/week-eng/w-x/t01/task.toml',
    'tasks/week-eng/w-x/t01/tests/test.sh',
    'tasks/week-eng/w-x/t01/tests/weekgrade_pytest.py',
    'tasks/week-eng/w-x/t01/tests/p2p-shared.json.gz',
  ];
  const dropped = [
    'tasks/week-eng/w-x/environment/snapshots/abc/pnpm-lock.yaml',
    'tasks/week-eng/w-x/environment/snapshots/abc/packages/core/package.json',
    'tasks/week-eng/w-x/environment/snapshots/abc/go.sum',
    'tasks/week-eng/w-x/environment/snapshots/abc/pdm.lock',
    'tasks/week-eng/w-x/environment/snapshots/abc/patches/cac@6.7.14.patch',
    'tasks/week-eng/w-x/t01/tests/hidden/tests/test_x.py',
    'tasks/week-eng/w-x/t12/tests/week-grade.py',
  ];
  expect(readable([...kept, ...dropped])).toEqual([...kept].sort());
});

// Value: protects=every per-ticket week-grade.py, which readers.forbid_paths hides from /ship, stays byte-identical to
// the reviewed scripts/week-eng/week-grade.py, so a grader edit can only land through the reviewed copy;
// fails_when=one ticket's copy drifts from the script or is missing beside its test.sh; why_new=hiding the 452 copies keeps the task tree under the review
// ceiling, and this check takes review's place for them; seam=the checked-in task tree; no_claim=what the grader scores or
// whether the other task files match what the build script writes.
test('every ticket has a week-grade.py copy that matches the reviewed grader script byte for byte', () => {
  const root = resolve(import.meta.dir, '..');
  if (!existsSync(join(root, 'tasks', 'week-eng'))) return;
  const tickets = [...new Bun.Glob('tasks/week-eng/*/t*/tests/test.sh').scanSync({ cwd: root })].map((p) => dirname(p)).sort();
  expect(tickets.length).toBeGreaterThan(0);
  const source = readFileSync(join(root, 'scripts', 'week-eng', 'week-grade.py'));
  const differs = (p: string) => !existsSync(join(root, p)) || !readFileSync(join(root, p)).equals(source);
  expect(tickets.map((d) => d + '/week-grade.py').filter(differs)).toEqual([]);
});

// Value: protects=review_exclude_paths keeps headroom below gstack's 64-pattern ceiling and contains only unique,
// well-formed relative globs; fails_when=review_exclude_paths grows past 52 entries, gains duplicates, or embeds path
// traversal or raw git pathspec prefixes; why_new=the list reached 61/64 before collapsing redundant single-run patterns;
// seam=the policy file itself; no_claim=gstack's own schema validator.
test('review_exclude_paths keeps headroom below 64 and has only unique, well-formed relative globs', () => {
  advisory('.gstack/ship-policy.json', 'review_exclude_paths has more than 52 entries', () => {
    expect(POLICY.review_exclude_paths.length).toBeLessThanOrEqual(52);
  });
  expect(new Set(POLICY.review_exclude_paths).size).toBe(POLICY.review_exclude_paths.length);
  for (const p of POLICY.review_exclude_paths) {
    expect(typeof p).toBe('string');
    expect(p.trim()).toBe(p);
    expect(p.length).toBeGreaterThan(0);
    expect(p.startsWith('/')).toBe(false);
    expect(p.startsWith(':(')).toBe(false);
    expect(p.split('/').includes('..')).toBe(false);
  }
});

// Value: protects=collapsing single-run stage, probe-manifest, and shootout analysis globs never widens onto other runs,
// results/shards receipts, run-root scoring files, sibling docs, or non-regenerated analysis.json files; fails_when=a
// collapsed glob drops its run anchor or widens over sibling files or other benchmarks; why_new=keeping 12 collapsed slots
// free without hiding any extra file across other benchmarks; seam=a throwaway git repository and git's own glob pathspecs;
// no_claim=gstack's reader selection.
test('collapsed single-run globs stay anchored and keep receipts, sibling docs, and other runs in review', () => {
  const qmRun = ['docs', 'benchmarks', '2026-11-06-qm-s1-edition'].join('/');
  const probeRun = ['docs', 'benchmarks', '2026-11-06-prompt-archaeology-joint'].join('/');
  const shootoutRun = ['docs', 'benchmarks', '2026-11-16-frontier-shootout'].join('/');
  const kept = [
    'docs/benchmarks/run-x/results/shards/s1/preflight-clean-arm.json',
    'docs/benchmarks/run-x/results/shards/s1/attestation.json',
    'docs/benchmarks/run-x/results/shards/s1/accounting.json',
    'docs/benchmarks/run-x/grader-audit-overrides.jsonl',
    'docs/benchmarks/run-x/gold.jsonl',
    'docs/benchmarks/run-x/correction/regraded/A/grades.jsonl',
    'docs/benchmarks/run-x/probe/stand-in.manifest.json',
    'docs/benchmarks/run-x/probe/sub/manifest.json',
    'docs/benchmarks/run-x/main/shards/s1/stand-in.json',
    'docs/benchmarks/2026-11-14-fable-5-2-coding-diagnosis/results/stand-in/analysis.json',
    'docs/benchmarks/run-x/results/stand-in/summary-extra.json',
    'docs/benchmarks/run-x/merge/nested/stand-in.manifest.json',
    qmRun + '/main/stand-in-report.md',
    qmRun + '/headroom/stand-in-analysis.py',
    probeRun + '/probe/sub/stand-in.manifest.json',
    probeRun + '/probe/stand-in-decision.json',
    shootoutRun + '/stand-in-spec.json',
    shootoutRun + '/results/analysis/stand-in.md',
    'world/seed/stand-in.json',
  ];
  const dropped = [
    qmRun + '/main/trials/t1/stand-in.json',
    qmRun + '/forced/shards/s1/stand-in.json',
    qmRun + '/pilot/trials/t1/stand-in.json',
    probeRun + '/probe/manifest.json',
    probeRun + '/probe/stand-in.manifest.json',
    shootoutRun + '/results/analysis/analysis-stand-in.json',
    'docs/benchmarks/run-x/results/stand-in/summary.json',
    'docs/benchmarks/run-x/results/stand-in/summary.regraded.json',
  ];
  expect(reviewed([...kept, ...dropped])).toEqual([...kept].sort());
});

// Value: protects=review_exclude_paths never hides tracked code, test, workflow, policy, harness, or world files, and the
// collapsed patterns match the exact same tracked file set as the 12 patterns they replaced (0 lost, 0 added); fails_when=
// any exclusion pattern hides executable/policy/world files or drifts from the pre-collapse tracked exclusion set;
// why_new=proving zero widening across every tracked file in the repository; seam=git ls-files on the live repository with
// git's own :(top,exclude,glob) and :(top,glob) pathspecs; no_claim=untracked or ignored local files.
test('review_exclude_paths hides zero tracked code/policy/world files and preserves exact tracked-file coverage for collapsed globs', () => {
  const root = resolve(import.meta.dir, '..');
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? tmpdir() };
  const all = spawnSync('git', ['ls-files'], { cwd: root, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  expect(all.status).toBe(0);
  const kept = spawnSync(
    'git',
    ['ls-files', '--', '.', ...POLICY.review_exclude_paths.map((p) => ':(top,exclude,glob)' + p)],
    { cwd: root, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  expect(kept.status).toBe(0);
  const keptSet = new Set(kept.stdout.split('\n').filter(Boolean));
  const codeExt = /\.(ts|tsx|js|jsx|mjs|cjs|py|sh|yml|yaml|toml|sql|rs|go)$/i;
  const protectedRoot = /^(runner|gbrain|tests|\.github|\.gstack|publication|harnesses|world)\//;
  const hiddenCode = all.stdout
    .split('\n')
    .filter((f) => f && !keptSet.has(f) && (codeExt.test(f) || protectedRoot.test(f)));
  expect(hiddenCode).toEqual([]);

  const shootoutDir = ['docs', 'benchmarks', '2026-11-16-frontier-shootout', 'results', 'analysis'].join('/');
  const replaced = [
    'docs/benchmarks/*/probe/*.manifest.json',
    'docs/benchmarks/*/probe/**/manifest.json',
    'docs/benchmarks/*/main/trials/**',
    'docs/benchmarks/*/main/shards/**',
    'docs/benchmarks/*/main/*.ndjson',
    'docs/benchmarks/*/forced/trials/**',
    'docs/benchmarks/*/forced/shards/**',
    'docs/benchmarks/*/headroom/shards/**',
    'docs/benchmarks/*/headroom/*.ndjson',
    'docs/benchmarks/*/calibration/trials/**',
    'docs/benchmarks/*/calibration/shards/**',
    'docs/benchmarks/*/pilot/trials/**',
    'docs/benchmarks/*/pilot/shards/**',
    'docs/benchmarks/*/pilot/*.ndjson',
    shootoutDir + '/analysis.json',
    shootoutDir + '/analysis-original-rule.json',
  ];
  const replacements = [
    ['docs', 'benchmarks', '2026-11-06-prompt-archaeology-joint', 'probe', '*manifest.json'].join('/'),
    ['docs', 'benchmarks', '2026-11-06-qm-s1-edition', '*', 'trials', '**'].join('/'),
    ['docs', 'benchmarks', '2026-11-06-qm-s1-edition', '*', 'shards', '**'].join('/'),
    shootoutDir + '/analysis*.json',
  ];
  for (const p of replacements) expect(POLICY.review_exclude_paths).toContain(p);
  const baseline = [...POLICY.review_exclude_paths.filter((p) => !replacements.includes(p)), ...replaced];
  const baselineKept = spawnSync(
    'git',
    ['ls-files', '--', '.', ...baseline.map((p) => ':(top,exclude,glob)' + p)],
    { cwd: root, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  expect(baselineKept.status).toBe(0);
  const baselineKeptSet = new Set(baselineKept.stdout.split('\n').filter(Boolean));
  const migratedRoots = [
    ['docs', 'benchmarks', '2026-11-06-qm-s1-edition'].join('/') + '/',
    ['docs', 'benchmarks', '2026-11-06-prompt-archaeology-joint', 'probe'].join('/') + '/',
    shootoutDir + '/',
  ];
  const lostInMigratedRuns = [...keptSet].filter(
    (f) => !baselineKeptSet.has(f) && migratedRoots.some((prefix) => f.startsWith(prefix)),
  );
  const newlyHidden = [...baselineKeptSet].filter((f) => !keptSet.has(f));
  expect(lostInMigratedRuns).toEqual([]);
  expect(newlyHidden).toEqual([]);
});
