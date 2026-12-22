// The D1 context audit, keyless: per-request input tokens from the proxy usage lines paired with the request capture
// (agent-loop only), budget breaches, OpenClaw, Claude Code and plugin counters, and the R111 pilot gate, on hand-written
// trial directories.
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { auditTrials, breachOf, captureSeqs, engineCounts, harnessCompaction, isSummaryRequest, loadSpec, pilotGates, requestSizes, stage0, type AuditRow, type D1Spec } from '../scripts/frontier-harbor/context-audit.ts';
import type { UsageLine } from '../scripts/frontier-harbor/to-trials.ts';

const ROOT = resolve(import.meta.dir, '..');
const tmp = mkdtempSync(join(tmpdir(), 'd1-audit-'));
const side = mkdtempSync(join(tmpdir(), 'd1-audit-side-'));
afterAll(() => { rmSync(tmp, { recursive: true, force: true }); rmSync(side, { recursive: true, force: true }); });
const MODEL = 'anthropic:claude-opus-5-5';
const ROUTE = '/v1/messages';
const SPEC: D1Spec = {
  run_id: 'd1-test', timeout_rule: 'verifier_decides', seed: 7, draws: 1000, models: [{ id: 'opus', label: 'Opus 5.5' }], order: ['t1/a1', 't2/a1'],
  cells: [
    { id: 'oc-opus-plain-32k', harness: 'openclaw', model: 'opus', arm: 'plain', budget: 32000 },
    { id: 'oc-opus-fold-32k', harness: 'openclaw', model: 'opus', arm: 'fold', budget: 32000 },
    { id: 'oc-opus-api-32k', harness: 'openclaw', model: 'opus', arm: 'api', budget: 32000 },
    { id: 'cc-opus-plain-32k', harness: 'claude-code', model: 'opus', arm: 'plain', budget: 32000, descriptive: true },
  ],
};

interface Req { tokens: number; tools?: string[]; system?: string; model?: string; text?: string }
const body = (r: Req) => ({ model: r.model ?? 'claude-opus-5-5', ...(r.system ? { system: r.system } : {}), messages: [{ role: 'user', content: r.text ?? 'go' }], ...(r.tools ? { tools: r.tools.map((name) => ({ name, input_schema: {} })) } : {}) });
const usageLines: UsageLine[] = [];
const records: unknown[] = [];
let clock = Date.parse('2026-12-01T00:00:00Z');

/** One trial: its record, its usage lines and, unless capture is false, its capture and agent files. */
function put(cell: string, task: string, reqs: Req[], o: { capture?: boolean; agent?: Record<string, string>; infra?: string; extraLines?: number } = {}) {
  const harbor = cell + '__' + task;
  const dir = join('trials', cell, task, 'a1');
  const hd = join(tmp, dir, 'harbor');
  mkdirSync(join(hd, 'agent'), { recursive: true });
  const cellSpec = SPEC.cells.find((c) => c.id === cell)!;
  writeFileSync(join(hd, 'agent', 'harness_settings.json'), JSON.stringify({ context: { arm: cellSpec.arm, budget: cellSpec.budget, window: cellSpec.budget + 16000, output_cap: 16000 } }));
  for (const [f, text] of Object.entries(o.agent ?? {})) writeFileSync(join(hd, 'agent', f), text);
  if (o.capture !== false) {
    mkdirSync(join(hd, 'proxy-capture'), { recursive: true });
    writeFileSync(join(hd, 'proxy-capture', 'proxy-requests.ndjson'), reqs.map((r, i) => JSON.stringify({ seq: i, prev: '', route: ROUTE, body: body(r) })).join('\n') + '\n');
  }
  for (const r of [...reqs, ...Array.from({ length: o.extraLines ?? 0 }, (): Req => ({ tokens: 1000 }))]) {
    clock += 1000;
    usageLines.push({ at: new Date(clock).toISOString(), key: harbor, provider: 'anthropic', route: ROUTE, model: r.model ?? 'claude-opus-5-5', outcome: 'forwarded', status: 200, actual_usd: 0.01, input_tokens: r.tokens, output_tokens: 100 });
  }
  records.push({ trial_id: 'd1-test/' + cell + '/' + task + '/a1', cell, task, harness: 'openclaw', model: MODEL, termination: o.infra ? 'infra_error' : 'completed', grade: 'pass', paths: { trial_dir: dir },
    frontier: { harbor_trial: harbor, harbor_job: cell + '__a1__main', attempt: 1, infra_class: o.infra ?? null } });
}

