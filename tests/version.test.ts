// The release version is written in three places that must agree: VERSION, package.json and the newest CHANGELOG.md section
// (CLAUDE.md: versions follow VERSION and package.json; every pull request cuts a release since 0.0.6).
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { advisory } from '../scripts/ci/warn.ts';

const ROOT = resolve(import.meta.dir, '..');

test('VERSION, package.json and the newest CHANGELOG.md section name the same release', () => {
  const version = readFileSync(join(ROOT, 'VERSION'), 'utf8').trim();
  expect(version).toMatch(/^\d+\.\d+\.\d+$/);
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };
  const heading = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8').match(/^## \[([^\]]+)\] - (\d{4}-\d{2}-\d{2})$/m);
  advisory('VERSION', 'The release version differs between VERSION, package.json and CHANGELOG.md', () => {
    expect({ 'package.json': pkg.version, 'CHANGELOG.md': heading?.[1] }).toEqual({ 'package.json': version, 'CHANGELOG.md': version });
  });
});

// Value: protects=a pregate key gstack added in a later release comes with a ship-policy floor at that release, so a crew
// machine on an older gstack is told to upgrade instead of refusing the whole policy as an unknown key on every push;
// fails_when=timeout_s stays in .gstack/pregate.json while min_gstack_version drops below 1.91.364.0; why_new=the /ship
// fix-check on #148 found timeout_s landing with the floor still at 1.91.311.0; seam=none; no_claim=gstack's own parsing.
test('pregate timeout_s comes with a gstack floor of 1.91.364.0 or later', () => {
  const pregate = JSON.parse(readFileSync(join(ROOT, '.gstack', 'pregate.json'), 'utf8')) as { timeout_s?: number };
  if (pregate.timeout_s === undefined) return;
  const floor = (JSON.parse(readFileSync(join(ROOT, '.gstack', 'ship-policy.json'), 'utf8')) as { min_gstack_version: string }).min_gstack_version.split('.').map(Number);
  const release = [1, 91, 364, 0];
  const firstDiff = release.findIndex((n, i) => (floor[i] ?? 0) !== n);
  advisory('.gstack/ship-policy.json', 'min_gstack_version is older than a key in pregate.json needs', () => {
    expect({ floor: floor.join('.'), needed: release.join('.'), ok: firstDiff === -1 || (floor[firstDiff] ?? 0) > release[firstDiff] }).toMatchObject({ ok: true });
  });
});

// Value: protects=ship_lanes_from and run_profiles (gstack 1.94.0.0, CI carry) come with a ship-policy floor at 1.94.4.0
// or later, the R66 roll-out release, so a crew machine on an older gstack is told to upgrade instead of refusing the
// whole policy as an unknown key; fails_when=either key stays in .gstack/pregate.json while min_gstack_version drops
// below 1.94.4.0; why_new=gstack 1.93.x lists no ship_lanes_from key and rejects pregate.json with PREGATE_CONFIG_INVALID;
// seam=none; no_claim=gstack's own parsing.
test('pregate CI carry keys come with a gstack floor of 1.94.4.0 or later', () => {
  const pregate = JSON.parse(readFileSync(join(ROOT, '.gstack', 'pregate.json'), 'utf8')) as Record<string, unknown>;
  if (!('ship_lanes_from' in pregate) && !('run_profiles' in pregate)) return;
  const floor = (JSON.parse(readFileSync(join(ROOT, '.gstack', 'ship-policy.json'), 'utf8')) as { min_gstack_version: string }).min_gstack_version.split('.').map(Number);
  const release = [1, 94, 4, 0];
  const firstDiff = release.findIndex((n, i) => (floor[i] ?? 0) !== n);
  advisory('.gstack/ship-policy.json', 'min_gstack_version is older than a key in pregate.json needs', () => {
    expect({ floor: floor.join('.'), needed: release.join('.'), ok: firstDiff === -1 || (floor[firstDiff] ?? 0) > release[firstDiff] }).toMatchObject({ ok: true });
  });
});

