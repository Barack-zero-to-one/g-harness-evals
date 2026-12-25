import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { modelName, release, RUN_COLUMNS, score, zip } from '../scripts/run-table/build';

const root = join(import.meta.dir, '..');
const { files, built } = release(root);
const text = (name: string) => new TextDecoder().decode(files.find(([file]) => file === name)![1]);

describe('the table of all runs', () => {
  test('reproduces every published figure it compares', () => {
    expect(built.problems).toEqual([]);
    expect(built.studies.reduce((n, s) => n + s.checks, 0)).toBeGreaterThan(2000);
  });

  test('has one row per run: every record line is a run, a copy of one, or a run that never started', () => {
    for (const s of built.studies) expect([s.study, s.runs.length + s.copies + s.never_started]).toEqual([s.study, s.lines]);
    expect(new Set(built.runs.map((r) => r.run_id)).size).toBe(built.runs.length);
  });

  test('counts each try once, except where a top-up starts its numbers again', () => {
    const tries = new Map<string, number>();
    for (const r of built.runs) if (r.counted) {
      const key = [r.study, r.setup, r.model, r.harness, r.task, r.attempt].join(' ');
      tries.set(key, (tries.get(key) ?? 0) + 1);
    }
    const twice = [...tries].filter(([, n]) => n > 1).map(([key]) => key);
    expect(twice.filter((key) => !key.startsWith('2026-11-17-gbrain-install gbrain-0.60.760/openclaw-sol-'))).toEqual([]);
    expect(twice.length).toBe(7);
  });

  test('leaves out the runs the reports replaced or dropped after they ran', () => {
    const count = (study: string, status: string) => built.runs.filter((r) => r.study === study && r.status === status).length;
    expect(count('2026-11-17-gbrain-install', 'replaced')).toBe(7);
    expect(count('2026-11-17-gbrain-install', 'not_counted')).toBe(2);
    expect(count('2026-12-review-proven-bugs', 'not_counted')).toBe(300);
    expect(built.runs.filter((r) => r.setup.startsWith('baseline-3/') && r.status === 'not_counted').length).toBe(54);
  });

  test('names the study, task, model and setup of every run, and says why a study has no rows', () => {
    expect(built.runs.filter((r) => !r.study || !r.task || !r.setup || !r.model.includes(':') || !r.record_url.includes('#L'))).toEqual([]);
    expect(built.studies.filter((s) => !s.runs.length && !s.note).map((s) => s.study)).toEqual([]);
  });

  test('links each run to the line of its own record', () => {
    for (const run of built.runs.filter((_, i) => i % 9973 === 0 && !built.runs[i]!.record_file.endsWith('.csv'))) {
      const path = decodeURI(run.record_url.split('/blob/all-runs-v1/')[1]!.split('#')[0]!);
      const line = JSON.parse(readFileSync(join(root, path), 'utf8').split('\n')[Number(run.record_url.split('#L')[1]) - 1]!);
      if (line.trial_id) expect(`${run.study}:${line.trial_id}`).toBe(run.run_id.replace(/#\d+$/, ''));
    }
  });

  test('the guide explains every column, and its links work outside the repository', () => {
    const guide = text('README.md');
    for (const column of RUN_COLUMNS) expect(guide).toContain(`\`${column}\``);
    for (const rule of new Set(built.runs.map((r) => r.solved_rule))) expect(guide).toContain(`\`${rule}\``);
    expect(guide.match(/\]\((?!https:|#)[^)]+\)/g)).toBeNull();
  });

  test('the example prints the published cost per solved task', () => {
    const dir = mkdtempSync(join(tmpdir(), 'run-table-'));
    try {
      writeFileSync(join(dir, 'runs.csv'), text('runs.csv'));
      writeFileSync(join(dir, 'example.py'), text('example.py'));
      const run = Bun.spawnSync(['python3', 'example.py'], { cwd: dir });
      expect(run.stdout.toString()).toBe('neon-pi: 76 of 104 runs solved, $1.16 per solved task\nneon-gemini-cli: 79 of 104 runs solved, $1.46 per solved task\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('scoring', () => {
  const trial = (over: object) => ({ trial_id: 't', grade: 'pass', termination: 'completed', ...over });
  test('keeps the grade unless the study has a rule against it', () => {
    expect(score(trial({}), {}, new Set())).toEqual({ solved: 1, solved_rule: 'as_graded' });
    expect(score(trial({ termination: 'timeout' }), {}, new Set())).toEqual({ solved: 1, solved_rule: 'as_graded' });
    expect(score(trial({ termination: 'timeout' }), { timeouts: 'fail' }, new Set())).toEqual({ solved: 0, solved_rule: 'timeout_fails' });
    expect(score(trial({}), {}, new Set(['t']))).toEqual({ solved: 0, solved_rule: 'answer_key_fails' });
  });
  test('leaves the result empty when there is none', () => {
    expect(score(trial({ termination: 'model_error' }), {}, new Set())).toEqual({ solved: '', solved_rule: 'not_scored' });
    expect(score(trial({ grade: 'n/a' }), {}, new Set())).toEqual({ solved: '', solved_rule: 'no_pass_or_fail' });
  });
  test('gives one name to a model written three ways', () => {
    expect(['claude-opus-5-5', 'anthropic/claude-opus-5-5', 'anthropic:claude-opus-5-5'].map(modelName)).toEqual(Array(3).fill('anthropic:claude-opus-5-5'));
  });
});

test('the zip unpacks to the same bytes and never carries a date of its own', () => {
  const data = new TextEncoder().encode('a,b\n1,2\n');
  const packed = Buffer.from(zip([['dir/a.csv', data]]));
  expect(packed.equals(Buffer.from(zip([['dir/a.csv', data]])))).toBe(true);
  const size = packed.readUInt32LE(18);
  const start = 30 + packed.readUInt16LE(26);
  expect(inflateRawSync(packed.subarray(start, start + size)).toString()).toBe('a,b\n1,2\n');
});