const loop = (tokens: number, extra: string[] = []): Req => ({ tokens, tools: ['bash', 'read', ...extra] });
const he = (...events: object[]) => events.map((e) => JSON.stringify(e)).join('\n') + '\n';
// plain t1: crossed 85% of 32000 and compacted (an OpenClaw log line and a summary request); the summary request is over
// the budget but is not agent-loop, so it is no breach.
put('oc-opus-plain-32k', 't1', [loop(18000), loop(26000), { tokens: 40000, system: 'You are a context summarization assistant.' }, loop(28500)],
  { agent: { 'openclaw.txt': 'start\n[agent/embedded] auto-compaction succeeded for anthropic/claude-opus-5-5; retrying prompt\n{"meta":{"agentMeta":{"compactionCount":1}}}\n' } });
// plain t2: no capture, so every line on the cell model counts; one is over the budget; a housekeeping model's big line does not count.
put('oc-opus-plain-32k', 't2', [loop(20000), loop(33000), { tokens: 50000, model: 'claude-haiku-5-5' }], { capture: false });
const withText = (r: Req, text: string): Req => ({ ...r, text });
put('oc-opus-fold-32k', 't1', [loop(18000, ['unfold']), loop(27500, ['unfold']), withText(loop(16000, ['unfold']), '[folded f1: output of bash, 900 chars, 20 lines.]')], {
  agent: { 'he-context.jsonl': he({ engine: 'he-fold', ev: 'compact', path: 'fold' }, { engine: 'he-fold', ev: 'fold', folded_now: 3, folded_total: 3, tokens_before: 27000, tokens_after: 15000, budget: 32000 },
    { engine: 'he-fold', ev: 'unfold', id: 'f1', found: true, chars: 900 }, { engine: 'he-fold', ev: 'unfold', id: 'f9', found: false, chars: 0 }) },
});
// fold t2: the usage log holds one more line than the capture, so the pairing does not hold.
put('oc-opus-fold-32k', 't2', [loop(18000, ['unfold']), loop(21000, ['unfold'])], { extraLines: 1 });
put('oc-opus-api-32k', 't1', [loop(18000, ['context_compact']), loop(28000, ['context_compact']), withText(loop(12000, ['context_compact']), '[context budget: about 87% of 32000 tokens used.]')], {
  agent: { 'he-context.jsonl': he({ engine: 'he-ctxapi', ev: 'cue', pct: 87, tool: 'bash' }, { engine: 'he-ctxapi', ev: 'cue', pct: 88, tool: 'read' }, { engine: 'he-ctxapi', ev: 'call', n: 1, keep: 3 },
    { engine: 'he-ctxapi', ev: 'compact', path: 'model' }, { engine: 'he-ctxapi', ev: 'applied', cleared_now: 4 }, { engine: 'he-ctxapi', ev: 'compact', path: 'runtime_fallback' }) },
});
// plain t3: the log lines OpenClaw writes on budget pressure at a 32K window (stderr, teed into agent/openclaw.txt by Harbor).
const pressure = (n: number) => [
  '2026-12-01T00:00:0' + n + 'Z [agent/embedded] context pressure=maintenance route=compact_only estimatedPromptTokens=' + (26000 + n) + ' promptBudgetBeforeReserve=24000 reserveTokens=8000',
  '2026-12-01T00:00:0' + n + 'Z [agent/embedded] compaction trigger=budget provider=anthropic model=claude-opus-5-5 compactionAttempts=' + n,
  '2026-12-01T00:00:0' + n + 'Z [agent/embedded] auto-compaction succeeded for anthropic/claude-opus-5-5; retrying prompt'].join('\n');