// Value: protects=a run_profiles entry's tree_log_step (gstack 1.102.1.0, the CI log fallback for a missing checks-tree
// artifact) comes with a ship-policy floor at 1.102.1.0 or later and names exactly one step of the profile's own jobs in
// its workflow, and that step prints the GSTACK_TREE_JSON line for the profile's artifact, so an older gstack is told to
// upgrade instead of refusing the whole policy as an unknown key, and a renamed or moved step does not silently turn the
// fallback off; fails_when=tree_log_step stays in .gstack/pregate.json while min_gstack_version drops below 1.102.1.0, or
// the profile's jobs no longer hold exactly one step with that name, or that step stops printing GSTACK_TREE_JSON
// <artifact>; why_new=the /ship review on #518 noted the first guard counted step names across all of ci.yml, not the
// profile's jobs; seam=none; no_claim=gstack's own parsing or GitHub's log format.
test('pregate tree_log_step comes with a gstack floor of 1.102.1.0 or later and names one emitting step of the profile jobs', () => {
  type Profile = { workflow: string; jobs: string[]; artifact: string; tree_log_step?: string };
  const pregate = JSON.parse(readFileSync(join(ROOT, '.gstack', 'pregate.json'), 'utf8')) as { run_profiles?: Record<string, Profile> };
  const profiles = Object.values(pregate.run_profiles ?? {}).filter((p) => p.tree_log_step !== undefined);
  if (profiles.length === 0) return;
  const floor = (JSON.parse(readFileSync(join(ROOT, '.gstack', 'ship-policy.json'), 'utf8')) as { min_gstack_version: string }).min_gstack_version.split('.').map(Number);
  const release = [1, 102, 1, 0];
  const firstDiff = release.findIndex((n, i) => (floor[i] ?? 0) !== n);
  advisory('.gstack/ship-policy.json', 'min_gstack_version is older than a key in pregate.json needs', () => {
    expect({ floor: floor.join('.'), needed: release.join('.'), ok: firstDiff === -1 || (floor[firstDiff] ?? 0) > release[firstDiff] }).toMatchObject({ ok: true });
  });
  for (const p of profiles) {
    const workflow = Bun.YAML.parse(readFileSync(join(ROOT, '.github', 'workflows', p.workflow), 'utf8')) as { jobs: Record<string, { steps?: { name?: string; run?: string }[] }> };
    const hits = p.jobs.flatMap((job) => (workflow.jobs[job]?.steps ?? []).filter((s) => s.name === p.tree_log_step));
    expect(hits.length).toBe(1);
    expect(hits[0]?.run ?? '').toContain(`GSTACK_TREE_JSON ${p.artifact} `);
  }
});

// Value: protects=no Markdown page but CHANGELOG.md names the current release, so a pull request renumbered after another
// merges changes only VERSION, package.json and CHANGELOG.md, which gstack's receipt carry counts as release metadata;
// fails_when=a page (README's version line, a hub page's opening, a page changelog entry) writes v<VERSION> or
// "harness-evals <VERSION>" again; why_new=README's version line and its "moves from X to Y" entry made every renumber a
// product change, and #150's carry was refused (RECEIPT_CARRY_PRODUCT_CHANGED); seam=git ls-files; no_claim=gstack's
// carry itself, which needs gstack installed.
test('no Markdown page but CHANGELOG.md names the current release', () => {
  const version = readFileSync(join(ROOT, 'VERSION'), 'utf8').trim();
  const files = spawnSync('git', ['ls-files', '*.md'], { cwd: ROOT, encoding: 'utf8' }).stdout.split('\n').filter((f) => f && f !== 'CHANGELOG.md');
  expect(files).toContain('README.md');
  const escaped = version.replace(/\./g, '\\.');
  const stamp = new RegExp(`(?:\\bv|harness-evals )${escaped}(?![0-9])`);
  const offenders = files.filter((f) => stamp.test(readFileSync(join(ROOT, f), 'utf8')));
  advisory(offenders[0] ?? 'VERSION', 'A page other than CHANGELOG.md names the current release', () => {
    expect(offenders).toEqual([]);
  });
});
