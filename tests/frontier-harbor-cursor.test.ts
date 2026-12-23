// The frontier Harbor path's Cursor cell (FrontierCursor, clean-room), keyless: the rendered settings and commands, the
// HE-CURSOR-001 model refusal, the turn command against a stand-in CLI (exit code, key file removed, output redacted),
// the stream-json status, plan.ts routing (Cursor egress environment, a key file and no broker), both egress lists, the
// web-tools exemption, the trial records, the audits' Cursor readers, the tool hook, and agents.py's keyless stop at
// setup (against a stub of Harbor's classes). Every "key" here is a random placeholder.
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { cursorStreamMessages } from '../scripts/frontier-harbor/audit.ts';
import { loadPin } from '../scripts/frontier-harbor/materialize.ts';
import { loadPlan, shardJobs, shardRows } from '../scripts/frontier-harbor/plan.ts';
import { CURSOR_COST, cursorRecordOf, type HarborTrial } from '../scripts/frontier-harbor/to-trials.ts';
import { checkWebTools, reportLines } from '../scripts/frontier-harbor/web-tools-check.ts';
import { auditTrial } from '../scripts/cursor/web-tool-audit.ts';

const ROOT = resolve(import.meta.dir, '..');
const HERE = join(ROOT, 'scripts/frontier-harbor');
const MODEL = 'anthropic:claude-opus-5-6';
const PATH = process.env.PATH ?? '/usr/bin:/bin';
const ENV = { PATH, PYTHONDONTWRITEBYTECODE: '1' };
const tmp = mkdtempSync(join(tmpdir(), 'frontier-cursor-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const fresh = (name: string) => { const d = join(tmp, name + '-' + ++n); mkdirSync(d, { recursive: true }); return d; };
const pin = loadPin();
const cursorPin = JSON.parse(readFileSync(join(ROOT, 'harnesses/cursor/pin.json'), 'utf8'));
const py = (code: string, ...args: string[]) => spawnSync('python3', ['-c', code, ...args], { cwd: HERE, env: { ...ENV, PYTHONPATH: HERE }, encoding: 'utf8' });
const render = (model = MODEL) => spawnSync('python3', [join(HERE, 'frontier_settings.py'), 'cursor', model, 'http://unused', 'unused'], { env: ENV, encoding: 'utf8' });
const lines = (f: string) => readFileSync(f, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

describe('Cursor cell settings (frontier_settings.py)', () => {
  test('renders the pinned CLI, flags, config and hooks; no proxy endpoint, no slot, no container env', () => {
    const r = render();
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    const s = out.settings;
    expect(s.harness_version).toBe(cursorPin.version);
    expect(s.harness_version).toBe(pin.harnesses.cursor!.version);
    expect(s.harness_kind).toBe('clean-room');
    expect(s.endpoint.slot_models).toEqual([]);
    expect(s.endpoint.route).toStartWith("Cursor's servers, not the metering proxy");
    expect(s.cost.metered).toBe(false);
    expect(s.effort.requested).toBe('high');
    expect(s.cli.flags).toEqual(['-p', '--output-format', 'stream-json', '--force', '--trust', '--workspace', '<task working directory>', '--model', "'" + cursorPin.model_cursor.turn_model + "'", '--disable-auto-update']);
    expect(s.cli.flags).not.toContain('--approve-mcps');
    expect(out.env).toEqual({});
    expect(out.harbor_kwargs).toEqual({});
    expect(out.config).toEqual(JSON.parse(readFileSync(join(ROOT, 'harnesses/cursor/config/cli-config.json'), 'utf8')));
    expect(Object.keys(out.hooks.hooks).sort()).toEqual(['postToolUse', 'postToolUseFailure']);
    expect(out.commands.install).toContain(cursorPin.integrity.package_url);
    expect(out.commands.run).not.toContain('--api-key');
  });

  test('any model but Opus 5.6 is refused with HE-CURSOR-001', () => {
    for (const m of ['openai:gpt-6.1-sol', 'anthropic:claude-fable-5-1', 'particle:particle-1']) {
      const r = render(m);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('HE-CURSOR-001');
    }
  });

  test('the turn: key read from the file and deleted, the CLI\'s exit code kept, the value redacted from both logs', () => {
    const d = fresh('turn');
    const base = join(d, 'run'), logs = join(d, 'logs'), bin = join(d, 'agent');
    mkdirSync(base); mkdirSync(logs);
    const key = 'placeholder-' + randomBytes(12).toString('hex');
    writeFileSync(join(base, 'key'), key);
    writeFileSync(bin, '#!/bin/sh\necho "{\\"type\\":\\"system\\",\\"subtype\\":\\"init\\",\\"note\\":\\"$CURSOR_API_KEY\\"}"\necho "stderr $CURSOR_API_KEY" >&2\nexit 7\n');
    chmodSync(bin, 0o755);
    const cmd = py('import sys, frontier_settings as f; print(f.cursor_run_command(sys.argv[1], base=sys.argv[2], logs=sys.argv[3], binary=sys.argv[4]))', MODEL, base, logs, bin);
    expect(cmd.status).toBe(0);
    const r = spawnSync('bash', ['-c', cmd.stdout], { cwd: d, env: { PATH, HARBOR_INSTRUCTION: 'do the task' }, encoding: 'utf8' });
    expect(r.status).toBe(7);
    expect(existsSync(join(base, 'key'))).toBe(false);
    const stream = readFileSync(join(logs, 'cursor-stream.jsonl'), 'utf8'), stderr = readFileSync(join(logs, 'cursor-stderr.log'), 'utf8');
    expect(stream + stderr + r.stdout + r.stderr).not.toContain(key);
    expect(stream).toContain('[redacted:CURSOR_API_KEY]');
    expect(stderr).toContain('[redacted:CURSOR_API_KEY]');
  });

  test('the turn with an empty key file exits 2 with HE-CURSOR-002 and never starts the CLI', () => {
    const d = fresh('empty');
    const base = join(d, 'run'), logs = join(d, 'logs'), bin = join(d, 'agent');
    mkdirSync(base); mkdirSync(logs);
    writeFileSync(join(base, 'key'), '');
    writeFileSync(bin, '#!/bin/sh\ntouch "$0.ran"\n');
    chmodSync(bin, 0o755);
    const cmd = py('import sys, frontier_settings as f; print(f.cursor_run_command(sys.argv[1], base=sys.argv[2], logs=sys.argv[3], binary=sys.argv[4]))', MODEL, base, logs, bin);
    const r = spawnSync('bash', ['-c', cmd.stdout], { cwd: d, env: { PATH, HARBOR_INSTRUCTION: 'x' }, encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('HE-CURSOR-002');
    expect(existsSync(bin + '.ran')).toBe(false);
  });

  test('cursor_status reads the documented stream-json records', () => {
    const want = cursorPin.model_cursor.init_model_name;
    const stream = [
      { type: 'system', subtype: 'init', apiKeySource: 'env', cwd: '/app', session_id: 's1', model: want, permissionMode: 'default' },
      { type: 'tool_call', subtype: 'started', call_id: 'c1', tool_call: { readToolCall: { args: { path: 'a' } } } },
      { type: 'tool_call', subtype: 'started', call_id: 'c2', tool_call: { function: { name: 'grep', arguments: '{}' } } },
      { type: 'result', subtype: 'success', is_error: false, duration_ms: 9, session_id: 's1', request_id: 'r1' },
    ].map((e) => JSON.stringify(e)).join('\n') + '\nnot json\n';
    const r = py('import sys, json, frontier_settings as f; print(json.dumps(f.cursor_status(sys.argv[1], "", 0, sys.argv[2])))', stream, MODEL);
    expect(r.status).toBe(0);
    const s = JSON.parse(r.stdout);
    expect(s).toMatchObject({ init_model: want, model_ok: true, success: true, tool_calls_started: 2, tool_calls: { readToolCall: 1, 'function:grep': 1 }, unparsed_lines: 1, unreachable: false, usage: null, api_key_source: 'env' });
    const other = py('import sys, json, frontier_settings as f; print(json.dumps(f.cursor_status(sys.argv[1], "", 0, sys.argv[2])))', JSON.stringify({ type: 'system', subtype: 'init', model: 'Other Model' }), MODEL);
    expect(JSON.parse(other.stdout).model_ok).toBe(false);
    const down = py('import sys, json, frontier_settings as f; print(json.dumps(f.cursor_status("", sys.argv[1], 1, sys.argv[2])))', 'Failed to reach the Cursor API', MODEL);
    expect(JSON.parse(down.stdout)).toMatchObject({ unreachable: true, model_ok: null, success: false });
  });
});

describe('Cursor routing (plan.ts) and egress', () => {
  test('a Cursor job gets the Cursor egress environment and the key file, no broker_url; the shard floor is 0', () => {
    const plan = loadPlan(join(HERE, 'cursor-smoke-prereg.json'));
    const jobs = shardJobs(plan, 'cursor-smoke', fresh('jobs'), 'http://127.0.0.1:8791', pin, { cursorKeyFile: '/k/key' });
    expect(jobs).toHaveLength(1);
    const cfg = jobs[0]!.config as any;
    expect(cfg.environment.import_path).toBe('egress:CursorBlocklistDockerEnvironment');
    expect(cfg.agents[0]).toMatchObject({ import_path: 'agents:FrontierCursor', model_name: 'anthropic/claude-opus-5-6' });
    expect(cfg.agents[0].kwargs).toEqual({ version: cursorPin.version, cell: 'cursor-opus', attempt: 1, cursor_key_file: '/k/key' });
    const keyless = shardJobs(plan, 'cursor-smoke', fresh('jobs'), 'http://127.0.0.1:8791', pin);
    const k = keyless[0]!.config as any;
    expect(k.agents[0].kwargs.cursor_key_file).toBeUndefined();
    expect(k.agents[0].kwargs.broker_url).toBeUndefined();
    expect(shardRows(plan).find((r) => r.name === 'cursor-smoke')).toMatchObject({ floor_usd: 0 });
  });

  test('a Cursor cell on another model is refused with HE-CURSOR-001', () => {
    const p = JSON.parse(readFileSync(join(HERE, 'cursor-smoke-prereg.json'), 'utf8'));
    p.cells[0].model = 'openai:gpt-6.1-sol';
    const f = join(fresh('prereg'), 'p.json');
    writeFileSync(f, JSON.stringify(p));
    expect(() => loadPlan(f)).toThrow(/HE-CURSOR-001/);
  });

  test('both sidecar lists match pin.json; Cursor cells reach Cursor\'s API hosts, every other cell is refused them', () => {
    expect(lines(join(HERE, 'egress-sidecar/blocklist.txt'))).toEqual(pin.egress.blocklist);
    const cursor = lines(join(HERE, 'egress-sidecar/blocklist-cursor.txt'));
    expect(cursor).toEqual((pin.egress as any).cursor_cells.blocklist);
    for (const h of ['cursor.sh', '*.cursor.sh', 'downloads.cursor.com']) { expect(pin.egress.blocklist).toContain(h); expect(cursor).not.toContain(h); }
    for (const h of pin.egress.blocklist.filter((h: string) => !h.includes('cursor'))) expect(cursor).toContain(h);
    const matches = (pattern: string, host: string) => pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) : host === pattern;
    for (const host of Object.keys((pin.egress as any).cursor_cells.allowed)) expect(cursor.some((p) => matches(p, host))).toBe(false);
    for (const h of cursorPin.model_cursor.egress_hosts as string[]) expect(Object.keys((pin.egress as any).cursor_cells.allowed)).toContain(h);
    expect(readFileSync(join(HERE, 'egress-sidecar/Dockerfile.cursor'), 'utf8')).toContain('blocklist-cursor.txt');
  });

  test('the web-tools check reports the Cursor cell as the documented exception without a smoke capture', () => {
    const r = checkWebTools({ smoke: fresh('smoke'), prereg: join(HERE, 'cursor-smoke-prereg.json'), name: 'cursor-smoke' });
    expect(r.pass).toBe(true);
    expect(r.cells[0]).toMatchObject({ cell: 'cursor-opus', harness: 'cursor', status: 'exempt' });
    expect(reportLines(r)).toContain('web-tools check: cell cursor-opus (cursor, anthropic:claude-opus-5-6): web tools not disableable (documented), audit applies');
  });
});

describe('Cursor trial records and audits', () => {
  const harbor = (dir: string, over: Partial<HarborTrial> = {}): HarborTrial => ({ name: 'adaptive-rejection-sampler__abc', dir, task: 'adaptive-rejection-sampler', cell: 'cursor-opus', attempt: 1, model: 'anthropic/claude-opus-5-6', started_at: '2026-11-09T10:00:00Z', finished_at: '2026-11-09T10:05:00Z', finished: true, reward: 1, exception: null, ...over } as HarborTrial);
  const trial = { id: 'frontier-cursor-smoke/cursor-opus/adaptive-rejection-sampler/a1', cell: 'cursor-opus', task: 'adaptive-rejection-sampler', attempt: 1 } as any;
  const trialDir = (settings: object | null, status: object | null) => {
    const d = join(fresh('trial'), 'cursor-opus__a1', 'adaptive-rejection-sampler__abc');
    mkdirSync(join(d, 'agent'), { recursive: true });
    if (settings) writeFileSync(join(d, 'agent', 'harness_settings.json'), JSON.stringify(settings));
    if (status) writeFileSync(join(d, 'agent', 'cursor-status.json'), JSON.stringify(status));
    return d;
  };
  const okStatus = { exit_code: 0, init_model: 'x', init_model_expected: 'x', model_ok: true, unreachable: false, tool_calls_started: 1, tool_calls: {}, agent_started_at: '2026-11-09T10:01:00Z', agent_ended_at: '2026-11-09T10:04:00Z' };

  test('a keyless trial is infra_error setup_failed with HE-CURSOR-002; a finished turn is graded, unmetered, with its windows', () => {
    const stopped = cursorRecordOf(trial, harbor(trialDir({ effort: { requested: 'high' }, install_checks: { cursor_api_key: 'absent' } }, null), { reward: null, exception: 'RuntimeError' }), MODEL);
    expect(stopped).toMatchObject({ harness: 'cursor', termination: 'infra_error', usage: null, frontier: { infra_class: 'setup_failed', cursor: { metered: false, api_key: 'absent', turn: null } } });
    expect(stopped.error).toStartWith('HE-CURSOR-002');
    const ran = cursorRecordOf(trial, harbor(trialDir({ effort: { requested: 'high' }, install_checks: { cursor_api_key: 'present' } }, okStatus)), MODEL);
    expect(ran).toMatchObject({ termination: 'completed', grade: 'pass', usage: null, started_at: '2026-11-09T10:00:00Z', ended_at: '2026-11-09T10:05:00Z', frontier: { infra_class: null, effort_flag: 'unchecked', cursor: { cost: CURSOR_COST, turn: { agent_started_at: '2026-11-09T10:01:00Z' } } } });
    const wrong = cursorRecordOf(trial, harbor(trialDir({}, { ...okStatus, model_ok: false, init_model: 'Other' })), MODEL);
    expect(wrong).toMatchObject({ termination: 'infra_error', frontier: { infra_class: 'model_mismatch' } });
    expect(wrong.error).toStartWith('HE-CURSOR-001');
  });

  test('audit.ts reads the stream: user received, assistant and tool calls produced, tool results received', () => {
    const m = cursorStreamMessages([
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Fix it' }] } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Reading' }] } },
      { type: 'tool_call', subtype: 'started', tool_call: { readToolCall: { args: { path: 'README.md' } } } },
      { type: 'tool_call', subtype: 'completed', tool_call: { readToolCall: { args: { path: 'README.md' }, result: { success: { content: 'file text' } } } } },
      { type: 'tool_call', subtype: 'started', tool_call: { function: { name: 'web_fetch', arguments: '{"url":"https://tbench.ai"}' } } },
    ].map((e) => JSON.stringify(e)).join('\n'));
    expect(m.map((x) => x.role)).toEqual(['received', 'produced', 'produced', 'received', 'produced']);
    expect(m[2]!.calls).toEqual([{ name: 'readToolCall', args: '{"path":"README.md"}' }]);
    expect(m[3]!.texts).toContain('file text');
    expect(m[4]!.calls[0]).toEqual({ name: 'web_fetch', args: '{"url":"https://tbench.ai"}' });
  });

  test('the tool hook logs tool_name only and answers {}; the F1 audit reads the Harbor layout', () => {
    const d = fresh('hook');
    const agent = join(d, 'harbor', 'agent');
    mkdirSync(agent, { recursive: true });
    const log = join(agent, 'cursor-tool-hooks.ndjson');
    for (const input of [{ hook_event_name: 'postToolUse', tool_name: 'Shell', tool_input: { command: 'echo secret' } }, { hook_event_name: 'postToolUseFailure', tool_name: 'WebSearch', failure_type: 'error' }]) {
      const r = spawnSync('sh', [join(HERE, 'cursor-tool-hook.sh'), log], { input: JSON.stringify(input), env: { PATH }, encoding: 'utf8' });
      expect(r.status).toBe(0);
      expect(r.stdout.trim()).toBe('{}');
    }
    const rows = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(rows.map((r) => [r.event, r.tool_name])).toEqual([['postToolUse', 'Shell'], ['postToolUseFailure', 'WebSearch']]);
    expect(readFileSync(log, 'utf8')).not.toContain('secret');
    writeFileSync(join(agent, 'cursor-status.json'), JSON.stringify({ tool_calls_started: 2 }));
    const a = auditTrial(d);
    expect(a).toMatchObject({ hook_calls: 2, stream_tool_calls: 2, undocumented: { WebSearch: 1 } });
    expect(a.flags).toContain('tool WebSearch x1');
  });
});