put('oc-opus-plain-32k', 't3', [loop(18000), loop(24500), loop(23000)], { agent: { 'openclaw.txt': ['{"ok":true,"status":"ok"', pressure(1), pressure(2), pressure(3), '}'].join('\n') + '\n' } });
// api t2: OpenClaw sent the plugin's padding message to the provider.
put('oc-opus-api-32k', 't2', [loop(18000, ['context_compact']), { tokens: 30000, tools: ['bash', 'context_compact'], text: 'context_compact pending. context_compact pending. ' }]);
put('cc-opus-plain-32k', 't1', [loop(20000)], { agent: { 'claude-code.txt': JSON.stringify({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 25000 } }) + '\n' } });
writeFileSync(join(tmp, 'trials.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
writeFileSync(join(tmp, 'proxy-usage.ndjson'), usageLines.map((l) => JSON.stringify(l)).join('\n') + '\n');
writeFileSync(join(tmp, 'spec.json'), JSON.stringify(SPEC));

const rows = auditTrials(tmp, SPEC);
const row = (cell: string, task: string) => rows.find((r) => r.cell === cell && r.task === task)!;

describe('request sizes', () => {
  test('agent-loop requests only, paired with the capture', () => {
    const r = row('oc-opus-plain-32k', 't1');
    expect(r.pairing).toBe('paired');
    expect([r.agent_loop_requests, r.other_requests, r.max_input_tokens, r.over_budget, r.budget_breach, r.crossed_85]).toEqual([3, 1, 28500, 0, false, true]);
  });
  test('no capture: the cell model lines count, a housekeeping model does not, and a line over the budget leaves the breach unknown', () => {
    const r = row('oc-opus-plain-32k', 't2');
    expect([r.pairing, r.agent_loop_requests, r.other_requests, r.unpaired_requests, r.max_input_tokens, r.over_budget, r.unpaired_over_budget, r.budget_breach, r.tools, r.max_non_loop_input_tokens]).toEqual(['no_capture', 2, 1, 3, 33000, 0, 1, 'unknown', null, 50000]);
  });
  test('a paired agent-loop request over the budget is a breach; a paired summary request over it is not', () => {
    const r = row('oc-opus-api-32k', 't2');
    expect([r.pairing, r.over_budget, r.budget_breach]).toEqual(['paired', 0, false]);
    const p = row('oc-opus-plain-32k', 't1');
    expect([p.budget_breach, p.max_non_loop_input_tokens]).toEqual([false, 40000]);
    const lines = [18000, 33000].map((t, i) => ({ at: '2026-12-01T00:00:0' + i + 'Z', key: 'k', provider: 'anthropic', route: ROUTE, model: 'claude-opus-5-5', outcome: 'forwarded', status: 200, input_tokens: t }) as UsageLine);
    expect(breachOf(requestSizes(lines, { requests: [{ route: ROUTE, body: body(loop(1)), bytes: 1 }, { route: ROUTE, body: body(loop(1)), bytes: 1 }], truncated: false }, MODEL), 32000)).toEqual({ over: 1, unpairedOver: 0, missing: 0, breach: true });
  });
  test('a usage log that disagrees with the capture is read unpaired; the tool list still comes from the capture', () => {
    const r = row('oc-opus-fold-32k', 't2');
    expect([r.pairing, r.agent_loop_requests, r.unpaired_requests, r.budget_breach, r.tools]).toEqual(['unpaired', 3, 3, false, { requests: 2, unfold: 2, context_compact: 0 }]);
  });
  test('a capture cut at its cap pairs its first lines and the rest go by model', () => {
    const lines = [18000, 30000, 34000].map((t, i) => ({ at: '2026-12-01T00:00:0' + i + 'Z', key: 'k', provider: 'anthropic', route: ROUTE, model: 'claude-opus-5-5', outcome: 'forwarded', status: 200, input_tokens: t }) as UsageLine);
    const s = requestSizes(lines, { requests: [{ route: ROUTE, body: body(loop(1)), bytes: 1 }, { route: ROUTE, body: body({ tokens: 1, system: 'summarize' }), bytes: 1 }], truncated: true }, MODEL);
    expect([s.pairing, s.loop.map((l) => l.input_tokens), s.other.map((l) => l.input_tokens)]).toEqual(['paired_truncated', [18000, 34000], [30000]]);
    expect(breachOf(s, 32000)).toEqual({ over: 0, unpairedOver: 1, missing: 0, breach: 'unknown' });
  });
  test('usage lines carrying capture_seq join on it, so a summary that settled first is not read as an agent-loop request', () => {
    const at = (i: number) => '2026-12-01T00:00:0' + i + 'Z';
    const lines = [{ tokens: 40000, seq: 1 }, { tokens: 18000, seq: 0 }].map((x, i) => ({ at: at(i), key: 'k', provider: 'anthropic', route: ROUTE, model: 'claude-opus-5-5', outcome: 'forwarded', status: 200, input_tokens: x.tokens, capture_seq: x.seq }) as UsageLine);
    const cap = { requests: [{ route: ROUTE, body: body(loop(1)), bytes: 1 }, { route: ROUTE, body: body({ tokens: 1, system: 'Summarize the work so far' }), bytes: 1 }], truncated: false };
    const s = requestSizes(lines, cap, MODEL, [0, 1]);
    expect([s.pairing, s.loop.map((l) => l.input_tokens), s.summary.map((l) => l.input_tokens)]).toEqual(['paired', [18000], [40000]]);
    expect(breachOf(s, 32000).breach).toBe(false);
    expect(requestSizes(lines, cap, MODEL, null).pairing).toBe('unpaired');
    expect(requestSizes(lines, cap, MODEL, [0, 2]).pairing).toBe('unpaired');
    const f = join(side, 'seqs.ndjson');
    writeFileSync(f, [JSON.stringify({ seq: 0, body: {} }), JSON.stringify({ truncated: true }), JSON.stringify({ seq: 1, body: {} }), '{"seq": 2, "bo'].join('\n'));
    expect(captureSeqs(f)).toEqual([0, 1]);
    expect(captureSeqs(join(side, 'no-such.ndjson'))).toBeNull();
  });
  test('a failed line is an agent-loop request with no input tokens, so its breach status is unknown', () => {
    const s = requestSizes([{ at: 'a', key: 'k', provider: 'anthropic', route: ROUTE, model: 'claude-opus-5-5', outcome: 'failed' } as UsageLine], null, MODEL);
    expect([s.loop.length, s.loop[0]!.input_tokens]).toEqual([1, undefined]);
    expect(breachOf(s, 32000)).toEqual({ over: 0, unpairedOver: 0, missing: 1, breach: 'unknown' });
  });
  test('a captured agent-loop request with no usage line, or a trial that ran with no request on record, is unknown', () => {
    const line = { at: 'a', key: 'k', provider: 'anthropic', route: ROUTE, model: 'claude-opus-5-5', outcome: 'forwarded', status: 200, input_tokens: 9000 } as UsageLine;
    const cap = { requests: [{ route: ROUTE, body: body(loop(1)), bytes: 1 }, { route: ROUTE, body: body(loop(1)), bytes: 1 }], truncated: false };
    expect(breachOf(requestSizes([line], cap, MODEL), 32000, { capturedLoop: 2 }).breach).toBe('unknown');
    expect(breachOf(requestSizes([], null, MODEL), 32000).breach).toBe('unknown');
    expect(breachOf(requestSizes([], null, MODEL), 32000, { ranAgent: false }).breach).toBe(false);
  });
});

describe('part ran', () => {
  test('OpenClaw compaction from its log line, its --json compactionCount and the summary request', () => {
    const h = row('oc-opus-plain-32k', 't1').harness_compaction;
    expect([h.compactions, h.auto_compaction_lines, h.compaction_count_meta, h.summary_requests]).toEqual([1, 1, 1, 1]);
    expect([row('oc-opus-plain-32k', 't1').wire?.loop_after_summary, row('oc-opus-plain-32k', 't1').summary_max_input_tokens]).toEqual([1, 40000]);
    expect(row('oc-opus-plain-32k', 't2').harness_compaction.compactions).toBe(0);
    const real = row('oc-opus-plain-32k', 't3').harness_compaction;
    expect([real.compactions, real.auto_compaction_lines, real.summary_requests, real.compaction_failed_lines]).toEqual([3, 3, 0, 0]);
    expect(isSummaryRequest(body({ tokens: 1, system: 'Summarize the work so far' }))).toBe(true);
    expect(isSummaryRequest(body({ tokens: 1, system: 'Summarize', tools: ['bash'] }))).toBe(false);
    expect(isSummaryRequest({ instructions: 'You write a summary.', input: [] })).toBe(true);
  });
  test('fold counters and the unfold tool in every agent-loop request', () => {
    const r = row('oc-opus-fold-32k', 't1');
    expect(r.fold).toEqual({ compacts: 1, fold_compacts: 1, fallbacks: 0, fallbacks_after_full_fold: 0, folds: 1, fold_events: 1, folded_total: 3, unfold_found: 1, unfold_not_found: 1 });
    expect(r.tools).toEqual({ requests: 3, unfold: 3, context_compact: 0 });
    expect(r.wire).toEqual({ fold_digests: 1, cues: 0, loop_after_summary: null });
  });
  test('api counters', () => {
    const r = row('oc-opus-api-32k', 't1');
    expect(r.api).toEqual({ cues: 2, calls: 1, applied: 1, forces: 0, model_compacts: 1, runtime_fallback: 1, called: true });
    expect([r.tools, r.placeholder_requests, r.wire?.cues]).toEqual([{ requests: 3, unfold: 0, context_compact: 3 }, 0, 1]);
    expect(row('oc-opus-api-32k', 't2').placeholder_requests).toBe(1);
  });
  test('OpenClaw compaction counts only its own log: no links, no other files, no compactionCount outside agentMeta', () => {
    const d = join(side, 'oc-links');
    mkdirSync(join(d, 'agent', 'loop'), { recursive: true });
    const real = join(side, 'oc-links-target.txt');
    writeFileSync(real, '[agent/embedded] auto-compaction succeeded for x\n{"agentMeta":{"compactionCount":4}}\n');
    symlinkSync(real, join(d, 'agent', 'openclaw.txt'));
    symlinkSync(join(d, 'agent'), join(d, 'agent', 'loop', 'cycle'));
    symlinkSync(join(side, 'dangling'), join(d, 'agent', 'he-context.jsonl'));
    writeFileSync(join(d, 'agent', 'task-output.txt'), '[agent/embedded] auto-compaction succeeded for x\n');
    expect(harnessCompaction('openclaw', d, 0)).toMatchObject({ compactions: 0, auto_compaction_lines: 0, compaction_count_meta: 0 });
    expect(engineCounts('fold', d).fold!.compacts).toBe(0);
    expect(harnessCompaction('codex', d, 0).compactions).toBe(0);
    const e = join(side, 'oc-echo');
    mkdirSync(join(e, 'agent'), { recursive: true });
    writeFileSync(join(e, 'agent', 'openclaw.txt'), ['tool output: [agent/embedded] auto-compaction succeeded', '{"compactionCount": 7}', '2026-12-01T00:00:01Z [agent/embedded] auto-compaction failed: summary too large', '{"result":{"meta":{"agentMeta":{"model":"x","usage":{"cost":{"total":1}},"note":"a } in text","compactionCount":2}}}}'].join('\n'));
    expect(harnessCompaction('openclaw', e, 0)).toMatchObject({ compactions: 2, auto_compaction_lines: 0, compaction_count_meta: 2, compaction_failed_lines: 1 });
  });
  test('Claude Code compact_boundary, and Codex compacted records', () => {
    expect(row('cc-opus-plain-32k', 't1').harness_compaction.compactions).toBe(1);
    const d = join(tmp, 'codex-trial');
    mkdirSync(join(d, 'agent'), { recursive: true });
    writeFileSync(join(d, 'agent', 'codex.txt'), [JSON.stringify({ type: 'compacted' }), JSON.stringify({ type: 'event_msg', payload: { type: 'context_compacted' } }), JSON.stringify({ type: 'turn' })].join('\n'));
    expect(harnessCompaction('codex', d, 0).compactions).toBe(2);
    expect(harnessCompaction('pi', d, 0).compactions).toBe(null);
  });
});

describe('pilot check', () => {
  const gate = (rs: AuditRow[], cell: string) => pilotGates(rs, SPEC).find((g) => g.cell === cell)!;
  test('plain fails on unknown breach status over 10%, api on the placeholder; fold and the descriptive row pass', () => {
    const g = pilotGates(rows, SPEC);
    expect(g.map((x) => [x.cell, x.ok])).toEqual([['oc-opus-plain-32k', false], ['oc-opus-fold-32k', true], ['oc-opus-api-32k', false], ['cc-opus-plain-32k', true]]);
    expect(g[0]!.reasons).toEqual(['1 of 3 trials have an unknown breach status (over 10%): an unpaired request over the budget, a request with no token count, or a request with no usage line']);
    expect(g[0]!.counts).toMatchObject({ breaches: 0, breach_unknown: 1, hit_budget: 3, compacted: 2, carried_on: 2 });
    expect(g[2]!.reasons).toEqual(['1 trial(s) sent the api placeholder text "context_compact pending." to the provider']);
  });
  test('breaches over 10% fail fold and api cells too', () => {
    const rs = rows.map((r) => (r.cell === 'oc-opus-fold-32k' && r.task === 't1' ? { ...r, budget_breach: true as const } : r));
    expect(gate(rs, 'oc-opus-fold-32k').reasons).toEqual(['1 of 2 trials are budget breaches (over 10%)']);
  });
  test('a fold cell whose trials hit the budget and never folded fails, and so does a missing unfold tool', () => {
    const rs = rows.map((r) => (r.cell === 'oc-opus-fold-32k' && r.task === 't1' ? { ...r, fold: { ...r.fold!, folds: 0 }, tools: { ...r.tools!, unfold: 2 } } : r));
    expect(gate(rs, 'oc-opus-fold-32k').reasons).toEqual(['only 0 of the 1 trial(s) that hit the budget folded an output that reached the model', '1 trial(s) with an agent-loop request that does not list unfold']);
  });
  test('a fold that never reached the model, or more fallbacks than folds, fails the fold cell', () => {
    const hidden = rows.map((r) => (r.cell === 'oc-opus-fold-32k' && r.task === 't1' ? { ...r, wire: { ...r.wire!, fold_digests: 0 } } : r));
    expect(gate(hidden, 'oc-opus-fold-32k').reasons).toEqual(['only 0 of the 1 trial(s) that hit the budget folded an output that reached the model']);
    const fell = rows.map((r) => (r.cell === 'oc-opus-fold-32k' && r.task === 't1' ? { ...r, fold: { ...r.fold!, fallbacks: 2 } } : r));
    expect(gate(fell, 'oc-opus-fold-32k').reasons).toEqual(["OpenClaw's own compaction ran more often than folding (2 fallbacks, 1 folds asked for)"]);
  });
  test('a cue that never reached the model fails the api cell; a plain cell whose compactions did not carry on fails', () => {
    const hidden = rows.map((r) => (r.cell === 'oc-opus-api-32k' ? { ...r, wire: { ...r.wire!, cues: 0 } } : r));
    expect(gate(hidden, 'oc-opus-api-32k').reasons).toContain('only 0 of the 2 trial(s) that crossed 85% showed a cue that reached the model');
    const stuck = rows.map((r) => (r.cell === 'oc-opus-plain-32k' ? { ...r, wire: r.wire ? { ...r.wire, loop_after_summary: 0 } : null, termination: 'timeout' } : r));
    expect(gate(stuck, 'oc-opus-plain-32k').reasons).toContain('only 0 of the 2 trial(s) that compacted carried on afterwards (an agent-loop request after the summary request, or, with none captured, a completed run)');
  });
  test('an api cell with no cue fails; a cell with no trial over 85% was never tested', () => {
    expect(gate(rows.map((r) => (r.cell === 'oc-opus-api-32k' ? { ...r, api: { ...r.api!, cues: 0 } } : r)), 'oc-opus-api-32k').ok).toBe(false);
    expect(gate(rows.map((r) => ({ ...r, crossed_85: false })), 'oc-opus-api-32k').reasons).toContain('no trial crossed 85% of the budget, so the cue was never tested');
  });
  test('a task container not supplied or another arm\'s engine lines fail any cell', () => {
    const rs = rows.map((r) => (r.cell === 'cc-opus-plain-32k' ? { ...r, infra_class: 'setup_failed' } : r.cell === 'oc-opus-api-32k' ? { ...r, foreign_engine_lines: 2 } : r));
    expect(gate(rs, 'cc-opus-plain-32k').ok).toBe(false);
    expect(gate(rs, 'oc-opus-api-32k').reasons).toContain("2 trial(s) with another arm's engine lines");
  });
  test('the CLI writes the lines, prints counts only and exits 1 naming the failing cell', () => {
    const out = join(tmp, 'audit.jsonl');
    const r = spawnSync(process.execPath, [join(ROOT, 'scripts/frontier-harbor/context-audit.ts'), '--results', tmp, '--spec', join(tmp, 'spec.json'), '--out', out, '--pilot-check'],
      { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: tmp } });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('pilot-check: 2 cell(s) fail R111: oc-opus-plain-32k, oc-opus-api-32k');
    expect(r.stdout).not.toContain('summarization');
    expect(r.stdout).not.toContain('pending. context_compact');
    expect(loadSpec(join(tmp, 'spec.json')).cells.length).toBe(4);
  });
  test('a trial whose harness_settings.json context differs from its spec cell is refused, naming it', () => {
    const d = join(tmp, 'mislabel');
    const td = join(d, 'trials', 'oc-opus-fold-32k', 't1', 'a1', 'harbor', 'agent');
    mkdirSync(td, { recursive: true });
    writeFileSync(join(td, 'harness_settings.json'), JSON.stringify({ context: { arm: 'fold', budget: 64000 } }));
    writeFileSync(join(d, 'trials.jsonl'), JSON.stringify({ trial_id: 'd1-test/oc-opus-fold-32k/t1/a1', cell: 'oc-opus-fold-32k', task: 't1', model: MODEL, termination: 'completed', paths: { trial_dir: 'trials/oc-opus-fold-32k/t1/a1' }, frontier: { harbor_trial: 'x', attempt: 1 } }) + '\n');
    expect(() => auditTrials(d, SPEC)).toThrow('d1-test/oc-opus-fold-32k/t1/a1: harness_settings.json context is fold at 64000, but its spec cell oc-opus-fold-32k is fold at 32000');
    writeFileSync(join(td, 'harness_settings.json'), JSON.stringify({ effort: {} }));
    expect(() => auditTrials(d, SPEC)).toThrow('has no context block');
    const r = spawnSync(process.execPath, [join(ROOT, 'scripts/frontier-harbor/context-audit.ts'), '--results', d, '--spec', join(tmp, 'spec.json'), '--out', join(d, 'audit.jsonl')], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: tmp } });
    expect([r.status, r.stderr.includes('d1-test/oc-opus-fold-32k/t1/a1')]).toEqual([2, true]);
  });
  test('a trial with no harness_settings.json is refused unless its setup failed', () => {
    const d = join(tmp, 'nosettings');
    mkdirSync(join(d, 'trials', 'oc-opus-fold-32k', 't1', 'a1', 'harbor', 'agent'), { recursive: true });
    const rec = (infra: string | null) => JSON.stringify({ trial_id: 'd1-test/oc-opus-fold-32k/t1/a1', cell: 'oc-opus-fold-32k', task: 't1', model: MODEL, termination: infra ? 'infra_error' : 'completed', paths: { trial_dir: 'trials/oc-opus-fold-32k/t1/a1' }, frontier: { harbor_trial: 'x', attempt: 1, infra_class: infra } }) + '\n';
    writeFileSync(join(d, 'trials.jsonl'), rec(null));
    expect(() => auditTrials(d, SPEC)).toThrow('d1-test/oc-opus-fold-32k/t1/a1: no agent/harness_settings.json in its trial directory');
    writeFileSync(join(d, 'trials.jsonl'), rec('setup_failed'));
    expect(auditTrials(d, SPEC).length).toBe(1);
  });
  test('a 4xx loop line is no measured size: the proxy\'s zero for an unbilled rejection makes the status unknown; a 429 does not', () => {
    const at = (s: number) => new Date(Date.parse('2026-12-02T00:00:00Z') + s * 1000).toISOString();
    const line = (s: number, status: number, tokens: number): UsageLine => ({ at: at(s), key: 'k', provider: 'anthropic', route: ROUTE, model: 'claude-opus-5-5', outcome: 'forwarded', status, actual_usd: 0, input_tokens: tokens, output_tokens: 0 });
    expect(breachOf(requestSizes([line(1, 400, 0), line(2, 200, 20000)], null, MODEL), 32000).breach).toBe('unknown');
    expect(breachOf(requestSizes([line(1, 429, 0), line(2, 200, 20000)], null, MODEL), 32000).breach).toBe(false);
  });
  test('a spec cell with no arm or budget is refused', () => {
    writeFileSync(join(tmp, 'bad.json'), JSON.stringify({ ...SPEC, cells: [{ id: 'x', harness: 'openclaw', model: 'opus', arm: 'other', budget: 0 }] }));
    expect(() => loadSpec(join(tmp, 'bad.json'))).toThrow('arm other');
  });
});

