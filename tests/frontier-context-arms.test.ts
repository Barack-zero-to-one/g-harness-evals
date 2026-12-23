// D1 context arms, keyless: context_arms.py's checks, limits and OpenClaw overlay, the settings it threads
// through (OpenClaw, Claude Code and Codex windows), plan.ts's context block, the task list, and both eval-only OpenClaw
// plugins driven through a stand-in of the plugin API: folding and unfold(id), the 85% cue, a model's context_compact
// applied through the budget check, and the fallback to OpenClaw's own compaction.
import { describe, expect, mock, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const HERE = join(ROOT, 'scripts/frontier-harbor');
const ARMS = join(HERE, 'context-arms');
const ENV = { PATH: process.env.PATH ?? '/usr/bin:/bin', PYTHONPATH: HERE, PYTHONDONTWRITEBYTECODE: '1' };
const py = (code: string): any => {
  const r = spawnSync('python3', ['-c', 'import json, context_arms as cx, frontier_settings as fs\n' + code], { env: ENV, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
};

describe('context_arms.py', () => {
  test('resolve checks the block and gives every arm the same window and output cap', () => {
    const got = py(`print(json.dumps([cx.resolve(h, {"arm": a, "budget": b}) for h, a, b in [("openclaw", "fold", 32000), ("codex", "plain", 64000)]]))`);
    expect(got).toEqual([{ arm: 'fold', budget: 32000, window: 48000, output_cap: 16000 }, { arm: 'plain', budget: 64000, window: 80000, output_cap: 16000 }]);
    const refused = py(`
out = []
for h, c in [("claude-code", {"arm": "fold", "budget": 32000}), ("openclaw", {"arm": "plain", "budget": 48000}), ("openclaw", {"arm": "api"}), ("hermes", {"arm": "plain", "budget": 32000})]:
    try:
        cx.resolve(h, c); out.append(None)
    except cx.ContextRefused as e:
        out.append(e.code)
print(json.dumps(out))`);
    expect(refused).toEqual(['HE-CONTEXT-001', 'HE-CONTEXT-001', 'HE-CONTEXT-001', 'HE-CONTEXT-001']);
  });

  test('OpenClaw: the model row gets the window and cap, fold and api select their plugin, plain selects none', () => {
    const got = py(`
out = {}
for a in ("plain", "fold", "api"):
    c = fs.openclaw_config("anthropic:claude-opus-5-5", "http://proxy/s/anthropic", cx.resolve("openclaw", {"arm": a, "budget": 32000}))
    m = c["models"]["providers"]["anthropic"]["models"][0]
    out[a] = {"window": m["contextWindow"], "cap": m["maxTokens"], "plugins": c.get("plugins")}
out["none"] = "plugins" in fs.openclaw_config("anthropic:claude-opus-5-5", "http://proxy/s/anthropic")
print(json.dumps(out))`);
    expect(got.plain).toEqual({ window: 48000, cap: 16000, plugins: null });
    expect(got.fold.plugins.slots.contextEngine).toBe('he-fold');
    expect(got.fold.plugins.load.paths).toEqual(['/opt/he-context/he-fold']);
    expect(got.fold.plugins.entries['he-fold'].config).toEqual({ log: '/logs/agent/he-context.jsonl', dir: '/tmp/he-fold', target: 0.5, keep: 2, unfoldCap: 12000 });
    expect(got.api.plugins.entries['he-ctxapi'].config).toEqual({ log: '/logs/agent/he-context.jsonl', budget: 32000, cueAt: 0.85 });
    expect(got.none).toBe(false);
  });

  test('Claude Code and Codex get the window, and a cell with no context block is unchanged', () => {
    const got = py(`
r = cx.resolve("claude-code", {"arm": "plain", "budget": 64000})
e = fs.container_env("claude-code", "anthropic:claude-opus-5-5", "http://p/s/anthropic", "tok", None, r)
e0 = fs.container_env("claude-code", "anthropic:claude-opus-5-5", "http://p/s/anthropic", "tok")
w = fs.codex_config("openai:gpt-6.2-sol", "http://p/s/openai", cx.resolve("codex", {"arm": "plain", "budget": 32000}))["model_context_window"]
print(json.dumps({"cc": [e["CLAUDE_CODE_AUTO_COMPACT_WINDOW"], e["CLAUDE_CODE_MAX_OUTPUT_TOKENS"]], "cc0": e0["CLAUDE_CODE_AUTO_COMPACT_WINDOW"], "codex": w,
  "spec0": fs.model_spec("anthropic:claude-opus-5-5")["context_window"]}))`);
    expect(got.cc).toEqual(['80000', '16000']);
    expect(Number(got.cc0)).toBe(got.spec0);
    expect(got.codex).toBe(48000);
  });

  test('the settings record names the arm, its plugin files by sha256 and the difference from the pin', () => {
    const got = py(`
s = fs.harness_settings("openclaw", "anthropic:claude-opus-5-5", None, "2026.11.12", cx.resolve("openclaw", {"arm": "fold", "budget": 32000}))
print(json.dumps({"context": s["context"], "diff": s["differences_from_pin"][-1]}))`);
    expect(got.context.plugin).toBe('he-fold');
    expect(got.context.files.map((f: any) => f.path)).toEqual(['/opt/he-context/he-fold/index.js', '/opt/he-context/he-fold/openclaw.plugin.json', '/opt/he-context/he-fold/package.json']);
    expect(got.diff).toContain('D1 context arm fold at budget 32000');
  });

  test('the file commands write the plugin bytes, and the launch check reads openclaw plugins inspect', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-files-'));
    const cmds = py(`print(json.dumps([f["command"].replace(cx.ROOT, "${dir}") for f in cx.files(cx.resolve("openclaw", {"arm": "api", "budget": 64000}))]))`);
    for (const c of cmds) expect(spawnSync('sh', ['-c', c], { env: ENV }).status).toBe(0);
    expect(readFileSync(join(dir, 'he-ctxapi/index.js'))).toEqual(readFileSync(join(ARMS, 'he-ctxapi/index.js')));
    const check = py(`print(json.dumps(cx.launch_check(cx.resolve("openclaw", {"arm": "api", "budget": 64000}), 24)))`);
    const js = check.command.split('| node -e ')[1];
    const run = (plugin: object) => spawnSync('sh', ['-c', 'node -e ' + js], { input: JSON.stringify({ plugin }), encoding: 'utf8', env: ENV }).stdout.trim();
    expect(run({ status: 'loaded', contextEngineIds: ['he-ctxapi'], toolNames: ['context_compact'] })).toBe('ok');
    expect(run({ status: 'error', contextEngineIds: [], toolNames: [] })).toBe('status=error,no engine,no tool');
    expect(py('print(json.dumps(cx.launch_check(cx.resolve("openclaw", {"arm": "plain", "budget": 64000}), 24)))')).toBeNull();
  });
});

describe('plan.ts context block', () => {
  const prereg = (cells: object[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'ctx-plan-'));
    const file = join(dir, 'prereg.json');
    writeFileSync(file, JSON.stringify({ schema: 'frontier-harbor/1', run_id: 'ctx-test', task_list: { file: 'scripts/frontier-harbor/pin-swe-rebench-07-2026.json' },
      shared_order_seed: 'ctx-test', cap_usd: 400, reserve_usd: 20, concurrency: 4, harness_versions: { openclaw: '2026.11.12' },
      cells: cells.map((c, i) => ({ id: 'c' + i, model: 'anthropic:claude-opus-5-5', harness: 'openclaw', attempts: 1, tasks: { from: 0, to: 2 }, stage: 'core', priority: 1,
        task_list: { file: 'docs/benchmarks/2026-11-30-context-folding/tasks.json' }, ...c })),
      shards: [{ name: 's1', cells: cells.map((_, i) => 'c' + i), lease_usd: 300 }] }));
    return file;
  };
  test('a context cell passes its block to the Harbor job, and bad blocks are refused', async () => {
    const { loadPlan, shardJobs } = await import('../scripts/frontier-harbor/plan.ts');
    const plan = loadPlan(prereg([{ context: { arm: 'fold', budget: 32000 } }, {}]));
    const jobs = shardJobs(plan, 's1', '/tmp/run', 'http://127.0.0.1:8791');
    const kw = (cell: string) => (jobs.find((j) => j.cell === cell)!.config as any).agents[0].kwargs;
    expect(kw('c0').context).toEqual({ arm: 'fold', budget: 32000 });
    expect(kw('c0').version).toBe('2026.11.12');
    expect('context' in kw('c1')).toBe(false);
    for (const bad of [{ arm: 'fold', budget: 48000 }, { arm: 'fold' }, { arm: 'summ', budget: 32000 }]) expect(() => loadPlan(prereg([{ context: bad }]))).toThrow();
    expect(() => loadPlan(prereg([{ harness: 'pi', context: { arm: 'plain', budget: 32000 } }]))).toThrow(/runs on openclaw, claude-code, codex/);
  });
});

describe('task list', () => {
  test('tasks.json is what d1-tasks.ts builds', () => {
    const r = spawnSync('bun', [join(HERE, 'd1-tasks.ts'), '--check'], { cwd: ROOT, encoding: 'utf8', env: ENV });
    expect(r.stdout.trim()).toBe('d1 tasks: ok');
    expect(Object.keys(JSON.parse(readFileSync(join(ROOT, 'docs/benchmarks/2026-11-30-context-folding/tasks.json'), 'utf8')).task_selection.tasks)).toHaveLength(80);
  });
});

type Engine = { info: any; assemble: (p: any) => Promise<any>; compact: (p: any) => Promise<any> };
function standIn() {
  const got: { engine?: () => Engine; tools: any[]; middleware?: (e: any) => Promise<any> } = { tools: [] };
  return {
    got,
    api: (config: object) => ({
      pluginConfig: config,
      registerContextEngine: (_id: string, f: () => Engine) => { got.engine = f; },
      registerTool: (t: any) => got.tools.push(t),
      registerAgentToolResultMiddleware: (m: any) => { got.middleware = m; },
    }),
  };
}
const turn = (n: number, bytes = 4000): any[] => [
  { role: 'user', content: 'fix the bug' },
  ...Array.from({ length: n }, (_, i) => [
    { role: 'assistant', content: [{ type: 'toolCall', id: 't' + i, name: 'exec', arguments: { command: 'cat f' + i } }] },
    { role: 'toolResult', toolCallId: 't' + i, toolName: 'exec', content: [{ type: 'text', text: 'line-' + i + '\n' + 'x'.repeat(bytes) }] },
  ]).flat(),
];
const logLines = (f: string) => readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

describe('he-fold plugin', () => {
  test('a compact() makes the next whole-turn assemble() fold the oldest results, and unfold returns one', async () => {
    mock.module('openclaw/plugin-sdk/core', () => ({ delegateCompactionToRuntime: async () => ({ ok: true, compacted: true, delegated: true }) }));
    delete (globalThis as any).__heFold;
    const dir = mkdtempSync(join(tmpdir(), 'he-fold-'));
    const s = standIn();
    const mod = await import(join(ARMS, 'he-fold/index.js') + '?fold');
    mod.default.register(s.api({ log: join(dir, 'log.jsonl'), dir: join(dir, 'folds') }));
    const engine = s.got.engine!();
    expect(engine.info.ownsCompaction).toBe(true);
    const msgs = turn(8);
    expect((await engine.assemble({ messages: msgs, tokenBudget: 12000 })).messages).toEqual(msgs);
    expect(await engine.compact({ currentTokenCount: 30000, tokenBudget: 24000, force: true })).toMatchObject({ ok: true, compacted: true });
    const out = (await engine.assemble({ messages: msgs, tokenBudget: 12000 })).messages;
    const folded = out.filter((m: any) => m.role === 'toolResult' && m.content[0].text.startsWith('[folded '));
    expect(folded.length).toBeGreaterThan(0);
    expect(out.slice(-4).every((m: any) => m.role !== 'toolResult' || !m.content[0].text.startsWith('[folded '))).toBe(true);
    expect(folded[0].content[0].text).toContain('Call unfold with id "f1"');
    expect((await engine.assemble({ messages: msgs, tokenBudget: 12000 })).messages).toEqual(out);
    const unfold = s.got.tools.find((t) => t.name === 'unfold');
    expect(unfold.catalogMode).toBe('direct-only');
    expect((await unfold.execute('c', { id: 'f1' })).content[0].text).toBe(msgs[2].content[0].text);
    expect((await unfold.execute('c', { id: '../etc' })).content[0].text).toContain('No folded output');
    const evs = logLines(join(dir, 'log.jsonl')).map((l) => l.ev);
    expect(evs).toEqual(['compact', 'fold', 'unfold', 'unfold']);
  });

  const fresh = async (tag: string) => {
    mock.module('openclaw/plugin-sdk/core', () => ({ delegateCompactionToRuntime: async () => ({ ok: true, compacted: true, delegated: true }) }));
    delete (globalThis as any).__heFold;
    const dir = mkdtempSync(join(tmpdir(), 'he-fold-'));
    const s = standIn();
    const mod = await import(join(ARMS, 'he-fold/index.js') + '?' + tag);
    mod.default.register(s.api({ log: join(dir, 'log.jsonl'), dir: join(dir, 'folds') }));
    return { engine: s.got.engine!(), log: join(dir, 'log.jsonl') };
  };

  test('a second compact() before a new step, or one with no budget, hands over to OpenClaw compaction', async () => {
    const { engine, log } = await fresh('fallback');
    const small = turn(8, 100);
    expect(await engine.compact({ currentTokenCount: 30000, tokenBudget: 24000, force: true })).toMatchObject({ compacted: true });
    expect((await engine.assemble({ messages: small, tokenBudget: 12000 })).messages).toEqual(small);
    expect(await engine.compact({ currentTokenCount: 30000, tokenBudget: 24000, force: true })).toEqual({ ok: true, compacted: true, delegated: true });
    await engine.assemble({ messages: [], tokenBudget: 12000 });
    expect(await engine.compact({ currentTokenCount: 30000, force: true })).toEqual({ ok: true, compacted: true, delegated: true });
    const lines = logLines(log);
    expect(lines.map((l) => l.ev + (l.path ? ':' + l.path : ''))).toEqual(['compact:fold', 'fold', 'compact:runtime_fallback', 'compact:runtime_fallback']);
    expect(lines[1]).toMatchObject({ folded_now: 0, short: true });
    expect(lines.slice(2).map((l) => l.reason)).toEqual(['fold fell short', 'no budget']);
  });

  test('a fold that fits keeps folding after a pre-turn assemble; one that leaves the messages over the room hands over next', async () => {
    const { engine, log } = await fresh('room');
    const msgs = turn(8, 4000);
    await engine.compact({ currentTokenCount: 20000, tokenBudget: 24000, force: true });
    await engine.assemble({ messages: msgs, tokenBudget: 12000 });
    await engine.assemble({ messages: [], tokenBudget: 12000 });
    expect(await engine.compact({ currentTokenCount: 40000, tokenBudget: 24000, force: true })).toMatchObject({ compacted: true, result: { tokensBefore: 40000 } });
    await engine.assemble({ messages: msgs, tokenBudget: 12000 });
    await engine.assemble({ messages: [], tokenBudget: 12000 });
    expect(await engine.compact({ currentTokenCount: 40000, tokenBudget: 24000, force: true })).toEqual({ ok: true, compacted: true, delegated: true });
    const lines = logLines(log);
    expect(lines.map((l) => l.ev + (l.path ? ':' + l.path : ''))).toEqual(['compact:fold', 'fold', 'compact:fold', 'fold', 'compact:runtime_fallback']);
    expect([lines[1].over_room, lines[1].folded_now > 0, lines[3].over_room]).toEqual([false, true, true]);
  });

  test('results of the last two tool-calling steps stay whole, every call of a parallel step included', async () => {
    const { engine } = await fresh('keep');
    const step = (ids: string[]) => [
      { role: 'assistant', content: ids.map((id) => ({ type: 'toolCall', id, name: 'exec', arguments: { command: 'cat ' + id } })) },
      ...ids.map((id) => ({ role: 'toolResult', toolCallId: id, toolName: 'exec', content: [{ type: 'text', text: id + '\n' + 'x'.repeat(4000) }] })),
    ];
    const msgs = [{ role: 'user', content: 'go' }, ...step(['a']), ...step(['b']), ...step(['c1', 'c2', 'c3']), ...step(['d'])];
    await engine.compact({ currentTokenCount: 100000, tokenBudget: 24000, force: true });
    const out = (await engine.assemble({ messages: msgs, tokenBudget: 12000 })).messages;
    const isFolded = (id: string) => out.find((m: any) => m.toolCallId === id).content[0].text.startsWith('[folded ');
    expect(['a', 'b', 'c1', 'c2', 'c3', 'd'].map(isFolded)).toEqual([true, true, false, false, false, false]);
  });
});

describe('he-ctxapi plugin', () => {
  test('the cue at 85%, a model call applied through the budget check, and the runtime fallback', async () => {
    mock.module('openclaw/plugin-sdk/core', () => ({ delegateCompactionToRuntime: async () => ({ ok: true, compacted: true, delegated: true }) }));
    const dir = mkdtempSync(join(tmpdir(), 'he-ctxapi-'));
    delete (globalThis as any).__heCtxApi;
    const s = standIn();
    const mod = await import(join(ARMS, 'he-ctxapi/index.js') + '?api');
    mod.default.register(s.api({ log: join(dir, 'log.jsonl'), budget: 20000 }));
    const engine = s.got.engine!();
    const mw = s.got.middleware!;
    const tool = { toolName: 'exec', result: { content: [{ type: 'text', text: 'out' }] } };
    await engine.assemble({ messages: [], tokenBudget: 10000 });
    expect(await mw(tool)).toBeUndefined();
    await engine.assemble({ messages: [], tokenBudget: 2000 });
    const cued = await mw(tool);
    expect(cued.result.content[1].text).toContain('about 90% of 20000 tokens used');
    expect(await engine.compact({ currentTokenCount: 21000 })).toEqual({ ok: true, compacted: true, delegated: true });
    const cc = s.got.tools.find((t) => t.name === 'context_compact');
    await cc.execute('c', { summary: 'f0 to f5 hold nothing useful', keep_recent: 2 });
    const forced = await engine.assemble({ messages: [], tokenBudget: 1900 });
    expect(forced.estimatedTokens).toBeGreaterThan(20000);
    expect(await engine.compact({ currentTokenCount: 41000 })).toMatchObject({ ok: true, compacted: true });
    const msgs = turn(6);
    const out = (await engine.assemble({ messages: msgs, tokenBudget: 8000 })).messages;
    const results = out.filter((m: any) => m.role === 'toolResult').map((m: any) => m.content[0].text);
    expect(results[0]).toContain('f0 to f5 hold nothing useful');
    expect(results.slice(1, 4).every((t: string) => t === '[cleared by context_compact]')).toBe(true);
    expect(results.slice(4)).toEqual([msgs[10].content[0].text, msgs[12].content[0].text]);
    expect((await engine.assemble({ messages: [], tokenBudget: 15000 })).messages).toEqual([]);
    const evs = logLines(join(dir, 'log.jsonl')).filter((l) => l.ev !== 'cueing').map((l) => l.ev + (l.path ? ':' + l.path : ''));
    expect(evs).toEqual(['cue', 'compact:runtime_fallback', 'call', 'force', 'compact:model', 'applied']);
    expect(await engine.compact({ currentTokenCount: 26000 })).toEqual({ ok: true, compacted: true, delegated: true });
    await cc.execute('c', { summary: 'again' });
    expect((await engine.assemble({ messages: [], tokenBudget: 1000 })).estimatedTokens).toBeGreaterThan(20000);
    expect((await engine.assemble({ messages: [], tokenBudget: 1000 })).messages).toEqual([]);
    expect(logLines(join(dir, 'log.jsonl')).filter((l) => l.ev !== 'cueing').slice(6).map((l) => l.ev + (l.path ? ':' + l.path : ''))).toEqual(['compact:runtime_fallback', 'call', 'force']);
  });
});

describe('he-ctxapi plugin, current turn in assemble()', () => {
  test('the cue reads the messages assemble() is given, and a context_compact call applies in the turn with no forced check', async () => {
    mock.module('openclaw/plugin-sdk/core', () => ({ delegateCompactionToRuntime: async () => ({ ok: true, compacted: true, delegated: true }) }));
    const dir = mkdtempSync(join(tmpdir(), 'he-ctxapi-'));
    delete (globalThis as any).__heCtxApi;
    const s = standIn();
    const mod = await import(join(ARMS, 'he-ctxapi/index.js') + '?inturn');
    mod.default.register(s.api({ log: join(dir, 'log.jsonl'), budget: 20000 }));
    const engine = s.got.engine!();
    const mw = s.got.middleware!;
    const tool = { toolName: 'exec', result: { content: [{ type: 'text', text: 'out' }] } };
    const msgs = turn(6);
    await engine.assemble({ messages: msgs, tokenBudget: 14000 });
    expect(await mw(tool)).toBeUndefined();
    await engine.assemble({ messages: msgs, tokenBudget: 9000 });
    expect((await mw(tool)).result.content[1].text).toContain('of 20000 tokens used');
    const cc = s.got.tools.find((t) => t.name === 'context_compact');
    await cc.execute('cc1', { summary: 'old reads hold nothing useful', keep_recent: 2 });
    const withCall = [...msgs, { role: 'assistant', content: [{ type: 'toolCall', id: 'cc1', name: 'context_compact', arguments: {} }] },
      { role: 'toolResult', toolCallId: 'cc1', toolName: 'context_compact', content: [{ type: 'text', text: 'Compaction staged.' }] }];
    const out = await engine.assemble({ messages: withCall, tokenBudget: 9000 });
    expect(out.estimatedTokens).toBeLessThan(20000);
    expect(JSON.stringify(out.messages)).not.toContain('context_compact pending.');
    const results = out.messages.filter((m: any) => m.role === 'toolResult' && m.toolName === 'exec').map((m: any) => m.content[0].text);
    expect(results[0]).toContain('old reads hold nothing useful');
    expect(results.slice(1, 4).every((t: string) => t === '[cleared by context_compact]')).toBe(true);
    const lines = logLines(join(dir, 'log.jsonl'));
    expect(lines.map((l) => l.ev)).toEqual(['cueing', 'cue', 'call', 'applied']);
    expect([lines[0].on, lines[0].messages]).toEqual([true, 13]);
    expect(lines[3].via).toBe('in_turn');
  });
});

describe('he-ctxapi plugin, no token budget (OpenClaw Anthropic path)', () => {
  test('the cue switches on from estimated fullness, compact() re-learns the overhead, and a call applies at the next assemble()', async () => {
    mock.module('openclaw/plugin-sdk/core', () => ({ delegateCompactionToRuntime: async () => ({ ok: true, compacted: true, delegated: true }) }));
    const dir = mkdtempSync(join(tmpdir(), 'he-ctxapi-'));
    delete (globalThis as any).__heCtxApi;
    const s = standIn();
    const mod = await import(join(ARMS, 'he-ctxapi/index.js') + '?nobudget');
    mod.default.register(s.api({ log: join(dir, 'log.jsonl'), budget: 20000, cueAt: 0.85, overhead: 2000 }));
    const engine = s.got.engine!();
    const mw = s.got.middleware!;
    const tool = { toolName: 'exec', result: { content: [{ type: 'text', text: 'out' }] } };
    const toks = (ms: any[]) => Math.ceil(ms.reduce((n, m) => n + (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).length, 0) / 4);
    await engine.assemble({ messages: turn(3) });
    expect(await mw(tool)).toBeUndefined();
    const msgs = turn(16);
    await engine.assemble({ messages: msgs });
    const used = Math.round(1.2 * (toks(msgs) + 2000));
    expect(used).toBeGreaterThanOrEqual(17000);
    expect((await mw(tool)).result.content[1].text).toContain('about ' + Math.round((100 * used) / 20000) + '% of 20000 tokens used');
    expect(await engine.compact({ currentTokenCount: 30000 })).toEqual({ ok: true, compacted: true, delegated: true });
    const cc = s.got.tools.find((t) => t.name === 'context_compact');
    await cc.execute('cc1', { summary: 'old reads hold nothing useful', keep_recent: 2 });
    const out = await engine.assemble({ messages: msgs });
    const results = out.messages.filter((m: any) => m.role === 'toolResult').map((m: any) => m.content[0].text);
    expect(results[0]).toContain('old reads hold nothing useful');
    expect(results.slice(1, 14).every((t: string) => t === '[cleared by context_compact]')).toBe(true);
    expect(results.slice(14)).toEqual([msgs[30].content[0].text, msgs[32].content[0].text]);
    await engine.assemble({ messages: [] });
    await engine.assemble({ messages: turn(1, 100) });
    expect(await mw(tool)).toBeUndefined();
    const lines = logLines(join(dir, 'log.jsonl'));
    expect(lines.map((l) => l.ev)).toEqual(['cueing', 'cue', 'calibrate', 'compact', 'call', 'applied', 'cueing']);
    expect([lines[0].on, lines[0].source, lines[0].used, lines[0].room, lines[0].overhead]).toEqual([true, 'estimate', used, null, 2000]);
    expect([lines[2].messages_tokens, lines[2].overhead]).toEqual([toks(msgs), Math.round(30000 / 1.2 - toks(msgs))]);
    expect(lines[3].path).toBe('runtime_fallback');
    expect(lines[5].via).toBe('no_budget');
    expect([lines[6].on, lines[6].source, lines[6].overhead]).toEqual([false, 'estimate', Math.round(30000 / 1.2 - toks(msgs))]);
  });
});

describe('agents.py FrontierOpenClaw context path (Harbor stand-in, tests/fixtures/frontier-delivery/stub)', () => {
  test('a wrong OpenClaw version refuses, the plugin files are written, and the launch check runs once before the agent', () => {
    const py = [
      'import asyncio, json, sys, tempfile',
      'sys.path[:0] = ["tests/fixtures/frontier-delivery/stub", "scripts/frontier-harbor"]',
      'import agents, context_arms as cx',
      'class R:',
      '    def __init__(self, out=""): self.stdout, self.stderr, self.return_code = out, "", 0',
      'class Env:',
      '    def __init__(self, version, inspect): self.calls, self.version, self.inspect = [], version, inspect',
      '    async def exec(self, command, **kw):',
      '        self.calls.append(command)',
      '        if "openclaw --version" in command: return R("v24.11.0 OpenClaw " + self.version + " (d8f98b6)")',
      '        return R(self.inspect if "plugins inspect" in command else "")',
      'def agent():',
      '    a = agents.FrontierOpenClaw.__new__(agents.FrontierOpenClaw)',
      '    a._frontier_context, a._version, a._frontier_checks, a.logs_dir = cx.resolve("openclaw", {"arm": "fold", "budget": 32000}), "2026.11.12", {}, tempfile.mkdtemp()',
      '    a._write_settings, a._frontier_delivery, a._frontier_launched = (lambda: None), None, False',
      '    return a',
      'out = {}',
      'try:',
      '    asyncio.run(agent()._frontier_after_install(Env("2026.11.1", "ok")))',
      'except cx.ContextRefused as e:',
      '    out["old"] = str(e)',
      'for name, inspect in (("ok", "ok"), ("missing", "no engine stderr: boom")):',
      '    a, env = agent(), Env("2026.11.12", inspect)',
      '    asyncio.run(a._frontier_after_install(env))',
      '    try:',
      '        asyncio.run(a._exec(env, a.LAUNCH + " --message hi"))',
      '        asyncio.run(a._exec(env, a.LAUNCH + " --message again"))',
      '        out[name] = {"inspects": sum("plugins inspect" in c for c in env.calls), "launches": sum(a.LAUNCH in c for c in env.calls), "writes": sum(cx.ROOT in c for c in env.calls), "check": a._frontier_checks["context_launch_check"]}',
      '    except cx.ContextRefused as e:',
      '        out[name] = {"error": str(e), "launches": sum(a.LAUNCH in c and "plugins inspect" not in c for c in env.calls)}',
      'print(json.dumps(out))',
    ].join('\n');
    const r = spawnSync('python3', ['-c', py], { cwd: ROOT, encoding: 'utf8', env: ENV });
    expect(r.stderr).toBe('');
    const out = JSON.parse(r.stdout);
    expect(out.old).toStartWith('HE-CONTEXT-003 the job asks for openclaw 2026.11.12, but the task container runs OpenClaw 2026.11.1');
    expect(out.old).toContain('fix: set harness_versions.openclaw');
    expect(out.ok).toMatchObject({ inspects: 1, launches: 2, check: { ok: true, got: 'ok' } });
    expect(out.ok.writes).toBeGreaterThan(0);
    expect(out.missing.error).toStartWith('HE-CONTEXT-002');
    expect(out.missing.error).toContain('no engine stderr: boom');
    expect(out.missing.launches).toBe(0);
  });

  test('plan.ts and context_arms.py name the same hosts for each arm', async () => {
    const { CONTEXT_HOSTS } = await import('../scripts/frontier-harbor/plan.ts');
    const r = spawnSync('python3', ['-c', 'import json, sys; sys.path[:0] = ["scripts/frontier-harbor"]; import context_arms as cx; print(json.dumps({k: list(v) for k, v in cx.HOSTS.items()}))'], { cwd: ROOT, encoding: 'utf8', env: ENV });
    expect(JSON.parse(r.stdout)).toEqual(CONTEXT_HOSTS);
  });
});

describe('vendored nvm on a task source (agents.py _VendoredNvm)', () => {
  test("OpenClaw's, Codex's, Pi's and Gemini CLI's piped nvm installs become a copy of the vendored files, and nothing else changes", () => {
    const harbor = {
      openclaw: "set -o pipefail; retry_all=$(curl --help all 2>/dev/null | grep -q -- '--retry-all-errors' && echo '--retry-all-errors'); curl -fsSL --retry 5 --retry-delay 2 $retry_all https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.2/install.sh | bash",
      codex: "set -euo pipefail; if ldd --version 2>&1 | grep -qi musl || [ -f /etc/alpine-release ]; then  npm install -g @openai/codex@1;  else  curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.2/install.sh | bash &&  export NVM_DIR=\"$HOME/.nvm\" && npm -v; fi",
      pi: 'curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.2/install.sh | env -u NODE_VERSION bash && export NVM_DIR="$HOME/.nvm"',
      'gemini-cli': 'set -euo pipefail; curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.2/install.sh | env -u NODE_VERSION bash && export NVM_DIR="$HOME/.nvm"',
    };
    const py = [
      'import asyncio, json, sys',
      'sys.path[:0] = ["tests/fixtures/frontier-delivery/stub", "scripts/frontier-harbor"]',
      'import agents',
      'class R:',
      '    stdout, stderr, return_code = "", "", 0',
      'class Env:',
      '    def __init__(self): self.calls = []',
      '    async def exec(self, command, **kw):',
      '        self.calls.append(command)',
      '        return R()',
      'cmds = json.loads(sys.argv[1])',
      'out = {}',
      'for name, cls in (("openclaw", agents.FrontierOpenClaw), ("codex", agents.FrontierCodex), ("pi", agents.FrontierPi), ("gemini-cli", agents.FrontierGeminiCli)):',
      '    a = cls.__new__(cls)',
      '    a._frontier_nvm_staged, a._frontier_delivery, a._frontier_launched = True, None, False',
      '    env = Env()',
      '    asyncio.run(a._exec(env, cmds[name]))',
      '    a._frontier_nvm_staged = False',
      '    asyncio.run(a._exec(env, cmds[name]))',
      '    out[name] = env.calls',
      'print(json.dumps(out))',
    ].join('\n');
    const r = spawnSync('python3', ['-c', py, JSON.stringify(harbor)], { cwd: ROOT, encoding: 'utf8', env: ENV });
    expect(r.stderr).toBe('');
    const out = JSON.parse(r.stdout);
    for (const [name, cmd] of Object.entries(harbor)) {
      const [staged, plain] = out[name];
      expect(staged).not.toContain('raw.githubusercontent.com');
      expect(staged).toContain('cp /tmp/frontier-nvm/nvm.sh /tmp/frontier-nvm/nvm-exec "$HOME/.nvm/"');
      expect(plain).toBe(cmd);
    }
    expect(out.codex[0]).toContain('&&  export NVM_DIR');
  });
});