describe('agents.py FrontierCursor (against a stub of Harbor 0.24.0\'s classes)', () => {
  test('with no key file, setup stops with HE-CURSOR-002 before any command reaches the task container', () => {
    const dir = fresh('stub');
    const stub = join(dir, 'stub');
    const files: Record<string, string[]> = {
      'yaml.py': ['def safe_dump(data, sort_keys=False):', '    return ""'],
      'harbor/__init__.py': [], 'harbor/agents/__init__.py': [], 'harbor/models/__init__.py': [], 'harbor/models/agent/__init__.py': [], 'harbor/environments/__init__.py': [],
      'harbor/environments/base.py': ['class BaseEnvironment:', '    pass'],
      'harbor/models/agent/context.py': ['class AgentContext:', '    pass'],
      'harbor/agents/installed/__init__.py': [
        'class StubAgent:',
        '    _SUPPORTED_PROVIDERS = frozenset({"anthropic", "openai"})',
        '    def __init__(self, logs_dir=None, model_name=None, extra_env=None, **kwargs):',
        '        self.logs_dir, self.model_name, self._extra_env, self.kwargs = logs_dir, model_name, dict(extra_env or {}), kwargs',
        '    @classmethod',
        '    def parse_options(cls, kwargs=None, env=None):',
        '        return kwargs',
        '    def _env_sources(self):',
        '        return (self._extra_env,)',
        '    async def setup(self, environment):',
        '        await environment.exec(command="install")',
      ],
      'harbor/agents/installed/base.py': ['from harbor.agents.installed import StubAgent as BaseInstalledAgent'],
      'harbor/agents/options.py': ['class InstalledAgentOptions:', '    pass'],
      'harbor/agents/installed/node_install.py': ['def nvm_node_install_snippet(node_major=22):', '    return "nvm install %d" % node_major'],
    };
    for (const [m, cls] of [['claude_code', 'ClaudeCode'], ['codex', 'Codex'], ['hermes', 'Hermes'], ['mini_swe_agent', 'MiniSweAgent'], ['openclaw', 'OpenClaw'], ['pi', 'Pi'], ['gemini_cli', 'GeminiCli'], ['grok_build', 'GrokBuild'], ['muse_code', 'MuseCode']]) files['harbor/agents/installed/' + m + '.py'] = ['from harbor.agents.installed import StubAgent', 'class ' + cls + '(StubAgent):', '    pass'];
    for (const [f, body] of Object.entries(files)) { mkdirSync(dirname(join(stub, f)), { recursive: true }); writeFileSync(join(stub, f), body.join('\n') + '\n'); }
    const script = [
      'import asyncio, json, sys',
      'import agents',
      'class Env:',
      '    calls, uploads = [], []',
      '    async def exec(self, command, **kw):',
      '        self.calls.append(command)',
      '    async def upload_file(self, src, dst):',
      '        self.uploads.append(dst)',
      'logs = sys.argv[1] + "/cursor-opus__a1/t__x/agent"',
      'a = agents.FrontierCursor(logs_dir=logs, model_name="anthropic/claude-opus-5-6", cell="cursor-opus", attempt=1, cursor_key_file=sys.argv[1] + "/missing")',
      'env = Env()',
      'try:',
      '    asyncio.run(a.setup(env))',
      '    err = None',
      'except RuntimeError as e:',
      '    err = str(e)',
      'print(json.dumps({"error": err, "calls": env.calls, "uploads": env.uploads, "settings": json.load(open(logs + "/harness_settings.json"))["install_checks"], "name": a.name()}))',
    ].join('\n');
    writeFileSync(join(dir, 'check.py'), script);
    const r = spawnSync('python3', [join(dir, 'check.py'), dir], { env: { ...ENV, PYTHONPATH: stub + ':' + HERE }, encoding: 'utf8' });
    expect(r.stderr).toBe('');
    const out = JSON.parse(r.stdout);
    expect(out.error).toStartWith('HE-CURSOR-002 no CURSOR_API_KEY');
    expect(out.calls).toEqual([]);
    expect(out.uploads).toEqual([]);
    expect(out.settings).toMatchObject({ cursor_api_key: 'absent' });
    expect(out.name).toBe('frontier-cursor');
  });
});