describe('R139 Stage-0 lines', () => {
  const row = (arm: string, budget: number, model: string, o: { folds?: number; value?: 0 | 1 | null; called?: boolean; descriptive?: boolean } = {}) => ({
    arm, budget, model, descriptive: o.descriptive ?? false, infra_class: null, value: o.value === undefined ? 0 : o.value,
    fold: arm === 'fold' ? { folds: o.folds ?? 0 } : null, api: arm === 'api' ? { called: o.called ?? false } : null, wire: null,
  }) as unknown as AuditRow;
  test('fold activation per budget at 50% or more, plain pass rate below 75%, api call rate reported only', () => {
    const rows = [
      row('fold', 32000, 'a', { folds: 2 }), row('fold', 32000, 'b', { folds: 1 }), row('fold', 64000, 'a', { folds: 1 }), row('fold', 64000, 'b'), row('fold', 64000, 'a'),
      row('plain', 32000, 'a', { value: 1 }), row('plain', 32000, 'b', { value: 0 }), row('plain', 64000, 'a', { value: 1 }), row('plain', 64000, 'b', { value: 1 }), row('plain', 64000, 'b', { value: null }),
      row('api', 32000, 'a', { called: true }), row('api', 64000, 'a'), row('plain', 32000, 'a', { value: 1, descriptive: true }),
    ];
    const s = Object.fromEntries(stage0(rows).map((l) => [l.line, [l.ok, l.k, l.n]]));
    expect(s['fold folded at 32000']).toEqual([true, 2, 2]);
    expect(s['fold folded at 64000']).toEqual([false, 1, 3]);
    expect(s['plain pass rate at 32000']).toEqual([true, 1, 2]);
    expect(s['plain pass rate at 64000']).toEqual([false, 2, 2]);
    expect(s['api call rate, a (reported, not gated)']).toEqual([null, 1, 2]);
    expect(s['api call rate, b (reported, not gated)']).toEqual([null, 0, 0]);
  });
});
