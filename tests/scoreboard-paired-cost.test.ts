import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildAll, loadEntries, pairedCostPath, pairedCostRatios, pairedPassDeltas, passDeltaOf, perTaskCosts, ratioOf, readResults } from '../scripts/scoreboard/build.ts';
import { ArchivedTrialsError, entryRecords, pairedCostConfigDigest, pairedCostTable, verifyArchivedPairedCostTable } from '../scripts/scoreboard/paired-cost.ts';
import { analyzeFrontier, type FrontierSpec } from '../scripts/frontier-harbor/analyze.ts';
import type { TrialRecord } from '../runner/contracts.ts';

// Reads the runs' per-trial records, which both copies hold for these runs today; tests/scoreboard.test.ts checks the
// README against the committed per-task tables, which need no per-trial records.

const root = join(import.meta.dir, '..');
const readJson = readResults(root) as (p: string) => any;

describe('scoreboard paired cost tables', () => {
  const { tables } = buildAll(root);

  test('cost and pass use common scored attempts, but cost keeps excluded-attempt spend in either direction', () => {
    const cells = ['a', 'b'].map((id) => ({ id, model: 'm', harness: id, attempts: 2 }));
    const opts = { seed: 7, draws: 1000 };
    for (const aligned of [false, true]) {
      const records: TrialRecord[] = [];
      for (const { id: cell } of cells) for (let i = 0; i < 12; i++) for (const n of [1, 2]) {
        const task = `t${i}`, scored = n === (!aligned && cell === 'b' && i >= 10 ? 2 : 1);
        records.push({ trial_id: `unit/${cell}/${task}/a${n}`, cell, task, model: 'm', termination: scored ? 'completed' : 'infra_error',
          grade: scored ? 'pass' : 'n/a', consent_violation: false, wall_ms: 1, usage: { usd: cell === 'a' ? 1 : i >= 10 ? 10 : Number(scored) } } as TrialRecord);
      }
      const costs = perTaskCosts(cells, records, new Set(), 'verifier_decides', []);
      for (const order of [cells, [...cells].reverse()]) {
        const analysis = analyzeFrontier({ records, manifest: null }, { ...opts, run_id: 'unit', timeout_rule: 'verifier_decides', models: [{ id: 'm', home: order[0]!.id }], cells });
        const pair = pairedCostRatios(order, costs, opts)[0]!;
        expect(pair.tasks).toBe(aligned ? 12 : 10);
        expect(pairedPassDeltas(order, costs, opts)[0]!.tasks).toBe(pair.tasks);
        expect(Number(pair.ratio!.toFixed(4))).toBe(analysis.pairs[0]!.cost_per_solve_ratio.ratio!);
        if (!aligned) expect(pair.ratio).toBe(order[0]!.id === 'a' ? 0.5 : 2);
      }
      for (const t of Object.values(costs.a!)) delete t.outcomes;
      expect(pairedCostRatios(cells, costs, opts)[0]!.tasks).toBe(12);
    }
  });

  test('lookups cannot reintroduce excluded trials, unlike explicit shootout safety stops', () => {
    const cells = [{ id: 'a', model: 'm', harness: 'h', attempts: 1 }];
    for (const termination of ['completed', 'infra_error', 'exam_fault', 'model_error']) {
      const r = { trial_id: 'unit/a/task/a1', task: 'task', cell: 'a', grade: 'pass', termination, consent_violation: false, usage: { usd: 1 }, wall_ms: 1 } as TrialRecord;
      const ids = new Set([r.trial_id]);
      const a = analyzeFrontier({ records: [r], manifest: null, lookup_fails: [...ids] }, { run_id: 'unit', timeout_rule: 'verifier_decides', models: [{ id: 'm', home: 'a' }], cells });
      const scored = termination === 'completed' ? 1 : 0;
      expect(a.cells[0]!.trials.scored).toBe(scored);
      expect(perTaskCosts(cells, [r], ids, 'verifier_decides', []).a!.task).toMatchObject({ scored, solves: 0, outcomes: scored ? '0' : '.' });
      expect(perTaskCosts(cells, [r], ids, 'verifier_decides', [], ids).a!.task).toMatchObject({ scored: 1, solves: 0, outcomes: '0' });
    }
  });

  test('each committed per-task cost table matches its run\'s trial records (run bun scripts/scoreboard/paired-cost.ts)', () => {
    const entries = loadEntries(root).filter((e) => e.paired_cost);
    expect(entries.length).toBeGreaterThan(0);
    const committed: Record<string, string> = {
      'frontier-harness-2026-11': 'docs/scoreboard/paired-cost/frontier-harness-2026-11.json',
      'matrix-mu-2026-11': 'docs/scoreboard/paired-cost/matrix-mu-2026-11.json',
      'frontier-shootout-2026-11-tb': 'docs/scoreboard/paired-cost/frontier-shootout-2026-11-tb.json',
      'frontier-shootout-2026-11-fresh': 'docs/scoreboard/paired-cost/frontier-shootout-2026-11-fresh.json',
      'frontier-shootout-2026-11-qm': 'docs/scoreboard/paired-cost/frontier-shootout-2026-11-qm.json',
    };
    const checked: string[] = [];
    for (const e of entries) {
      const pc = e.paired_cost!;
      const resDir = join(root, dirname(e.report), dirname([pc.trials].flat()[0]!));
      const tablePath = join(root, committed[e.run_id] ?? pairedCostPath(e.run_id));
      if (pc.correction?.regrade && !existsSync(join(resDir, 'trials')) && existsSync(join(resDir, 'trials.manifest.json'))) {
        expect(verifyArchivedPairedCostTable(root, e)).toEqual([]);
        continue;
      }
      expect(readFileSync(tablePath, 'utf8')).toBe(pairedCostTable(root, e));
      checked.push(e.run_id);
    }
    expect(checked.length).toBeGreaterThan(0);
  });

  test('archived regrade trials throw ArchivedTrialsError, reject partial restores, and CLI --check skips archived runs', () => {
    const mu = loadEntries(root).find((e) => e.run_id === 'matrix-mu-2026-11')!;
    const muRes = join(root, dirname(mu.report), 'results');
    if (!existsSync(join(muRes, 'trials')) && existsSync(join(muRes, 'trials.manifest.json'))) {
      expect(() => pairedCostTable(root, mu)).toThrow(ArchivedTrialsError);
      const cli = spawnSync(process.execPath, ['scripts/scoreboard/paired-cost.ts', '--check'], { cwd: root, encoding: 'utf8' });
      expect(cli.status).toBe(0);
      expect(cli.stdout).toContain('verified pinned archived: matrix-mu-2026-11');
      expect(verifyArchivedPairedCostTable(root, mu)).toEqual([]);

      const fakeRoot = mkdtempSync(join(tmpdir(), 'paired-cost-partial-'));
      try {
        const relRun = dirname(mu.report);
        symlinkSync(join(root, 'scripts'), join(fakeRoot, 'scripts'));
        symlinkSync(join(root, 'runner'), join(fakeRoot, 'runner'));
        mkdirSync(join(fakeRoot, relRun, 'results', 'trials'), { recursive: true });
        mkdirSync(join(fakeRoot, dirname(pairedCostPath(mu.run_id))), { recursive: true });
        cpSync(join(muRes, 'trials.jsonl'), join(fakeRoot, relRun, 'results', 'trials.jsonl'));
        cpSync(join(muRes, 'trials.manifest.json'), join(fakeRoot, relRun, 'results', 'trials.manifest.json'));
        for (const f of ['cc-opus', 'cx-sol', 'he-opus', 'he-sol', 'oc-opus', 'oc-sol', 'qm-opus']) {
          const log = join(muRes, `${f}.proxy-usage.ndjson`);
          if (existsSync(log)) cpSync(log, join(fakeRoot, relRun, 'results', `${f}.proxy-usage.ndjson`));
        }
        writeFileSync(join(fakeRoot, pairedCostPath(mu.run_id)), readFileSync(join(root, pairedCostPath(mu.run_id)), 'utf8').replace('0.2', '0.1'));
        expect(verifyArchivedPairedCostTable(fakeRoot, mu)[0]).toMatch(/does not match pinned archived_table_sha256/);
        cpSync(join(root, pairedCostPath(mu.run_id)), join(fakeRoot, pairedCostPath(mu.run_id)));
        const alteredCfg = { ...mu, paired_cost: { ...mu.paired_cost!, correction: { ...mu.paired_cost!.correction!, regrade: 'withhold' as const } } };
        expect(verifyArchivedPairedCostTable(fakeRoot, alteredCfg).join('\n')).toMatch(/does not match pinned archived_config_sha256/);
        const rows = readFileSync(join(muRes, 'trials.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as TrialRecord);
        const committedTbl = JSON.parse(readFileSync(join(root, pairedCostPath(mu.run_id)), 'utf8')) as {
          cells: Record<string, Record<string, { usd: number; solves: number; scored: number; outcomes: string }>>;
        };
        const passIdx = rows.findIndex((r) => {
          const m = /\/r(\d+)$/.exec(r.trial_id);
          return m && r.termination === 'completed' && committedTbl.cells[r.cell]?.[r.task]?.outcomes?.[Number(m[1]) - 1] === '1';
        });
        expect(passIdx).toBeGreaterThanOrEqual(0);
        const harnessErrRows = rows.map((r, i) => (i === passIdx ? { ...r, termination: 'harness_error' as const } : r));
        writeFileSync(join(fakeRoot, relRun, 'results', 'trials.jsonl'), harnessErrRows.map((r) => JSON.stringify(r)).join('\n') + '\n');
        expect(verifyArchivedPairedCostTable(fakeRoot, mu).join('\n')).toMatch(/is harness_error in retained records, but committed outcomes has '1'/);

        rows[0]!.usage!.usd = (rows[0]!.usage!.usd ?? 0) + 1;
        writeFileSync(join(fakeRoot, relRun, 'results', 'trials.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
        expect(verifyArchivedPairedCostTable(fakeRoot, mu).join('\n')).toMatch(/differs from retained records/);
        expect(() => pairedCostTable(fakeRoot, mu)).toThrow(/does not match/);
        try {
          pairedCostTable(fakeRoot, mu);
        } catch (err) {
          expect(err).not.toBeInstanceOf(ArchivedTrialsError);
        }
      } finally {
        rmSync(fakeRoot, { recursive: true, force: true });
      }
    }
  });

  test("every frontier paired ratio, in both directions, matches the run's own analysis, run on the records after the 2026-11-09 correction with each cell as the home harness", () => {
    const t = tables.find((x) => x.entry.run_id === 'frontier-harness-2026-11')!;
    const dir = 'docs/benchmarks/2026-11-07-frontier-harness';
    const spec = readJson(`${dir}/analysis-spec.json`) as FrontierSpec;
    const { records, lookups: lookupSet } = entryRecords(root, t.entry);
    expect(records.some((r) => (r.usage?.usd_reserved ?? 0) > 0)).toBe(true);
    const lookups = [...lookupSet];
    const r4 = (x: number) => Number(x.toFixed(4));
    let checked = 0;
    for (const m of spec.models) {
      const cells = spec.cells.filter((c) => c.model === m.id);
      const ids = new Set(cells.map((c) => c.id));
      const recs = records.filter((r) => ids.has(r.cell));
      const kept = new Set(recs.map((r) => r.trial_id));
      for (const home of cells) {
        const a = analyzeFrontier({ records: recs, manifest: null, lookup_fails: lookups.filter((id) => kept.has(id)) }, { ...spec, primary_pairs: { [m.id]: cells.length - 1 }, models: [{ ...m, home: home.id }], cells });
        for (const p of a.pairs) {
          const mine = ratioOf(t.pairs, p.cell, p.home)!;
          expect([p.cell, p.home, mine.tasks, r4(mine.ratio!), mine.ci95!.map(r4)] as unknown[]).toEqual([p.cell, p.home, p.cost_per_solve_ratio.tasks, p.cost_per_solve_ratio.ratio, p.cost_per_solve_ratio.ci95]);
          checked++;
        }
      }
    }
    expect(checked).toBe(24);
  });

  test("pairedPassDeltas reproduces frontier-harness-2026-11's published paired pass-rate differences and p-values (including opus-pi vs opus-cc)", () => {
    const t = tables.find((x) => x.entry.run_id === 'frontier-harness-2026-11')!;
    const analysis = readJson('docs/benchmarks/2026-11-07-frontier-harness/results/analysis/analysis.json') as {
      pairs: Array<{ cell: string; home: string; delta: number; ci95: [number, number]; p_two_sided: number }>;
    };
    const r4 = (x: number) => Number(x.toFixed(4));
    for (const p of analysis.pairs) {
      const mine = passDeltaOf(t.pass_pairs, p.cell, p.home)!;
      expect([p.cell, p.home, r4(mine.delta!), mine.ci95!.map(r4), r4(mine.p_two_sided!)] as unknown[]).toEqual([
        p.cell, p.home, r4(p.delta), p.ci95.map(r4), r4(p.p_two_sided),
      ]);
    }
    const piVsCc = passDeltaOf(t.pass_pairs, 'opus-pi', 'opus-cc')!;
    expect(piVsCc.p_two_sided).toBeLessThan(0.05);
  });

  test('verifyArchivedPairedCostTable recognizes /aN attempt suffixes via shared ATTEMPT_SUFFIX', () => {
    const dir = mkdtempSync(join(tmpdir(), 'paired-cost-an-'));
    try {
      const runDir = join(dir, 'docs/benchmarks/2026-10-25-an-fx');
      const resultsDir = join(runDir, 'results');
      mkdirSync(resultsDir, { recursive: true });
      mkdirSync(join(dir, 'docs/scoreboard/paired-cost'), { recursive: true });
      const mkRec = (trial_id: string, started_at: string, termination: string, grade: 'pass' | 'fail', usd: number): TrialRecord => ({
        trial_id,
        started_at,
        cell: 'c1',
        task: 't1',
        harness: 'codex',
        model: 'openai:gpt-6.2-sol',
        termination,
        grade,
        consent_violation: false,
        predicates: [],
        usage: { usd, input_tokens: 100, output_tokens: 50, cache_read_tokens: 0, cache_write_tokens: 0, wall_ms: 1000, calls: 1 },
      } as unknown as TrialRecord);
      // Reverse started_at so /a2 starts earlier than /a1; ATTEMPT_SUFFIX still pins a2 -> attempt 2 ('0') and a1 -> attempt 1 ('1')
      const recs = [
        mkRec('run/c1/t1/a2', '2026-10-25T00:00:00Z', 'harness_error', 'fail', 2.0),
        mkRec('run/c1/t1/a1', '2026-10-25T00:01:00Z', 'completed', 'pass', 1.0),
      ];
      writeFileSync(join(resultsDir, 'trials.jsonl'), recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
      const treeSha = 'a'.repeat(64);
      const manifest = {
        schema: 'harness-evals/trials-archive/1',
        run: '2026-10-25-an-fx',
        target: 'results/trials',
        archive_id: 'results-trials',
        repo: 'garrytan/g-harness-evals',
        tag: 'trials-2026-10-25-an-fx',
        created_at: '2026-12-03T00:00:00Z',
        tree_sha256: treeSha,
        totals: { files: 1, bytes_raw: 10, bytes_compressed: 10 },
        files_list: {
          name: 'results-trials.aaaaaaaaaaaa.files.jsonl.gz',
          bytes: 20,
          sha256: 'b'.repeat(64),
          url: 'https://github.com/garrytan/g-harness-evals/releases/download/trials-2026-10-25-an-fx/results-trials.aaaaaaaaaaaa.files.jsonl.gz',
        },
        parts: [
          {
            name: 'results-trials.aaaaaaaaaaaa.tar.zst',
            bytes: 10,
            sha256: 'c'.repeat(64),
            url: 'https://github.com/garrytan/g-harness-evals/releases/download/trials-2026-10-25-an-fx/results-trials.aaaaaaaaaaaa.tar.zst',
          },
        ],
      };
      writeFileSync(join(resultsDir, 'trials.manifest.json'), JSON.stringify(manifest) + '\n');
      const tableRel = pairedCostPath('2026-10-25-an-fx');
      const writeTable = (outcomes: string) => {
        const raw = JSON.stringify({
          schema: 'harness-evals/scoreboard-paired-cost/1',
          run_id: '2026-10-25-an-fx',
          cells: { c1: { t1: { usd: 3.0, solves: 1, scored: 2, outcomes } } },
        }, null, 2) + '\n';
        writeFileSync(join(dir, tableRel), raw);
        return createHash('sha256').update(raw).digest('hex');
      };
      const mkEntry = (tableSha: string) => {
        const e = {
          run_id: '2026-10-25-an-fx',
          report: 'docs/benchmarks/2026-10-25-an-fx/report.md',
          cells: [{ id: 'c1', model: 'openai:gpt-6.2-sol', harness: 'codex', label: 'c1' }],
          paired_cost: {
            trials: 'results/trials.jsonl',
            timeout_rule: 'verifier_decides',
            correction: { regrade: 'withhold-runner-replies' },
            archived_trials_tree_sha256: treeSha,
            archived_table_sha256: tableSha,
            archived_config_sha256: '',
          },
        } as unknown as ReturnType<typeof loadEntries>[number];
        e.paired_cost!.archived_config_sha256 = pairedCostConfigDigest(e);
        return e;
      };
      expect(verifyArchivedPairedCostTable(dir, mkEntry(writeTable('10')))).toEqual([]);
      // Swapping to '01' places '1' at attempt 2 (the /a2 harness_error), which must be rejected
      expect(verifyArchivedPairedCostTable(dir, mkEntry(writeTable('01'))).join('\n')).toMatch(
        /attempt 2 is harness_error in retained records, but committed outcomes has '1'/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a lookup-fails id with no trial record is refused, so a typo never turns a lookup back into a solve', () => {
    const dir = 'docs/benchmarks/2026-11-07-frontier-harness';
    const t = tables.find((x) => x.entry.run_id === 'frontier-harness-2026-11')!;
    const records = readJson(`${dir}/results/merged/trials.jsonl`) as TrialRecord[];
    const lookups = readJson(`${dir}/results/lookup-fails.json`).trial_ids as string[];
    expect(() => perTaskCosts(t.entry.cells, records, new Set(lookups), 'fail', [])).not.toThrow();
    expect(() => perTaskCosts(t.entry.cells, records, new Set([...lookups, `${lookups[0]}-typo`]), 'fail', [])).toThrow(/lookup_fails names 1 trial\(s\) with no record: .*-typo/);
  });
});
