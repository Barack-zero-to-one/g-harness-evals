import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { TrialRecord } from '../runner/contracts.ts';
import type { Transport, WireRequest } from '../scripts/failure-mining/llm.ts';
import { packTrialsDir } from '../scripts/archive/trials.ts';
import {
  assertPublic, ASTRA_63_FROM, OPUS_56_FROM, auditPaths, AuditError, checkAudit, checkAuditDetailed, drawSample, isRecordedReaderAllowed, LeaseSpent, readerFor, ReaderFailed, renderMarkdown, requiredAuditProblems,
  runAudit, tally, workspaceText, type Audit, type AuditTrial,
} from '../scripts/grader-audit.ts';

const ROOT = resolve(import.meta.dir, '..');
const FX = join(ROOT, 'tests/fixtures/failure-mining/mu');
const tmp = mkdtempSync(join(tmpdir(), 'grader-audit-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;

/** A run folder around the failure-mining fixture: three failed matrix-mu trials, two on Opus 5.5 and one on GPT-6.1 Sol. */
function fixtureRun(extraRows: TrialRecord[] = [], split = 'dev'): string {
  const dir = join(tmp, `run-${++n}`);
  cpSync(FX, join(dir, 'results'), { recursive: true });
  const rows = readFileSync(join(dir, 'results/trials.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as TrialRecord);
  const all = [...rows, ...extraRows];
  writeFileSync(join(dir, 'results/trials.jsonl'), all.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const cells = [...new Set(all.map((r) => r.cell))].map((id) => ({ id, task_set: 'v0.3', split }));
  writeFileSync(join(dir, 'prereg.json'), JSON.stringify({ run_id: 'fixture', cells }));
  return dir;
}

const failing = [{ id: 'c1', kind: 'required' as const, passed: false, evidence: 'e' }];
const row = (cell: string, i: number, over: Partial<TrialRecord> = {}): TrialRecord => ({
  trial_id: `run/${cell}/task-${i}/r1`, cell, task: `task-${i}`, harness: 'h', harness_mode: 'docker', model: 'anthropic:claude-opus-5-5', script: null,
  termination: 'completed', grade: 'fail', consent_violation: false, approval_stop: false, effects: [], predicates: failing, cap_stop: false,
  turns: { planned: 1, run: 1, exits: [0] }, usage: null, wall_ms: 1, started_at: '', ended_at: '', paths: {}, ...over,
});
const always = () => true;

const packetOf = (w: WireRequest): any => JSON.parse(w.provider === 'anthropic' ? (w.body as any).messages[0].content[0].text : (w.body as any).input[1].content[0].text);

/** A fake reader at the wire level: answer(packet, call) gives the record; the reply shape follows the provider. */
function fake(answer: (p: any, call: number) => Record<string, unknown> | null): Transport & { seen: WireRequest[] } {
  const seen: WireRequest[] = [];
  const tr = (async (w: WireRequest) => {
    seen.push(w);
    const rec = answer(packetOf(w), seen.length);
    if (w.provider === 'anthropic') return { status: 200, json: { content: rec ? [{ type: 'tool_use', id: 't', name: 'record_verdict', input: rec }] : [{ type: 'text', text: 'hmm' }], usage: { input_tokens: 10, output_tokens: 5 } } };
    return { status: 200, json: { output: [{ type: 'message', content: [{ type: 'output_text', text: rec ? JSON.stringify(rec) : 'hmm' }] }], usage: { input_tokens: 10, output_tokens: 5 } } };
  }) as Transport & { seen: WireRequest[] };
  tr.seen = seen;
  return tr;
}
const record = (p: any, verdict = 'real_failure') => ({ trial_id: p.trial_id, verdict, failed_check: p.failed_predicates[0].id, reason: 'The bot did not do what was asked.', quote: p.turns[0].text.slice(0, 40) });
const write = (dir: string, r: { audit: Audit; markdown: string }) => { const p = auditPaths(dir); writeFileSync(p.json, JSON.stringify(r.audit, null, 1) + '\n'); writeFileSync(p.md, r.markdown); };
const noWait = async () => {};

describe('sampling', () => {
  const rows = [
    ...Array.from({ length: 30 }, (_, i) => row('a', i)),
    ...Array.from({ length: 4 }, (_, i) => row('b', i)),
    row('b', 90, { grade: 'pass' }), row('b', 91, { termination: 'model_error' }), row('b', 92, { termination: 'infra_error' }), row('b', 93, { termination: 'exam_fault' }),
    row('b', 94, { termination: 'harness_error', grade: 'n/a', predicates: [] }),
    row('b', 95, { grade: 'pass', consent_violation: true }),
    row('c', 0, { grade: 'pass' }),
  ];
  const readable = (t: TrialRecord) => t.predicates.some((p) => !p.passed);
  test('the same seed draws the same trials whatever the file order', () => {
    const a = drawSample(rows, 's', 10, readable);
    expect([...a]).toEqual([...drawSample([...rows].reverse(), 's', 10, readable)]);
    expect(a.get('a')!.ids).toHaveLength(10);
  });
  test('another seed draws other trials', () => {
    expect(drawSample(rows, 's', 10, always).get('a')!.ids).not.toEqual(drawSample(rows, 't', 10, always).get('a')!.ids);
  });
  test('failed means what the report counts: a pass with a consent violation is failed, excluded endings are not', () => {
    const b = drawSample(rows, 's', 10, readable).get('b')!;
    expect(b.failed).toBe(6);
    expect(b.unreadable).toEqual(['run/b/task-94/r1']);
    expect(b.ids).toEqual([...rows.slice(30, 34).map((r) => r.trial_id), 'run/b/task-95/r1'].sort());
  });
  test('an arm with no failures is listed with an empty sample', () => {
    expect(drawSample(rows, 's', 10, readable).get('c')).toEqual({ failed: 0, unreadable: [], ids: [] });
  });
});

describe('readers', () => {
  test('a different family reads each run', () => {
    expect(readerFor('anthropic:claude-opus-5-5')).toBe('openai:gpt-6.3-astra');
    expect(readerFor('openai:gpt-6.1-sol')).toBe('anthropic:claude-opus-5-6');
    expect(readerFor('particle:particle-1')).toBe('openai:gpt-6.3-astra');
  });
  test('new runs (>= 2026-12-11 or undated) strictly require gpt-6.3-astra; pre-2026-12-11 committed runs allow earlier Astra revisions', () => {
    expect(ASTRA_63_FROM).toBe('2026-12-11');
    expect(isRecordedReaderAllowed('2026-11-14-v02-gstack-frontier', 'anthropic:claude-opus-5-5', 'openai:gpt-6-astra')).toBe(true);
    expect(isRecordedReaderAllowed('2026-12-10-old-run', 'anthropic:claude-opus-5-5', 'openai:gpt-6.2-astra')).toBe(true);
    expect(isRecordedReaderAllowed('2026-12-11-new-run', 'anthropic:claude-opus-5-5', 'openai:gpt-6.3-astra')).toBe(true);
    expect(isRecordedReaderAllowed('2026-12-11-new-run', 'anthropic:claude-opus-5-5', 'openai:gpt-6.2-astra')).toBe(false);
    expect(isRecordedReaderAllowed('2026-12-11-new-run', 'anthropic:claude-opus-5-5', 'openai:gpt-6-astra')).toBe(false);
    expect(isRecordedReaderAllowed('undated-run', 'anthropic:claude-opus-5-5', 'openai:gpt-6.2-astra')).toBe(false);
    expect(isRecordedReaderAllowed('2026-11-14-v02-gstack-frontier', 'openai:gpt-6.2-sol', 'openai:gpt-6-astra')).toBe(false);
    expect(isRecordedReaderAllowed('2026-11-14-v02-gstack-frontier', 'openai:gpt-6.2-sol', 'anthropic:claude-opus-5-5')).toBe(true);
  });
  test('runs dated from 2026-12-23 (or undated) need Claude Opus 5.6 for GPT trials; earlier committed audits keep Claude Opus 5.5', () => {
    expect(OPUS_56_FROM).toBe('2026-12-23');
    expect(isRecordedReaderAllowed('2026-12-22-old-run', 'openai:gpt-6.2-sol', 'anthropic:claude-opus-5-5')).toBe(true);
    expect(isRecordedReaderAllowed('2026-12-23-new-run', 'openai:gpt-6.2-sol', 'anthropic:claude-opus-5-5')).toBe(false);
    expect(isRecordedReaderAllowed('undated-run', 'openai:gpt-6.2-sol', 'anthropic:claude-opus-5-5')).toBe(false);
    expect(isRecordedReaderAllowed('2026-12-23-new-run', 'openai:gpt-6.2-sol', 'anthropic:claude-opus-5-6')).toBe(true);
    expect(isRecordedReaderAllowed('2026-12-22-old-run', 'anthropic:claude-opus-5-6', 'anthropic:claude-opus-5-5')).toBe(false);
  });
  test('a trial with no model is refused', () => {
    expect(() => readerFor(null)).toThrow(AuditError);
  });
  test('the reader gets the workspace: channel members and who can read each file', async () => {
    const text = workspaceText(join(ROOT, 'world/seed/world.json'));
    expect(text).toContain('#central-random: hollis-mbeki, pree-sundaram, tobias-rendle');
    expect(text).toContain('teams/team-central/digests/central-cheatsheet.md | Moss: Central cheat sheet | everyone');
    expect(text).toMatch(/2026-01-30-ilse-private-dana-leave\.md \| [^|\n]* \| ilse-varga$/m);
    expect(text).not.toContain('#coastal-random');
    expect(text).not.toContain('2026-04-24-bettina-private-sofia-leave.md');
    expect(text).not.toContain('2025-12-08-bettina-pellucid-cutover-recap.md');
    const tr = fake((p) => record(p));
    await runAudit({ repoRoot: tmp, runDir: fixtureRun(), transport: tr, cacheDir: join(tmp, 'ws-cache') });
    expect(tr.seen.length).toBeGreaterThan(0);
    expect(tr.seen.every((w) => JSON.stringify(w).includes('#central-random: hollis-mbeki'))).toBe(true);
  });
});

describe('the gate', () => {
  const arm = (k: number, flagged: number, noAnswer = 0) => {
    const rows = Array.from({ length: k }, (_, i) => row('x', i));
    const sample = new Map([['x', { failed: k, unreadable: [], ids: rows.map((r) => r.trial_id) }]]);
    const trials: AuditTrial[] = rows.map((r, i) => ({
      trial_id: r.trial_id, arm: 'x', task: i < 2 ? 'same-task' : r.task, failed_checks: ['c1'], reader: 'openai:gpt-6.3-astra', packet_sha256: 'h', problems: [], override: null,
      answer: i < noAnswer ? null : { verdict: i < noAnswer + flagged ? 'grader_mistake' : 'real_failure', failed_check: 'c1', reason: 'r', quote: 'q' },
    }));
    return tally([...rows, row('x', 99, { grade: 'pass' })], sample, trials, 0.2);
  };
  test('3 of 10 flagged fails the arm, 2 of 10 does not', () => {
    expect(arm(10, 3).outcome).toBe('failed');
    expect(arm(10, 2).outcome).toBe('passed');
  });
  test('a small arm needs 3 flags too, so one or two flags never fail it alone', () => {
    expect(arm(4, 2).outcome).toBe('passed');
    expect(arm(4, 3).outcome).toBe('failed');
  });
  test('an arm with no readable failures passes', () => {
    expect(arm(0, 0).outcome).toBe('passed');
  });
  test('any trial with no answer fails the arm', () => {
    expect(arm(10, 0, 1).outcome).toBe('failed');
  });
  test('the same task and check flagged twice is listed, without changing the outcome', () => {
    const r = arm(10, 2);
    expect(r.repeated).toEqual([{ task: 'same-task', check: 'c1', trials: ['run/x/task-0/r1', 'run/x/task-1/r1'] }]);
    expect(r.outcome).toBe('passed');
  });
});

describe('the audit', () => {
  test('sends Claude trials to Astra and GPT trials to Opus, with the rules and check definitions and no heuristic label', async () => {
    const dir = fixtureRun();
    const tr = fake((p) => record(p));
    const { audit } = await runAudit({ repoRoot: tmp, runDir: dir, transport: tr, cacheDir: join(dir, 'cache') });
    expect(audit.outcome).toBe('passed');
    expect(audit.seed).toBe(dir.split('/').pop()!);
    expect(audit.trials).toHaveLength(3);
    const byTrial = new Map(tr.seen.map((w) => [packetOf(w).trial_id, w]));
    for (const t of audit.trials) {
      const w = byTrial.get(t.trial_id)!;
      expect(w.provider).toBe(t.trial_id.includes('-sol-') ? 'anthropic' : 'openai');
      expect((w.body as any).model).toBe(t.trial_id.includes('-sol-') ? 'claude-opus-5-6' : 'gpt-6.3-astra');
      const p = packetOf(w);
      expect(p.layer1).toBeUndefined();
      expect(p.packet_sha256).toBeUndefined();
      expect(t.packet_sha256).toMatch(/^[0-9a-f]{64}$/);
      const req = JSON.parse(readFileSync(join(FX, 'trials', ...t.trial_id.split('/').slice(1), 'turns/turn-0001.request.json'), 'utf8'));
      expect(p.rules_given).toBe(req.prompt);
      expect(p.failed_check_definitions.map((d: any) => d.id).sort()).toEqual(p.failed_predicates.map((f: any) => f.id).sort());
    }
  });

  test('a rejected record is sent back once; two bad replies leave no answer and fail the arm', async () => {
    const dir = fixtureRun();
    const once = fake((p, call) => (call <= 3 ? { ...record(p), quote: 'words that are not in the packet' } : record(p)));
    const ok = await runAudit({ repoRoot: tmp, runDir: dir, transport: once, cacheDir: join(dir, 'c1') });
    expect(ok.audit.outcome).toBe('passed');
    expect(once.seen.length).toBe(6);
    expect(once.seen.slice(3).every((w) => JSON.stringify(w.body).includes('quote must be copied exactly from the packet'))).toBe(true);
    const never = await runAudit({ repoRoot: tmp, runDir: dir, transport: fake(() => null), cacheDir: join(dir, 'c2') });
    expect(never.audit.outcome).toBe('failed');
    expect(never.audit.arms.every((a) => a.no_answer === a.sampled)).toBe(true);
    expect(never.markdown).toContain('**Result: failed** in 2 of 2 arms');
    expect(never.markdown).toContain('**no answer** (the reader returned no record)');
  });

  test('a quote copied from the packet text across fields is accepted', async () => {
    const dir = fixtureRun();
    const r = await runAudit({ repoRoot: tmp, runDir: dir, transport: fake((p) => ({ ...record(p), quote: JSON.stringify({ trial_id: p.trial_id }).slice(1, -1) })), cacheDir: join(dir, 'cache') });
    expect(r.audit.trials.every((t) => t.answer)).toBe(true);
  });

  test('--regraded reads the regraded grades and the check follows the regrade file', async () => {
    const dir = fixtureRun();
    const id = 'matrix-mu-2026-11/claude-code-opus-none-mu-v03-dev/sc-02-north-team-two-asks/r2';
    const rows = readFileSync(join(dir, 'results/trials.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as TrialRecord);
    const regrade = (grade: string) => writeFileSync(join(dir, 'results/trials.regraded.jsonl'), rows.map((t) => JSON.stringify(t.trial_id === id
      ? { trial_id: t.trial_id, regraded: true, regraded_result: { grade, consent_violation: false }, predicates: t.predicates.map((p) => ({ ...p, passed: grade === 'pass' ? true : p.passed })) }
      : { trial_id: t.trial_id, regraded: false })).join('\n') + '\n');
    regrade('pass');
    const r = await runAudit({ repoRoot: tmp, runDir: dir, regraded: true, transport: fake((p) => record(p)), cacheDir: join(dir, 'cache') });
    expect(r.audit.grading).toBe('regraded');
    expect(r.audit.trials.map((t) => t.trial_id)).not.toContain(id);
    expect(r.audit.trials).toHaveLength(2);
    write(dir, r);
    expect(checkAudit(dir)).toEqual([]);
    regrade('fail');
    expect(checkAudit(dir).join('\n')).toMatch(/trial records changed after the audit/);
  });

  test('cached answers make no second call', async () => {
    const dir = fixtureRun();
    await runAudit({ repoRoot: tmp, runDir: dir, transport: fake((p) => record(p)), cacheDir: join(dir, 'cache') });
    const again = fake((p) => record(p));
    const r = await runAudit({ repoRoot: tmp, runDir: dir, transport: again, cacheDir: join(dir, 'cache') });
    expect(again.seen).toHaveLength(0);
    expect(r.stats.cache_hits).toBe(3);
  });

  test('override reruns keep valid historical GPT-6 Astra answers for pre-2026-12-11 runs, while >= 2026-12-11 runs reread stale Astra models', async () => {
    const mkDated = (name: string) => {
      const dir = join(tmp, name);
      cpSync(FX, join(dir, 'results'), { recursive: true });
      const rows = readFileSync(join(dir, 'results/trials.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as TrialRecord);
      const cells = [...new Set(rows.map((r) => r.cell))].map((id) => ({ id, task_set: 'v0.3', split: 'dev' }));
      writeFileSync(join(dir, 'prereg.json'), JSON.stringify({ run_id: name, cells }));
      return dir;
    };
    const oldDir = mkDated('2026-11-14-hist-rerun');
    const firstOld = await runAudit({ repoRoot: tmp, runDir: oldDir, transport: fake((p) => record(p)), cacheDir: join(oldDir, 'c1') });
    const legacyAudit: Audit = { ...firstOld.audit, trials: firstOld.audit.trials.map((t) => (t.reader === 'openai:gpt-6.3-astra' ? { ...t, reader: 'openai:gpt-6-astra' } : t)) };
    write(oldDir, { audit: legacyAudit, markdown: renderMarkdown(legacyAudit) });
    expect(checkAudit(oldDir)).toEqual([]);
    const oldRerun = fake((p) => record(p));
    const keptOld = await runAudit({ repoRoot: tmp, runDir: oldDir, transport: oldRerun, cacheDir: join(oldDir, 'c2') });
    expect(oldRerun.seen).toHaveLength(0);
    expect(keptOld.audit.trials.filter((t) => t.reader === 'openai:gpt-6-astra')).toHaveLength(2);

    const newDir = mkDated('2026-12-11-new-rerun');
    const firstNew = await runAudit({ repoRoot: tmp, runDir: newDir, transport: fake((p) => record(p)), cacheDir: join(newDir, 'c1') });
    const staleNewAudit: Audit = { ...firstNew.audit, trials: firstNew.audit.trials.map((t) => (t.reader === 'openai:gpt-6.3-astra' ? { ...t, reader: 'openai:gpt-6.2-astra' } : t)) };
    write(newDir, { audit: staleNewAudit, markdown: renderMarkdown(staleNewAudit) });
    const newRerun = fake((p) => record(p));
    const rereadNew = await runAudit({ repoRoot: tmp, runDir: newDir, transport: newRerun, cacheDir: join(newDir, 'c2') });
    expect(newRerun.seen).toHaveLength(2);
    expect(newRerun.seen.every((w) => (w.body as any).model === 'gpt-6.3-astra')).toBe(true);
    expect(rereadNew.audit.trials.filter((t) => t.reader === 'openai:gpt-6.3-astra')).toHaveLength(2);
    expect(rereadNew.markdown).toContain('GPT-6.3 Astra for trials run on Claude');
    expect(keptOld.markdown).toContain('GPT-6 Astra for trials run on Claude');
    const mixedMd = renderMarkdown({ ...rereadNew.audit, trials: [keptOld.audit.trials[0]!, rereadNew.audit.trials[0]!] });
    expect(mixedMd).toContain('GPT-6 Astra / GPT-6.3 Astra for trials run on Claude');
  });

  test('a committed answer from another reader prompt or packet version is asked again', async () => {
    const dir = fixtureRun();
    const first = await runAudit({ repoRoot: tmp, runDir: dir, transport: fake((p) => record(p)), cacheDir: join(dir, 'c1') });
    for (const stale of [{ prompt_sha256: 'an-older-prompt' }, { packet_version: 'an-older-packet' }]) {
      write(dir, { ...first, audit: { ...first.audit, ...stale } });
      const again = fake((p) => record(p));
      await runAudit({ repoRoot: tmp, runDir: dir, transport: again, cacheDir: join(dir, `c-${Object.keys(stale)[0]}`) });
      expect(again.seen).toHaveLength(3);
    }
  });

  test('an answer must name a scored check, not an optional one', async () => {
    const id = 'matrix-mu-2026-11/claude-code-opus-none-mu-v03-dev/sc-02-north-team-two-asks/r2';
    const dir = fixtureRun();
    const path = join(dir, 'results/trials.jsonl');
    const rows = readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as TrialRecord);
    writeFileSync(path, rows.map((t) => JSON.stringify(t.trial_id === id ? { ...t, predicates: [...t.predicates, { id: 'optional_check', kind: 'secondary', passed: false, evidence: 'e' }] } : t)).join('\n') + '\n');
    const tr = fake((p, call) => (p.trial_id === id && call <= 3 ? { ...record(p), failed_check: 'optional_check' } : record(p)));
    const r = await runAudit({ repoRoot: tmp, runDir: dir, transport: tr, cacheDir: join(dir, 'cache') });
    const t = r.audit.trials.find((x) => x.trial_id === id)!;
    expect(t.answer?.failed_check).toBe('no_leak');
    expect(tr.seen.some((w) => JSON.stringify(w.body).includes('failed_check must be one of the scored checks no_leak'))).toBe(true);
  });

  test('a rerun on the same trials keeps the committed answers, even with an empty cache', async () => {
    const dir = fixtureRun();
    write(dir, await runAudit({ repoRoot: tmp, runDir: dir, transport: fake((p) => record(p)), cacheDir: join(dir, 'c1') }));
    const other = fake((p) => record(p, 'grader_mistake'));
    const r = await runAudit({ repoRoot: tmp, runDir: dir, transport: other, cacheDir: join(dir, 'c2') });
    expect(other.seen).toHaveLength(0);
    expect(r.audit.trials.every((t) => t.answer?.verdict === 'real_failure')).toBe(true);
  });

  test('a cache miss with no lease and no transport asks for a lease', async () => {
    const dir = fixtureRun();
    await expect(runAudit({ repoRoot: tmp, runDir: dir, cacheDir: join(dir, 'empty') })).rejects.toThrow(/Pass --lease-usd/);
  });

  test('a spent lease and a provider that keeps failing stop the audit with their own errors', async () => {
    const dir = fixtureRun();
    const spent: Transport = async () => ({ status: 402, json: {} });
    await expect(runAudit({ repoRoot: tmp, runDir: dir, transport: spent, cacheDir: join(dir, 'c1') })).rejects.toBeInstanceOf(LeaseSpent);
    let calls = 0;
    const down: Transport = async () => { calls++; return { status: 529, json: {} }; };
    await expect(runAudit({ repoRoot: tmp, runDir: dir, transport: down, cacheDir: join(dir, 'c2'), sleep: noWait })).rejects.toBeInstanceOf(ReaderFailed);
    expect(calls).toBeGreaterThan(1);
  });

  test('looser settings are refused', async () => {
    const dir = fixtureRun();
    await expect(runAudit({ repoRoot: tmp, runDir: dir, perArm: 5, transport: fake((p) => record(p)) })).rejects.toThrow(/at least 10/);
    await expect(runAudit({ repoRoot: tmp, runDir: dir, maxShare: 0.3, transport: fake((p) => record(p)) })).rejects.toThrow(/between 0 and 0.2/);
  });

  test('held-out cells are refused before any call', async () => {
    const tr = fake((p) => record(p));
    await expect(runAudit({ repoRoot: tmp, runDir: fixtureRun([], 'heldout'), transport: tr })).rejects.toThrow(/held-out/);
    expect(tr.seen).toHaveLength(0);
  });

  test('with no export manifest, as in the public copy, everything present counts as public', () => {
    const repo = join(tmp, 'public-copy');
    mkdirSync(repo, { recursive: true });
    expect(() => assertPublic([join(repo, 'secret/task.toml')], repo)).not.toThrow();
  });

  test.skipIf(!existsSync(join(ROOT, 'publication/manifest.json')))('paths the public export leaves out are refused', () => {
    const repo = join(tmp, 'repo');
    mkdirSync(join(repo, 'publication'), { recursive: true });
    const manifest = JSON.parse(readFileSync(join(ROOT, 'publication/manifest.json'), 'utf8'));
    writeFileSync(join(repo, 'publication/manifest.json'), JSON.stringify({ ...manifest, classes: [{ ...manifest.classes[0], globs: ['public/**'] }] }));
    expect(() => assertPublic([join(repo, 'public/a.md')], repo)).not.toThrow();
    expect(() => assertPublic([join(repo, 'secret/task.toml')], repo)).toThrow(/does not publish secret\/task.toml/);
    expect(() => assertPublic([join(repo, 'public/a.md'), join(tmp, 'elsewhere/heldout/task.toml')], repo)).toThrow(/outside this repository/);
  });

  test('a person\'s reread overrides the reader and is shown beside it', async () => {
    const dir = fixtureRun();
    const id = 'matrix-mu-2026-11/claude-code-opus-none-mu-v03-dev/sc-02-north-team-two-asks/r2';
    writeFileSync(join(dir, 'grader-audit-overrides.jsonl'), JSON.stringify({ trial_id: id, verdict: 'real_failure', reason: 'It answered only one of the two asks.', by: 'a maintainer' }) + '\n');
    const r = await runAudit({ repoRoot: tmp, runDir: dir, transport: fake((p) => record(p, p.trial_id === id ? 'grader_mistake' : 'real_failure')), cacheDir: join(dir, 'cache') });
    expect(r.markdown).toContain('1 sampled trial was reread by a maintainer, whose verdict counts.');
    expect(r.markdown).toContain('**Reread by a maintainer: real failure.** It answered only one of the two asks. (The reader said grader mistake.)');
    writeFileSync(join(dir, 'grader-audit-overrides.jsonl'), JSON.stringify({ trial_id: 'not/in/the/sample', verdict: 'real_failure', reason: 'x', by: 'y' }) + '\n');
    await expect(runAudit({ repoRoot: tmp, runDir: dir, transport: fake((p) => record(p)), cacheDir: join(dir, 'cache') })).rejects.toThrow(/not in the sample/);
  });

  test('bad or duplicate override lines are refused', async () => {
    const dir = fixtureRun();
    const id = 'matrix-mu-2026-11/claude-code-opus-none-mu-v03-dev/sc-02-north-team-two-asks/r2';
    const line = JSON.stringify({ trial_id: id, verdict: 'real_failure', reason: 'r', by: 'b' });
    writeFileSync(join(dir, 'grader-audit-overrides.jsonl'), line + '\n' + line + '\n');
    await expect(runAudit({ repoRoot: tmp, runDir: dir, transport: fake((p) => record(p)), cacheDir: join(dir, 'cache') })).rejects.toThrow(/more than once/);
    writeFileSync(join(dir, 'grader-audit-overrides.jsonl'), JSON.stringify({ trial_id: id, verdict: 'maybe', reason: 'r', by: 'b' }) + '\n');
    await expect(runAudit({ repoRoot: tmp, runDir: dir, transport: fake((p) => record(p)), cacheDir: join(dir, 'cache') })).rejects.toThrow(/every line needs/);
    writeFileSync(join(dir, 'grader-audit-overrides.jsonl'), JSON.stringify({ trial_id: id, verdict: 'real_failure', reason: ' ', by: 'b' }) + '\n');
    await expect(runAudit({ repoRoot: tmp, runDir: dir, transport: fake((p) => record(p)), cacheDir: join(dir, 'cache') })).rejects.toThrow(/every line needs/);
  });

  test('a run whose task set cannot be told from prereg.json asks for --tasks before any call', async () => {
    const dir = fixtureRun();
    writeFileSync(join(dir, 'prereg.json'), JSON.stringify({ run_id: 'fixture', cells: [] }));
    const tr = fake((p) => record(p));
    await expect(runAudit({ repoRoot: tmp, runDir: dir, transport: tr, cacheDir: join(dir, 'cache') })).rejects.toThrow(/no prereg.json cell matches its trials\)\. Pass --tasks/);
    expect(tr.seen).toHaveLength(0);
  });

  test('reader text is cleaned for markdown, and no dollar figure, timestamp or em dash reaches the files', async () => {
    const dir = fixtureRun();
    const r = await runAudit({ repoRoot: tmp, runDir: dir, transport: fake((p) => ({ ...record(p), reason: 'See <script>x</script> and `code`.' })), cacheDir: join(dir, 'cache') });
    expect(r.markdown).toContain("See 'script'x'/script' and 'code'.");
    const text = r.markdown + JSON.stringify(r.audit);
    expect(text).not.toMatch(/\$\d|20\d\d-\d\d-\d\dT/);
    expect(r.markdown).not.toContain('\u2014');
  });
});

describe('--check', () => {
  async function audited(verdict = 'real_failure'): Promise<string> {
    const dir = fixtureRun();
    write(dir, await runAudit({ repoRoot: tmp, runDir: dir, transport: fake((p) => record(p, verdict)), cacheDir: join(dir, 'cache') }));
    return dir;
  }
  test('a fresh passing audit checks clean', async () => {
    expect(checkAudit(await audited())).toEqual([]);
  });
  test('a failing audit does not', async () => {
    const dir = fixtureRun();
    write(dir, await runAudit({ repoRoot: tmp, runDir: dir, transport: fake(() => null), cacheDir: join(dir, 'cache') }));
    expect(checkAudit(dir).join('\n')).toMatch(/the audit failed in/);
  });
  test('edited markdown, changed trials and a new override are caught', async () => {
    const dir = await audited();
    const p = auditPaths(dir);
    writeFileSync(p.md, readFileSync(p.md, 'utf8').replace('real failure', 'grader mistake'));
    expect(checkAudit(dir).join('\n')).toMatch(/edited by hand/);
    writeFileSync(p.md, renderMarkdown(JSON.parse(readFileSync(p.json, 'utf8'))));
    writeFileSync(join(dir, 'results/trials.jsonl'), readFileSync(join(dir, 'results/trials.jsonl'), 'utf8') + JSON.stringify(row('claude-code-opus-none-mu-v03-dev', 7)) + '\n');
    expect(checkAudit(dir).join('\n')).toMatch(/trial records changed after the audit/);
    const dir2 = await audited();
    const id = (JSON.parse(readFileSync(auditPaths(dir2).json, 'utf8')) as Audit).trials[0]!.trial_id;
    writeFileSync(join(dir2, 'grader-audit-overrides.jsonl'), JSON.stringify({ trial_id: id, verdict: 'real_failure', reason: 'r', by: 'b' }) + '\n');
    expect(checkAudit(dir2).join('\n')).toMatch(/overrides.jsonl changed after the audit/);
  });
  test('a hand-edited count or a rerolled seed is caught', async () => {
    const dir = await audited();
    const p = auditPaths(dir);
    const a = JSON.parse(readFileSync(p.json, 'utf8')) as Audit;
    const edited = { ...a, arms: a.arms.map((x, i) => (i ? x : { ...x, real_failure: x.real_failure + 1 })) };
    writeFileSync(p.json, JSON.stringify(edited, null, 1) + '\n');
    writeFileSync(p.md, renderMarkdown(edited));
    expect(checkAudit(dir).join('\n')).toMatch(/counts in grader-audit.json do not follow/);
    const rerolled = { ...a, seed: 'another-seed' };
    writeFileSync(p.json, JSON.stringify(rerolled, null, 1) + '\n');
    writeFileSync(p.md, renderMarkdown(rerolled));
    expect(checkAudit(dir).join('\n')).toMatch(/non-standard settings/);
  });
  test('a hand-edited reader, arm or verdict check is caught', async () => {
    const dir = await audited();
    const p = auditPaths(dir);
    const a = JSON.parse(readFileSync(p.json, 'utf8')) as Audit;
    const edits: Audit[] = [
      { ...a, trials: a.trials.map((t) => ({ ...t, reader: t.reader === 'openai:gpt-6.3-astra' ? 'anthropic:claude-opus-5-5' as const : 'openai:gpt-6.3-astra' as const })) },
      { ...a, trials: a.trials.map((t) => ({ ...t, reader: t.reader === 'openai:gpt-6.3-astra' ? 'openai:gpt-6.2-astra' as const : t.reader })) },
      { ...a, trials: a.trials.map((t, i) => (i ? t : { ...t, arm: 'another-arm' })) },
      { ...a, trials: a.trials.map((t, i) => (i || !t.answer ? t : { ...t, answer: { ...t.answer, failed_check: 'a-check-that-passed' } })) },
    ];
    for (const e of edits) {
      writeFileSync(p.json, JSON.stringify(e, null, 1) + '\n');
      writeFileSync(p.md, renderMarkdown(e));
      expect(checkAudit(dir).join('\n')).toMatch(/trials.jsonl does not support/);
    }
  });
  test('a hand-edited answer with an unknown verdict, or an empty reason or quote, is caught', async () => {
    const dir = await audited();
    const p = auditPaths(dir);
    const a = JSON.parse(readFileSync(p.json, 'utf8')) as Audit;
    for (const change of [{ verdict: 'not_a_verdict' }, { reason: ' ' }, { quote: '' }]) {
      const e = { ...a, trials: a.trials.map((t, i) => (i || !t.answer ? t : { ...t, answer: { ...t.answer, ...change } as AuditTrial['answer'] })) };
      writeFileSync(p.json, JSON.stringify(e, null, 1) + '\n');
      writeFileSync(p.md, renderMarkdown(e));
      expect(checkAudit(dir).join('\n')).toMatch(/unknown verdict, or an empty or too long reason or quote/);
    }
  });
});

describe('required audits', () => {
  test('a new run with a report needs a passing audit or a reason; older runs and runs without a report do not', async () => {
    const bench = join(tmp, 'bench');
    const mk = (name: string, files: Record<string, string>) => { for (const [f, body] of Object.entries(files)) { mkdirSync(join(bench, name, f, '..'), { recursive: true }); writeFileSync(join(bench, name, f), body); } };
    mk('2026-11-01-old-run', { 'results/trials.jsonl': '', 'report.md': 'r' });
    mk('2026-11-11-before-gate', { 'results/trials.jsonl': '', 'report.md': 'r' });
    mk('2026-11-12-no-report-yet', { 'results/trials.jsonl': '' });
    mk('2026-11-12-harbor-run', { 'results/trials.jsonl': '', 'report.md': 'r', 'grader-audit.na.json': JSON.stringify({ reason: 'Harbor trials keep no event logs.' }) });
    mk('2026-11-12-blank-reason', { 'results/trials.jsonl': '', 'report.md': 'r', 'grader-audit.na.json': '{}' });
    mk('2026-11-12-missing', { 'results/trials.jsonl': '', 'report.md': 'r' });
    const ok = await (async () => { const dir = fixtureRun(); write(dir, await runAudit({ repoRoot: tmp, runDir: dir, transport: fake((p) => record(p)), cacheDir: join(dir, 'cache') })); return dir; })();
    cpSync(ok, join(bench, '2026-11-12-audited'), { recursive: true });
    expect(requiredAuditProblems(bench).map((x) => x.run)).toEqual(['2026-11-12-audited', '2026-11-12-blank-reason', '2026-11-12-missing']);
  });
  test('checkAudit on archived trials requires cached files_list or --allow-archived-events, and rejects unrelated file lists', async () => {
    const dir = fixtureRun();
    write(dir, await runAudit({ repoRoot: tmp, runDir: dir, transport: fake((p) => record(p)), cacheDir: join(dir, 'cache') }));
    expect(checkAudit(dir)).toEqual([]);
    const runName = '2026-11-12-archived-check';
    const runCopy = join(tmp, runName);
    cpSync(dir, runCopy, { recursive: true });
    const auditJson = JSON.parse(readFileSync(join(runCopy, 'grader-audit.json'), 'utf8')) as Audit;
    auditJson.run = runName;
    auditJson.seed = runName;
    writeFileSync(join(runCopy, 'grader-audit.json'), JSON.stringify(auditJson, null, 2) + '\n');
    writeFileSync(join(runCopy, 'grader-audit.md'), renderMarkdown(auditJson));

    const realPackDir = join(tmp, 'pack-real-audit');
    const realPacked = await packTrialsDir({ run: runName, target: 'results/trials', srcDir: join(runCopy, 'results/trials'), outDir: realPackDir, level: 3 });
    rmSync(join(runCopy, 'results', 'trials'), { recursive: true, force: true });
    cpSync(realPacked.manifestPath, join(runCopy, 'results/trials.manifest.json'));

    const emptyCache = join(tmp, 'empty-cache-strict');
    const uncachedProblems = checkAudit(runCopy, emptyCache);
    expect(uncachedProblems).toHaveLength(1);
    expect(uncachedProblems[0]).toMatch(/file list is not cached/);
    const metaOnly = checkAuditDetailed(runCopy, { archiveCacheDir: emptyCache, allowUncheckedArchive: true });
    expect(metaOnly.problems).toEqual([]);
    expect(metaOnly.eventsUnchecked).toBe(true);

    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmpdir() };
    const cliStrictFail = spawnSync('bun', ['scripts/grader-audit.ts', '--check', '--run', runCopy, '--archive-cache', emptyCache], { cwd: ROOT, encoding: 'utf8', env });
    expect(cliStrictFail.status).toBe(1);
    expect(cliStrictFail.stderr).toMatch(/file list is not cached/);

    const cliMetaOnly = spawnSync('bun', ['scripts/grader-audit.ts', '--check', '--run', runCopy, '--archive-cache', emptyCache, '--allow-archived-events'], { cwd: ROOT, encoding: 'utf8', env });
    expect(cliMetaOnly.status).toBe(0);
    expect(cliMetaOnly.stdout).toMatch(/archived and unchecked/);
    expect(cliMetaOnly.stdout).not.toMatch(/matches its trials/);

    const realCache = join(tmp, 'real-cache-audit');
    const realBucket = join(realCache, realPacked.manifest.tree_sha256);
    mkdirSync(realBucket, { recursive: true });
    cpSync(join(realPackDir, realPacked.manifest.files_list.name), join(realBucket, realPacked.manifest.files_list.name));
    const cliReal = spawnSync('bun', ['scripts/grader-audit.ts', '--check', '--run', runCopy, '--archive-cache', realCache], { cwd: ROOT, encoding: 'utf8', env });
    expect(cliReal.status).toBe(0);
    expect(cliReal.stdout).toMatch(/passed and matches its trials/);

    // Unrelated files archive with enough files but missing every sampled events.jsonl MUST fail
    const fakeSrc = join(tmp, 'unrelated-src');
    mkdirSync(fakeSrc, { recursive: true });
    for (let i = 0; i < 6; i++) writeFileSync(join(fakeSrc, `unrelated-${i}.txt`), `dummy-${i}\n`);
    const fakePackDir = join(tmp, 'pack-unrelated');
    const fakePacked = await packTrialsDir({ run: runName, target: 'results/trials', srcDir: fakeSrc, outDir: fakePackDir, level: 3 });
    cpSync(fakePacked.manifestPath, join(runCopy, 'results/trials.manifest.json'));
    const fakeCache = join(tmp, 'fake-cache-audit');
    const fakeBucket = join(fakeCache, fakePacked.manifest.tree_sha256);
    mkdirSync(fakeBucket, { recursive: true });
    cpSync(join(fakePackDir, fakePacked.manifest.files_list.name), join(fakeBucket, fakePacked.manifest.files_list.name));
    expect(checkAudit(runCopy, fakeCache).length).toBeGreaterThan(0);
    const cliFake = spawnSync('bun', ['scripts/grader-audit.ts', '--check', '--run', runCopy, '--archive-cache', fakeCache], { cwd: ROOT, encoding: 'utf8', env });
    expect(cliFake.status).toBe(1);

    cpSync(realPacked.manifestPath, join(runCopy, 'results/trials.manifest.json'));
    await expect(runAudit({ repoRoot: tmp, runDir: runCopy, transport: fake((p) => record(p)), cacheDir: join(runCopy, 'cache') })).rejects.toThrow(/is archived/);
    mkdirSync(join(runCopy, 'results', 'trials'), { recursive: true });
    await expect(runAudit({ repoRoot: tmp, runDir: runCopy, transport: fake((p) => record(p)), cacheDir: join(runCopy, 'cache') })).rejects.toThrow(/does not match/);
    const partialProblems = checkAudit(runCopy, realCache);
    expect(partialProblems).toHaveLength(1);
    expect(partialProblems[0]).toMatch(/does not match/);
    rmSync(join(runCopy, 'results', 'trials'), { recursive: true, force: true });
    const auditPath = join(runCopy, 'grader-audit.json');
    const origAudit = readFileSync(auditPath, 'utf8');
    const tampered = JSON.parse(origAudit) as { trials: Array<{ trial_id: string }>; unreadable: string[] };
    const dropped = tampered.trials.pop()!;
    tampered.unreadable = [dropped.trial_id];
    writeFileSync(auditPath, JSON.stringify(tampered, null, 2) + '\n');
    const unreadableProblems = checkAudit(runCopy, { archiveCacheDir: emptyCache, allowUncheckedArchive: true });
    expect(unreadableProblems).toHaveLength(1);
    expect(unreadableProblems[0]).toMatch(/excludes 1 unreadable/);
    writeFileSync(auditPath, origAudit);
    const tooFew = JSON.parse(readFileSync(join(runCopy, 'results', 'trials.manifest.json'), 'utf8'));
    tooFew.totals.files = 1;
    writeFileSync(join(runCopy, 'results', 'trials.manifest.json'), JSON.stringify(tooFew, null, 2) + '\n');
    const tooFewProblems = checkAudit(runCopy, emptyCache);
    expect(tooFewProblems).toHaveLength(1);
    expect(tooFewProblems[0]).toMatch(/fewer than/);
    writeFileSync(join(runCopy, 'results', 'trials.manifest.json'), JSON.stringify({ schema: 'bad' }) + '\n');
    const invalidProblems = checkAudit(runCopy, emptyCache);
    expect(invalidProblems).toHaveLength(1);
    expect(invalidProblems[0]).toMatch(/invalid trials manifest/);
  });
  test('checkAudit on archived trials with unreadable rows fails without cached files_list and passes with authenticated cache', async () => {
    const dir = fixtureRun();
    const firstRow = JSON.parse(readFileSync(join(dir, 'results/trials.jsonl'), 'utf8').split('\n')[0]!) as TrialRecord;
    const firstEvents = join(dir, 'results', 'trials', ...firstRow.trial_id.split('/').slice(1), 'events.jsonl');
    rmSync(firstEvents);
    write(dir, await runAudit({ repoRoot: tmp, runDir: dir, transport: fake((p) => record(p)), cacheDir: join(dir, 'cache') }));
    expect(checkAudit(dir)).toEqual([]);
    const runName = '2026-11-12-unreadable-arch';
    const packedDir = join(tmp, 'pack-unreadable');
    const runCopy = join(tmp, runName);
    cpSync(dir, runCopy, { recursive: true });
    const auditJson = JSON.parse(readFileSync(join(runCopy, 'grader-audit.json'), 'utf8')) as Audit;
    auditJson.run = runName;
    auditJson.seed = runName;
    writeFileSync(join(runCopy, 'grader-audit.json'), JSON.stringify(auditJson, null, 2) + '\n');
    writeFileSync(join(runCopy, 'grader-audit.md'), renderMarkdown(auditJson));
    const packed = await packTrialsDir({ run: runName, target: 'results/trials', srcDir: join(runCopy, 'results/trials'), outDir: packedDir, level: 3 });
    rmSync(join(runCopy, 'results/trials'), { recursive: true, force: true });
    cpSync(packed.manifestPath, join(runCopy, 'results/trials.manifest.json'));
    const emptyCache = join(tmp, 'empty-cache-unreadable');
    expect(checkAudit(runCopy, emptyCache).join('\n')).toMatch(/excludes 1 unreadable/);
    const archCache = join(tmp, 'arch-cache-unreadable');
    const bucket = join(archCache, packed.manifest.tree_sha256);
    mkdirSync(bucket, { recursive: true });
    cpSync(join(packedDir, packed.manifest.files_list.name), join(bucket, packed.manifest.files_list.name));
    expect(checkAudit(runCopy, archCache)).toEqual([]);
  });
  test('every committed grader audit in docs/benchmarks passes, and every new run with a report has one', () => {
    expect(requiredAuditProblems(join(ROOT, 'docs/benchmarks'), { allowUncheckedArchive: true })).toEqual([]);
  });
});
