// The frontier Harbor path on DeepSeek V4.1 Flash 1017 through OpenRouter, keyless: the pin.json row and its price, the
// broker's model check, plan.ts cells and the HE-FRONTIER-012 refusal, what frontier_settings.py renders for Pi, Hermes and
// OpenClaw on the proxy's OpenRouter route, the agents.py glue (against a stub of Harbor's classes), vm-run.sh's key
// handling, fake-upstream.ts's OpenRouter route, the chain (broker.ts, the metering proxy's pinning and refusals, the
// served-elsewhere infra class) and, when HE_TEST_PI_BIN, HE_TEST_HERMES_BIN or HE_TEST_OPENCLAW_BIN names the pinned
// binary, one real turn of that harness on its rendered Harbor config through the proxy: the tool-call turn must come back
// with its reasoning. Every "key" here is a placeholder or a random canary, and every spawned process gets an environment
// built from scratch.
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { BudgetRun, closeLedgers } from '../runner/ledger/budget-ledger.ts';
import { CANONICAL_PRICING } from '../runner/pricing/model-pricing.ts';
import { MeteringProxy, OPENROUTER_MODELS } from '../runner/proxy/metering-proxy.ts';
import { createBroker } from '../scripts/frontier-harbor/broker.ts';
import { reply } from '../scripts/frontier-harbor/fake-upstream.ts';
import { loadPin } from '../scripts/frontier-harbor/materialize.ts';
import { loadPlan, perCallReserveUsd, shardJobs, shardRows } from '../scripts/frontier-harbor/plan.ts';
import { agentLoopEfforts, effortsSent, infraClass, reasoningReplay, type HarborTrial, type UsageLine } from '../scripts/frontier-harbor/to-trials.ts';
import { chatBody, DEEPSEEK_REPLAY_ERROR } from './fixtures/openrouter/fake-openrouter.ts';

const ROOT = resolve(import.meta.dir, '..');
const HERE = join(ROOT, 'scripts/frontier-harbor');
const FIXTURE = join(ROOT, 'tests/fixtures/frontier-harbor/prereg.json');
const NAME = 'deepseek/deepseek-v4.1-flash-1017';
const MODEL = 'openrouter:' + NAME;
const ROW_HARNESSES = ['pi', 'hermes', 'openclaw', 'dsh'];
const ROUTED = ['pi', 'hermes', 'openclaw'];
const tmp = mkdtempSync(join(tmpdir(), 'frontier-deepseek-'));
afterAll(() => { closeLedgers(); rmSync(tmp, { recursive: true, force: true }); });
let n = 0;
const fresh = (name: string) => { const d = join(tmp, name + '-' + ++n); mkdirSync(d, { recursive: true }); return d; };
const pin = loadPin();
const PATH = process.env.PATH ?? '/usr/bin:/bin';
const url = 'http://172.17.0.1:8790/trial-1/openrouter';
const token = () => 'trial-token:trial-1.' + randomBytes(16).toString('hex');
const settings = (harness: string, model = MODEL, u = url, t = token(), env: Record<string, string> = {}) => spawnSync('python3', [join(HERE, 'frontier_settings.py'), harness, model, u, t], { env: { PATH, ...env }, encoding: 'utf8' });
type Rendered = { model_name: string; env: Record<string, string>; harbor_kwargs: Record<string, any>; config: any; settings: Record<string, any> };
const rendered = (harness: string, t = token(), u = url): Rendered => {
  const r = settings(harness, MODEL, u, t);
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout) as Rendered;
};
const deepseekPrereg = (cells: Array<[string, string]>, lease = 10) => {
  const p = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, any>;
  p.cap_usd = 20; p.reserve_usd = 2;
  p.cells = cells.map(([id, harness], i) => ({ id, model: MODEL, harness, attempts: 1, tasks: { from: 0, to: 52 }, stage: 'core', priority: i + 1 }));
  p.shards = [{ name: 's1', cells: cells.map(([id]) => id), lease_usd: lease }];
  const f = join(fresh('prereg'), 'prereg.json');
  writeFileSync(f, JSON.stringify(p));
  return f;
};
const D = '$';

describe('the DeepSeek pin, price and plan', () => {
  test('pin.json has the OpenRouter row: the one id the multi-user path uses, its window, the 128,000 cap, Chat Completions, and pi, hermes, openclaw, dsh', () => {
    expect(Object.keys(OPENROUTER_MODELS)).toEqual([NAME, 'google/gemini-4-carbon', 'google/gemini-4-hydrogen', 'meta/muse-wonder', 'meta/muse-spark-1.3', 'moonshotai/kimi-k3.1-pro', 'z-ai/glm-5.3', 'x-ai/grok-4.20', 'x-ai/grok-4.7']);
    expect(pin.models[MODEL]).toMatchObject({ provider: 'openrouter', context_window: 1_048_576, max_output_tokens: 128_000, harnesses: ROW_HARNESSES });
    expect(pin.models[MODEL]!.api).toContain('Chat Completions');
    expect(pin.models[MODEL]!.source).toContain('max_completion_tokens 393,216');
    expect(Math.max(...Object.values(pin.models).map((m) => m.max_output_tokens))).toBe(128_000);
    expect((pin as any).effort.openrouter).toContain('reasoning {effort: high}');
  });
  test('every harness the row lists has an OpenRouter transport in its multi-user pin (the analogue of HE-PIN-003 and HE-PIN-005)', () => {
    for (const h of ROW_HARNESSES) expect(JSON.parse(readFileSync(join(ROOT, 'harnesses', h, 'pin.json'), 'utf8')).model_openrouter, h).toBeTruthy();
  });
  test('a lease reservation prices the model at its price-table row: 4/3 of the window in at $0.30, 128,000 out at $1.20', () => {
    const price = CANONICAL_PRICING[MODEL]!;
    expect(price).toMatchObject({ input: 0.3, output: 1.2, cache_read: 0.006 });
    const want = (Math.ceil((1_048_576 * 4) / 3) * 0.3 + 128_000 * 1.2) / 1e6;
    expect(perCallReserveUsd(MODEL)).toBeCloseTo(want, 9);
    const plan = loadPlan(deepseekPrereg([['pi-ds', 'pi'], ['hermes-ds', 'hermes'], ['openclaw-ds', 'openclaw']]));
    expect(shardRows(plan)).toEqual([{ name: 's1', cells: ['pi-ds', 'hermes-ds', 'openclaw-ds'], trials: 156, lease_usd: 10, floor_usd: Math.ceil(4 * want * 100 - 1e-9) / 100 }]);
    expect(shardRows(plan)[0]!.floor_usd).toBe(2.3);
  });
  test('jobs name the OpenRouter model and each harness\'s own class', () => {
    const jobs = shardJobs(loadPlan(deepseekPrereg([['pi-ds', 'pi'], ['hermes-ds', 'hermes'], ['openclaw-ds', 'openclaw']])), 's1', '/run', 'http://127.0.0.1:8791');
    expect(jobs.map((j) => (j.config as any).agents[0])).toEqual([
      { name: 'frontier-pi', import_path: 'agents:FrontierPi', model_name: 'openrouter/' + NAME, kwargs: { version: '1.5.0', broker_url: 'http://127.0.0.1:8791', cell: 'pi-ds', attempt: 1 } },
      { name: 'frontier-hermes', import_path: 'agents:FrontierHermes', model_name: 'openrouter/' + NAME, kwargs: { version: 'v0.23.1', broker_url: 'http://127.0.0.1:8791', cell: 'hermes-ds', attempt: 1 } },
      { name: 'frontier-openclaw', import_path: 'agents:FrontierOpenClaw', model_name: 'openrouter/' + NAME, kwargs: { version: '2026.10.6', broker_url: 'http://127.0.0.1:8791', cell: 'openclaw-ds', attempt: 1 } },
    ]);
  });
  test('a DeepSeek cell on Claude Code, Codex or mini-swe-agent is refused with HE-FRONTIER-012, by plan.ts and by frontier_settings.py', () => {
    for (const harness of ['claude-code', 'codex', 'mini-swe-agent']) {
      expect(() => loadPlan(deepseekPrereg([['x', harness]]))).toThrow(new RegExp('^HE-FRONTIER-012 .*' + harness + ' has no route for openrouter:deepseek/deepseek-v4\\.1-flash-1017 on this path; scripts/frontier-harbor/pin\\.json runs it only on pi, hermes, openclaw, dsh$'));
      const r = settings(harness);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('HE-FRONTIER-012 ' + harness + ' has no route for ' + MODEL);
    }
  });
  test('docs/errors.md names the DeepSeek row in HE-FRONTIER-012', () => {
    expect(readFileSync(join(ROOT, 'docs/errors.md'), 'utf8')).toMatch(/^\| HE-FRONTIER-012 \| .*openrouter:deepseek\/deepseek-v4\.1-flash-1017.*Pi, Hermes and OpenClaw/m);
  });
  test('the install check plans one DeepSeek cell per routed harness', () => {
    const plan = loadPlan(join(HERE, 'install-check-prereg.json'));
    expect(plan.cells.filter((c) => c.model === MODEL).map((c) => c.harness)).toEqual([...ROUTED, 'dsh']);
    expect(plan.shards[0]!.cells).toEqual(expect.arrayContaining(['pi-deepseek', 'hermes-deepseek', 'openclaw-deepseek']));
  });
});

describe('broker.ts', () => {
  test('binds a DeepSeek trial and returns the slot\'s OpenRouter route; a suffix, a bare slug or another model is refused', async () => {
    const calls: any[] = [];
    const handle = createBroker({ proxy: 'http://proxy', gateway: 'http://172.17.0.1:8790/', models: [MODEL], log: join(fresh('broker'), 'binds.jsonl'), controlToken: 'c',
      fetch: (async (_u: string, init: RequestInit) => { calls.push(JSON.parse(String(init.body))); return new Response('{}'); }) as typeof fetch });
    const bind = (b: object) => handle(new Request('http://127.0.0.1:8791/bind', { method: 'POST', body: JSON.stringify(b) }));
    const ok = await bind({ trial: 'ds__AbC', harness: 'pi', model: MODEL });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { base_url: string }).base_url).toBe('http://172.17.0.1:8790/ds__AbC/openrouter');
    expect(calls[0]).toMatchObject({ slot: 'ds__AbC', key: 'ds__AbC', models: [MODEL] });
    for (const model of [MODEL + ':online', MODEL + ':nitro', 'openrouter:deepseek', 'openrouter/' + NAME, 'openrouter:a/b/c', 'particle:' + NAME]) expect((await bind({ trial: 'ds__' + ++n, harness: 'pi', model })).status, model).toBe(400);
    expect((await bind({ trial: 'ds__other', harness: 'pi', model: 'openrouter:deepseek/deepseek-v4-flash-0731' })).status).toBe(403);
  });
});

describe('frontier_settings.py on DeepSeek', () => {
  test('the container gets the per-trial token and the proxy\'s OpenRouter route only: Pi under OPENAI_*, Hermes and OpenClaw under their built-in OpenRouter providers\' own names (amendment 1 of frontier-shootout-2026-11)', () => {
    for (const harness of ROUTED) {
      const t = token();
      const r = rendered(harness, t);
      expect(r.model_name).toBe('openrouter/' + NAME);
      expect(r.env).toEqual(harness === 'pi' ? { OPENAI_BASE_URL: url + '/v1', OPENAI_API_KEY: t }
        : { OPENROUTER_BASE_URL: url + '/v1', OPENROUTER_API_KEY: t, ...(harness === 'hermes' ? { HE_OPENROUTER_MAX_OUTPUT_TOKENS: '128000' } : {}) });
      expect(JSON.stringify([r.env, r.config, r.settings.endpoint])).not.toContain('openrouter.ai');
      expect(Object.keys(r.env).filter((k) => /DEEPSEEK/.test(k))).toEqual([]);
    }
    const wrong = settings('pi', MODEL, 'http://172.17.0.1:8790/trial-1/openai');
    expect(wrong.status).not.toBe(0);
    expect(wrong.stderr).toContain("must be the proxy's OpenRouter route");
  });
  test('harness_settings.json records the route, the window, the 128,000 cap, effort high as each harness sends it, web tools off and the reasoning replay, per harness', () => {
    for (const harness of ROUTED) {
      const s = rendered(harness).settings;
      expect(s).toMatchObject({ harness, model: MODEL, model_limits: { context_window: 1_048_576, max_output_tokens: 128_000 },
        endpoint: { route: '<metering proxy>/<trial slot>/openrouter/v1', slot_models: [MODEL] },
        context_window: { value: 1_048_576 }, max_output_tokens: { value: 128_000 }, effort: { requested: 'high' } });
      expect(s.effort.setting).toContain('reasoning {effort: high}');
      expect(s.tools.hosted_web_search).toMatch(/^(off|none):/);
      expect(s.housekeeping_model.model === null || s.housekeeping_model.model === MODEL).toBe(true);
      expect(s.reasoning_replay).toMatchObject({ field: expect.any(String), how: expect.any(String) });
      expect(JSON.stringify(s.differences_from_pin)).toMatch(/OpenRouter/);
    }
    expect(rendered('hermes').settings.reasoning_replay.field).toBe('reasoning_details, reasoning and reasoning_content');
    expect(rendered('openclaw').settings.reasoning_replay.field).toBe('reasoning');
    expect(rendered('pi').settings.reasoning_replay.field).toBe('reasoning_details');
  });
  test('Hermes: its built-in openrouter provider at the proxy, the pinned he-openrouter-effort plugin enabled for effort high and the cap, agent.reasoning_effort high, web and browser off (amendment 1)', () => {
    const hermes = rendered('hermes');
    expect(hermes.harbor_kwargs).toEqual({});
    expect(hermes.config).toMatchObject({ model: { provider: 'openrouter', default: NAME, base_url: D + '{OPENROUTER_BASE_URL}', context_length: 1_048_576 },
      plugins: { enabled: ['he-openrouter-effort'] },
      agent: { reasoning_effort: 'high', disabled_toolsets: ['web', 'browser'] }, web: { keyless_fallback: false }, security: { allow_lazy_installs: false } });
    expect(hermes.config.custom_providers).toBeUndefined();
    const plugin = JSON.parse(readFileSync(join(HERE, 'pin.json'), 'utf8')).harnesses.hermes.openrouter_plugin;
    expect((hermes as any).files.map((x: any) => [x.path, x.sha256])).toEqual(Object.entries(plugin.files).map(([name, sha]) => ['plugins/he-openrouter-effort/' + name, sha]));
    for (const x of (hermes as any).files) expect(createHash('sha256').update(x.content).digest('hex')).toBe(x.sha256);
    expect((rendered('pi') as any).files ?? []).toEqual([]);
    const template = readFileSync(join(ROOT, 'harnesses/hermes/config/config.openrouter.yaml'), 'utf8');
    for (const line of ['provider: "custom:openrouter-proxy"', 'name: "openrouter-proxy"', 'key_env: "OPENAI_API_KEY"', 'effort: "high"', 'max_completion_tokens: 128000', 'context_length: 1048576']) expect(template).toContain(line);
  });
  test('OpenClaw: its bundled openrouter provider id at the proxy on openai-completions with OpenRouter\'s reasoning format, the cell model for housekeeping, web tools, music_generate and video_generate denied (amendment 1)', () => {
    const oc = rendered('openclaw');
    expect(oc.harbor_kwargs).toEqual({ thinking: 'high', disable_web_search: true });
    expect(oc.config).toEqual({
      models: { mode: 'merge', providers: { openrouter: { baseUrl: url + '/v1', apiKey: D + '{OPENROUTER_API_KEY}', api: 'openai-completions',
        models: [{ id: NAME, name: NAME, reasoning: true, input: ['text'], contextWindow: 1_048_576, maxTokens: 128_000, compat: { maxTokensField: 'max_completion_tokens', supportsUsageInStreaming: true, thinkingFormat: 'openrouter' } }] } } },
      agents: { defaults: { model: { primary: 'openrouter/' + NAME }, utilityModel: 'openrouter/' + NAME, thinkingDefault: 'high', skipBootstrap: true } },
      memory: { search: { provider: 'none' } },
      tools: { deny: ['group:web', 'browser', 'music_generate', 'video_generate'], web: { search: { enabled: false }, fetch: { enabled: false } } },
    });
    const template = readFileSync(join(ROOT, 'harnesses/openclaw/config/openclaw.openrouter.json'), 'utf8');
    for (const line of ['"openrouter-proxy": {', 'api: "openai-completions"', 'thinkingFormat: "openrouter"', 'maxTokens: 128000', 'thinkingDefault: "high"', 'search: { provider: "none" }']) expect(template).toContain(line);
  });
  test('Pi: harbor-endpoint on openai-completions with Pi\'s own catalog shaping for the model (OpenRouter reasoning, no developer role), the real window and the 128,000 cap', () => {
    const pi = rendered('pi');
    expect(pi.harbor_kwargs).toEqual({ thinking: 'high', model_api: 'openai-completions' });
    const compat = { supportsDeveloperRole: false, thinkingFormat: 'openrouter', supportsStrictMode: true, sendSessionAffinityHeaders: true, sessionAffinityFormat: 'openrouter', requiresReasoningContentOnAssistantMessages: true, maxTokensField: 'max_completion_tokens' };
    const levels = { off: 'none', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' };
    expect(pi.config).toEqual({ providers: { 'harbor-endpoint': { baseUrl: url + '/v1', apiKey: '$OPENAI_API_KEY', api: 'openai-completions',
      models: [{ id: NAME, reasoning: true, contextWindow: 1_048_576, maxTokens: 128_000, thinkingLevelMap: levels, compat }] } } });
  });
  test('canary: the per-trial token appears only in the container environment, and an OPENROUTER_API_KEY in the caller\'s environment appears nowhere', () => {
    const canary = 'fake-openrouter-key-canary-' + randomBytes(16).toString('hex');
    for (const harness of ROUTED) {
      const t = token();
      const r = settings(harness, MODEL, url, t, { OPENROUTER_API_KEY: canary });
      expect(r.status).toBe(0);
      expect(r.stdout + r.stderr).not.toContain(canary);
      const out = JSON.parse(r.stdout);
      expect(JSON.stringify(out.settings)).not.toContain(t);
      expect(JSON.stringify(out.config)).not.toContain(t);
      expect(Object.entries(out.env).filter(([, v]) => v === t).map(([k]) => k)).toEqual([harness === 'pi' ? 'OPENAI_API_KEY' : 'OPENROUTER_API_KEY']);
    }
  });
});

describe('agents.py on DeepSeek (against a stub of Harbor 0.24.0\'s classes)', () => {
  const stub = (dir: string) => {
    const files: Record<string, string[]> = {
      'yaml.py': ['import json', 'def safe_dump(data, sort_keys=False):', '    return json.dumps(data) + "\\n"'],
      'harbor/__init__.py': [], 'harbor/agents/__init__.py': [], 'harbor/models/__init__.py': [], 'harbor/models/agent/__init__.py': [], 'harbor/environments/__init__.py': [],
      'harbor/environments/base.py': ['class BaseEnvironment:', '    pass'],
      'harbor/models/agent/context.py': ['class AgentContext:', '    pass'],
      'harbor/agents/options.py': ['class InstalledAgentOptions:', '    pass'],
      'harbor/agents/installed/node_install.py': ['def nvm_node_install_snippet(node_major=22):', '    return "nvm install %d" % node_major'],
      'harbor/agents/installed/base.py': ['from harbor.agents.installed import StubAgent as BaseInstalledAgent'],
      'harbor/agents/installed/__init__.py': [
        'class StubAgent:',
        '    _SUPPORTED_PROVIDERS = frozenset({"anthropic", "nvidia", "openai"})',
        '    def __init__(self, logs_dir=None, model_name=None, extra_env=None, **kwargs):',
        '        self.logs_dir, self.model_name, self._extra_env, self.kwargs, self.commands = logs_dir, model_name, dict(extra_env or {}), kwargs, []',
        '        self._init_model_info()',
        '    def _init_model_info(self):',
        '        self.parsed = self.model_name.split("/", 1)',
        '    @classmethod',
        '    def parse_options(cls, kwargs=None, env=None):',
        '        return kwargs',
        '    def _env_sources(self):',
        '        return (self._extra_env,)',
        '    def _build_register_skills_command(self):',
        '        return None',
        '    async def exec_as_agent(self, environment, command, env=None, cwd=None, timeout_sec=None):',
        '        self.commands.append(command)',
        '    @classmethod',
        '    def _provider_env_keys(cls, provider):',
        '        return (provider.upper().replace("-", "_") + "_API_KEY", provider.upper().replace("-", "_") + "_BASE_URL")',
        '    def _build_custom_models_json(self, access, model_id):',
        '        raise AssertionError("the stock Pi custom endpoint was asked for an OpenRouter model")',
        '    def _build_full_openclaw_config(self):',
        '        return {"agents": {"defaults": {"workspace": "."}}, "tools": {"deny": ["message"]}}',
        '    @staticmethod',
        '    def _deep_merge(base, override):',
        '        for k, v in override.items():',
        '            if isinstance(v, dict) and isinstance(base.get(k), dict):',
        '                StubAgent._deep_merge(base[k], v)',
        '            else:',
        '                base[k] = v',
        '        return base',
      ],
    };
    for (const [m, cls] of [['claude_code', 'ClaudeCode'], ['codex', 'Codex'], ['hermes', 'Hermes'], ['mini_swe_agent', 'MiniSweAgent'], ['openclaw', 'OpenClaw'], ['pi', 'Pi'], ['gemini_cli', 'GeminiCli'], ['grok_build', 'GrokBuild'], ['muse_code', 'MuseCode']]) files['harbor/agents/installed/' + m + '.py'] = ['from harbor.agents.installed import StubAgent', 'class ' + cls + '(StubAgent):', '    pass'];
    for (const [f, lines] of Object.entries(files)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), lines.join('\n') + '\n'); }
  };
  const script = [
    'import asyncio, json, sys',
    'import agents',
    'broker, root = sys.argv[1], sys.argv[2]',
    'out = {}',
    'def make(cls, cell):',
    '    return cls(logs_dir=root + "/" + cell + "__a1/" + cell + "__Trial/agent", model_name="openrouter/' + NAME + '", broker_url=broker, cell=cell, attempt=1)',
    'pi = make(agents.FrontierPi, "pi-ds")',
    'asyncio.run(pi._frontier_bind())',
    'out["pi"] = {"env": pi._extra_env, "models_json": pi._build_custom_models_json(None, "' + NAME + '"), "kwargs": pi.kwargs, "model": pi._frontier_model}',
    'oc = make(agents.FrontierOpenClaw, "openclaw-ds")',
    'asyncio.run(oc._frontier_bind())',
    'out["openclaw"] = {"env": oc._extra_env, "config": oc._build_full_openclaw_config(), "supported": sorted(oc._SUPPORTED_PROVIDERS), "model_name": oc.model_name, "parsed": oc.parsed,',
    '    "env_keys": {p: list(oc._provider_env_keys(p)) for p in ("openrouter", "openai")}, "model": oc._frontier_model}',
    'h = make(agents.FrontierHermes, "hermes-ds")',
    'asyncio.run(h._frontier_bind())',
    'asyncio.run(h.run("Fix the build.", None, None))',
    'out["hermes"] = {"env": h._extra_env, "commands": h.commands}',
    'out["refused"] = {}',
    'for name, cls in (("claude-code", agents.FrontierClaudeCode), ("codex", agents.FrontierCodex), ("mini-swe-agent", agents.FrontierMiniSweAgent)):',
    '    try:',
    '        make(cls, "x")',
    '        out["refused"][name] = None',
    '    except ValueError as e:',
    '        out["refused"][name] = str(e)',
    'print(json.dumps(out))',
  ].join('\n');
  test('Pi gets harbor-endpoint on the slot\'s OpenRouter route, OpenClaw names openrouter/<model>, Hermes runs its openrouter provider with the pinned plugin written, each keyed by the per-trial token', async () => {
    const dir = fresh('stub');
    stub(join(dir, 'stub'));
    writeFileSync(join(dir, 'check.py'), script + '\n');
    const binds: any[] = [];
    const broker = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: createBroker({ proxy: 'http://proxy', gateway: 'http://172.17.0.1:8790', models: [MODEL], log: join(dir, 'binds.jsonl'), controlToken: 'c',
      fetch: (async (_u: string, init: RequestInit) => { binds.push(JSON.parse(String(init.body))); return new Response('{}'); }) as typeof fetch }) });
    try {
      const proc = Bun.spawn(['python3', join(dir, 'check.py'), 'http://127.0.0.1:' + broker.port, join(dir, 'jobs')], { env: { PATH, PYTHONPATH: join(dir, 'stub') + ':' + HERE }, stdout: 'pipe', stderr: 'pipe' });
      const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      expect(stderr).toBe('');
      expect(code).toBe(0);
      const out = JSON.parse(stdout);
      const tokens = binds.map((b) => b.token as string);
      expect(binds.map((b) => [b.slot, b.models])).toEqual([['pi-ds__Trial', [MODEL]], ['openclaw-ds__Trial', [MODEL]], ['hermes-ds__Trial', [MODEL]]]);
      const route = (cell: string) => 'http://172.17.0.1:8790/' + cell + '__Trial/openrouter';
      expect(out.pi.model).toBe(MODEL);
      expect(out.pi.env).toEqual({ OPENAI_BASE_URL: route('pi-ds') + '/v1', OPENAI_API_KEY: tokens[0] });
      expect(out.pi.kwargs).toMatchObject({ thinking: 'high', model_api: 'openai-completions' });
      expect(out.pi.models_json.providers['harbor-endpoint']).toMatchObject({ baseUrl: route('pi-ds') + '/v1', apiKey: '$OPENAI_API_KEY', api: 'openai-completions', models: [{ id: NAME, reasoning: true, maxTokens: 128_000, compat: { thinkingFormat: 'openrouter' } }] });
      expect(out.openclaw.model).toBe(MODEL);
      expect(out.openclaw.model_name).toBe('openrouter/' + NAME);
      expect(out.openclaw.parsed).toEqual(['openrouter', NAME]);
      expect(out.openclaw.env).toEqual({ OPENROUTER_BASE_URL: route('openclaw-ds') + '/v1', OPENROUTER_API_KEY: tokens[1] });
      expect(out.openclaw.supported).toContain('openrouter');
      expect(out.openclaw.supported).not.toContain('openrouter-proxy');
      expect(out.openclaw.env_keys).toEqual({ openrouter: [], openai: ['OPENAI_API_KEY', 'OPENAI_BASE_URL'] });
      expect(out.openclaw.config.models.providers.openrouter).toMatchObject({ baseUrl: route('openclaw-ds') + '/v1', apiKey: D + '{OPENROUTER_API_KEY}', api: 'openai-completions' });
      expect(out.openclaw.config.agents.defaults).toMatchObject({ workspace: '.', model: { primary: 'openrouter/' + NAME }, thinkingDefault: 'high' });
      expect(out.openclaw.config.tools).toEqual({ deny: ['message', 'group:web', 'browser', 'music_generate', 'video_generate'], web: { search: { enabled: false }, fetch: { enabled: false } } });
      expect(out.hermes.env).toEqual({ OPENROUTER_BASE_URL: route('hermes-ds') + '/v1', OPENROUTER_API_KEY: tokens[2], HE_OPENROUTER_MAX_OUTPUT_TOKENS: '128000' });
      expect(out.hermes.commands[0]).toContain('"provider": "openrouter"');
      expect(out.hermes.commands[0]).toContain('"plugins": {"enabled": ["he-openrouter-effort"]}');
      expect(out.hermes.commands[0]).not.toContain('custom_providers');
      expect(out.hermes.commands[0]).toContain('"disabled_toolsets": ["web", "browser"]}, "web": {"keyless_fallback": false}');
      const plugin = JSON.parse(readFileSync(join(HERE, 'pin.json'), 'utf8')).harnesses.hermes.openrouter_plugin;
      const writes = out.hermes.commands.slice(1, 3) as string[];
      expect(writes.map((c) => /> (\S+) && chmod 0644/.exec(c)?.[1])).toEqual(Object.keys(plugin.files).sort().map((name) => '/tmp/hermes/plugins/he-openrouter-effort/' + name));
      for (const [i, name] of Object.keys(plugin.files).sort().entries()) {
        const body = Buffer.from(/printf %s (\S+) \| base64 -d/.exec(writes[i]!)![1]!, 'base64');
        expect(createHash('sha256').update(body).digest('hex')).toBe(plugin.files[name]);
      }
      expect(out.hermes.commands[3]).toContain('--model ' + NAME + ' --provider openrouter ');
      for (const name of ['claude-code', 'codex', 'mini-swe-agent']) expect(out.refused[name]).toStartWith('HE-FRONTIER-012 ' + name + ' has no route for ' + MODEL);
      for (const t of tokens) expect(JSON.stringify([out.pi.models_json, out.openclaw.config, out.hermes.commands])).not.toContain(t);
    } finally {
      broker.stop(true);
    }
  }, 30_000);
});

describe('vm-run.sh keeps OPENROUTER_API_KEY to the proxy', () => {
  const src = readFileSync(join(HERE, 'vm-run.sh'), 'utf8');
  test('the key is held back like the others, exported only into the metering proxy\'s scrubbed subshell, and its fake route is wired', () => {
    expect(src).toContain('. "$repo/scripts/ubicloud/provider-keys.sh"');
    expect(src).toContain('export -n "$' + '{provider_keys[@]}" 2>/dev/null || true');
    expect(src).toMatch(/^unset UBICLOUD_API_KEY VOYAGE_API_KEY GOOGLE_API_KEY CURSOR_API_KEY$/m);
    const keeps = [...src.matchAll(/KEEP="?([^"]+?)"? run_scrubbed setsid bun (\S+)/g)].map((m) => [m[2], m[1]!.split(' ')]);
    expect(keeps).toEqual([
      ['scripts/frontier-harbor/fake-upstream.ts', ['FAKE_UPSTREAM_CANARY']],
      ['runner/proxy/metering-proxy.ts', ['$' + '{proxy_keys[*]}', 'SHOOTOUT_PROXY_CONTROL_TOKEN']],
      ['scripts/frontier-harbor/broker.ts', ['SHOOTOUT_PROXY_CONTROL_TOKEN']],
    ]);
    expect(src).toContain('for k in "$' + '{proxy_keys[@]}"; do export "$k=$canary"; done;');
    expect(src).toContain('--upstream openrouter=http://127.0.0.1:8799/openrouter');
  });
  test('every keyless and unset list beside the Harbor path names OPENROUTER_API_KEY', () => {
    expect(readFileSync(join(HERE, 'install-check.sh'), 'utf8')).toMatch(/^unset ANTHROPIC_API_KEY OPENAI_API_KEY .*OPENROUTER_API_KEY/m);
    expect(readFileSync(join(ROOT, 'scripts/ubicloud/provider-keys.sh'), 'utf8')).toMatch(/^provider_keys=\(.*\bOPENROUTER_API_KEY\b/m);
    const shard = readFileSync(join(ROOT, 'scripts/ubicloud/vm-shard.sh'), 'utf8');
    expect(shard).not.toMatch(/env -u ANTHROPIC_API_KEY/);
    expect(shard.split('\n').filter((l) => l.includes('env "$' + '{keyless_unset[@]}"') || l.includes('keyless=(env "$' + '{keyless_unset[@]}")'))).toHaveLength(3);
    const passPath = join(ROOT, 'scripts/ubicloud/merge-pass.sh');
    if (existsSync(passPath)) {
      const pass = readFileSync(passPath, 'utf8');
      expect(pass).not.toMatch(/env -u ANTHROPIC_API_KEY/);
      expect(pass).toContain('env "$' + '{keyless_unset[@]}" PATH="$path" "$@"');
    }
  });
  test('run_scrubbed passes OPENROUTER_API_KEY on only where KEEP names it', () => {
    const fn = src.match(/^run_scrubbed\(\) \{\n[\s\S]*?\n\}\n/m)![0];
    const canary = 'fake-openrouter-key-canary-' + randomBytes(8).toString('hex');
    const probe = (keep: string) => spawnSync('bash', ['-c', fn + '(KEEP="' + keep + '" run_scrubbed python3 -c \'import os, sys; sys.stdout.write(str("OPENROUTER_API_KEY" in os.environ))\')'], { env: { PATH, OPENROUTER_API_KEY: canary }, encoding: 'utf8' });
    expect(probe('SHOOTOUT_PROXY_CONTROL_TOKEN').stdout).toBe('False');
    expect(probe('FAKE_UPSTREAM_CANARY').stdout).toBe('False');
    expect(probe('ANTHROPIC_API_KEY OPENAI_API_KEY PARTICLE_API_KEY OPENROUTER_API_KEY SHOOTOUT_PROXY_CONTROL_TOKEN').stdout).toBe('True');
  });
  test('a shard with DeepSeek cells needs OPENROUTER_API_KEY before anything runs', () => {
    const prereg = deepseekPrereg([['pi-ds', 'pi']]);
    const tb21 = fresh('tb21');
    const run = (env: Record<string, string>) => spawnSync('bash', [join(HERE, 'vm-run.sh'), '--prereg', prereg, '--name', 's1', '--lease-usd', '5', '--out', fresh('out'), '--tb21', tb21], { env: { PATH, HOME: fresh('home'), ...env }, encoding: 'utf8' });
    const none = run({});
    expect(none.status).toBe(2);
    expect(none.stderr).toContain('none of the provider keys (ANTHROPIC_API_KEY OPENAI_API_KEY PARTICLE_API_KEY OPENROUTER_API_KEY GEMINI_API_KEY XAI_API_KEY) is set');
    const openaiOnly = run({ OPENAI_API_KEY: 'fake-openai-key-canary-' + randomBytes(8).toString('hex') });
    expect(openaiOnly.status).toBe(2);
    expect(openaiOnly.stdout).toContain('the shard uses openrouter models and OPENROUTER_API_KEY is not set');
    const xaiOnly = run({ XAI_API_KEY: 'fake-xai-key-canary-' + randomBytes(8).toString('hex') });
    expect(xaiOnly.status).toBe(2);
    expect(xaiOnly.stdout).toContain('the shard uses openrouter models and OPENROUTER_API_KEY is not set');
  }, 60_000);
});

describe('fake-upstream.ts on its OpenRouter route', () => {
  const tools = [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }];
  const call = { role: 'assistant', content: '', tool_calls: [{ id: 'call_fake_1', type: 'function', function: { name: 'bash', arguments: '{}' } }] };
  const PIN = { only: ['deepseek'], allow_fallbacks: false };
  test('answers the way OpenRouter\'s DeepSeek endpoint does: provider DeepSeek, a gen- id, reasoning, one tool call and then ok', async () => {
    const first = await reply('/openrouter/v1/chat/completions', { model: NAME, provider: PIN, tools, messages: [{ role: 'user', content: 'hi' }] }, 1).json() as any;
    expect(first).toMatchObject({ provider: 'DeepSeek', model: NAME, choices: [{ finish_reason: 'tool_calls', message: { reasoning: expect.any(String), tool_calls: [{ function: { name: 'bash' } }] } }] });
    expect(first.id).toStartWith('gen-');
    const second = await reply('/openrouter/v1/chat/completions', { model: NAME, provider: PIN, tools, messages: [{ role: 'user', content: 'hi' }, { ...call, reasoning: 'thought' }, { role: 'tool', tool_call_id: 'call_fake_1', content: 'x' }] }, 2).json() as any;
    expect(second.choices[0]).toMatchObject({ finish_reason: 'stop', message: { content: 'ok' } });
    const streamed = await reply('/openrouter/v1/chat/completions', { model: NAME, provider: PIN, stream: true, messages: [{ role: 'user', content: 'hi' }] }, 3).text();
    expect(streamed).toContain('"provider":"DeepSeek"');
    expect(streamed).toContain('"usage"');
    expect(streamed.trimEnd().endsWith('data: [DONE]')).toBe(true);
  });
  test('refuses a tool-call turn replayed without its reasoning, with DeepSeek\'s error, and accepts reasoning, reasoning_content or reasoning_details', async () => {
    const send = (assistant: Record<string, unknown>) => reply('/openrouter/v1/chat/completions', { model: NAME, provider: PIN, tools, messages: [{ role: 'user', content: 'hi' }, assistant, { role: 'tool', tool_call_id: 'call_fake_1', content: 'x' }] }, 4);
    const bare = send(call);
    expect(bare.status).toBe(400);
    expect(JSON.stringify(await bare.json())).toContain(DEEPSEEK_REPLAY_ERROR);
    for (const extra of [{ reasoning: 'r' }, { reasoning_content: 'r' }, { reasoning_details: [{ type: 'reasoning.text', text: 'r' }] }]) expect(send({ ...call, ...extra }).status).toBe(200);
  });
  test('refuses a request that is not on its pinned endpoint: no provider routing, another endpoint, fallbacks allowed or an unpinned model', async () => {
    const send = (body: Record<string, unknown>) => reply('/openrouter/v1/chat/completions', { tools, messages: [{ role: 'user', content: 'hi' }], ...body }, 7);
    for (const body of [{ model: NAME }, { model: NAME, provider: { only: ['novita'], allow_fallbacks: false } }, { model: NAME, provider: { only: ['deepseek'], allow_fallbacks: true } },
      { model: NAME, provider: { only: ['deepseek'] } }, { model: NAME, provider: { ...PIN, order: ['novita'] } }, { model: 'qwen/qwen3.8-max', provider: PIN }]) {
      const r = send(body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(JSON.stringify(await r.json())).toContain('fake upstream: ');
    }
    expect(send({ model: NAME, provider: PIN }).status).toBe(200);
  });
  test('its other routes answer as before', async () => {
    const o = await reply('/v1/chat/completions', { model: 'gpt-6.1-sol' }, 5).json() as any;
    expect(o.model).toBe('gpt-6.1-sol');
    expect(o.provider).toBeUndefined();
    expect((await reply('/particle/v1/chat/completions', { model: 'particle-1' }, 6).json() as any).model).toBe('particle-ai/particle-1');
  });
});

/** The keyless chain: an upstream answering with fake-upstream.ts's reply (or one naming another provider), the metering
 *  proxy in lease mode on its OpenRouter route, and broker.ts binding the slot. */
async function chain(served?: string) {
  const dir = fresh('chain');
  const canary = 'fake-openrouter-key-canary-' + randomBytes(16).toString('hex');
  const control = randomBytes(16).toString('hex');
  const seen: Array<{ path: string; cred: string; body: string }> = [];
  let k = 0;
  const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const body = req.method === 'POST' ? await req.text() : '';
    const path = new URL(req.url).pathname;
    seen.push({ path, cred: (req.headers.get('authorization') ?? '').replace(/^Bearer /, ''), body });
    if (served) return Response.json(chatBody(JSON.parse(body), served));
    return reply(path, body ? JSON.parse(body) : {}, ++k);
  } });
  const lease = BudgetRun.openLease({ runId: 'deepseek-chain-' + n + ':s1', leaseUsd: 20, ledgerPath: join(dir, 'ledger.sqlite') });
  const usageLog = join(dir, 'usage.ndjson');
  const proxy = new MeteringProxy({ controlToken: control, upstream: { openrouter: 'http://127.0.0.1:' + upstream.port + '/openrouter' },
    policy: { lease, env: { OPENROUTER_API_KEY: canary }, usageLog, maxOutputTokens: 128_000, refuseHostedTools: true, captureRoot: join(dir, 'jobs'), allowModels: [MODEL] } });
  proxy.start();
  const base = 'http://127.0.0.1:' + proxy.port;
  const log = join(dir, 'binds.jsonl');
  const broker = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: createBroker({ proxy: base, gateway: base, models: [MODEL], log, controlToken: control, capture: true }) });
  const trial = 'ds__' + randomBytes(3).toString('hex');
  const slot = await (await fetch('http://127.0.0.1:' + broker.port + '/bind', { method: 'POST', body: JSON.stringify({ trial, cell: 'pi-ds', attempt: 1, harness: 'pi', model: MODEL }) })).json() as { token: string; base_url: string };
  const lines = () => readFileSync(usageLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as UsageLine);
  const stop = () => { broker.stop(true); proxy.stop(); upstream.stop(true); };
  return { dir, canary, seen, slot, trial, base, usageLog, log, lines, stop, brokerPort: broker.port, captureFile: join(dir, 'jobs', 'pi-ds__a1', trial, 'proxy-capture', 'proxy-requests.ndjson') };
}

describe('the chain on the OpenRouter route, keyless (broker.ts, the metering proxy, fake-upstream.ts)', () => {
  test('the proxy pins every request to DeepSeek\'s endpoint at the price row, refuses a models array, route, plugins and the :online, :nitro and :floor suffixes, and keeps both keys where they belong', async () => {
    const c = await chain();
    try {
      expect(c.slot.base_url).toBe(c.base + '/' + c.trial + '/openrouter');
      const chat = (body: object, t = c.slot.token, route = '/v1/chat/completions') => fetch(c.slot.base_url + route, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + t }, body: JSON.stringify(body) });
      const tools = [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }];
      const msg = { model: NAME, stream: true, stream_options: { include_usage: true }, reasoning: { effort: 'high' }, max_completion_tokens: 128_000, tools, messages: [{ role: 'user', content: 'hi' }] };
      const rs = await chat(msg);
      const ts = await rs.text();
      expect(rs.status).toBe(200);
      expect(ts).toContain('"provider":"DeepSeek"');
      const call = JSON.parse(ts.split('\n').filter((l) => l.startsWith('data: {')).map((l) => l.slice(6)).find((l) => l.includes('tool_calls'))!).choices[0].delta.tool_calls[0];
      const replayed = { ...msg, stream: false, messages: [...msg.messages, { role: 'assistant', content: '', reasoning: 'thought', tool_calls: [call] }, { role: 'tool', tool_call_id: call.id, content: 'x' }] };
      const rn = await chat(replayed);
      expect(rn.status).toBe(200);
      expect(((await rn.json()) as any).choices[0].message.content).toBe('ok');
      const bare = await chat({ ...replayed, messages: [...msg.messages, { role: 'assistant', content: '', tool_calls: [call] }, { role: 'tool', tool_call_id: call.id, content: 'x' }] });
      expect(bare.status).toBe(400);
      for (const bad of [{ models: [NAME, 'openai/gpt-6.1-sol'] }, { route: 'fallback' }, { plugins: [{ id: 'web' }] }, { model: NAME + ':online' }, { model: NAME + ':nitro' }, { model: NAME + ':floor' }]) {
        const r = await chat({ ...msg, ...bad });
        expect(r.status, JSON.stringify(bad)).toBe(400);
        expect(await r.text()).toContain('HE-PROXY-008');
      }
      expect((await chat({ ...msg, tools: [{ type: 'web_search' }] })).status).toBe(400);
      expect((await chat({ ...msg, model: 'deepseek/deepseek-v4-flash-0731' })).status).toBeGreaterThanOrEqual(400);
      expect((await chat(msg, 'trial-token:' + c.trial + '.' + 'f'.repeat(32))).status).toBe(403);
      expect((await chat({ model: NAME, input: 'hi' }, c.slot.token, '/v1/responses')).status).toBeGreaterThanOrEqual(400);
      await fetch('http://127.0.0.1:' + c.brokerPort + '/unbind-all', { method: 'POST' });
      expect((await chat(msg)).status).toBe(403);
      expect(c.seen.map((s) => s.path)).toEqual(['/openrouter/v1/chat/completions', '/openrouter/v1/chat/completions', '/openrouter/v1/chat/completions']);
      expect(c.seen.every((s) => s.cred === c.canary)).toBe(true);
      expect(c.seen.some((s) => s.body.includes('trial-token:'))).toBe(false);
      const price = CANONICAL_PRICING[MODEL]!;
      for (const s of c.seen) expect(JSON.parse(s.body).provider).toEqual({ only: ['deepseek'], allow_fallbacks: false, max_price: { prompt: price.input, completion: price.output } });
      const cap = readFileSync(c.captureFile, 'utf8');
      expect(JSON.parse(cap.split('\n')[0]!)).toMatchObject({ seq: 0, route: '/v1/chat/completions', body: { model: NAME, reasoning: { effort: 'high' }, max_completion_tokens: 128_000 } });
      for (const text of [cap, ts, readFileSync(c.usageLog, 'utf8'), readFileSync(c.log, 'utf8')]) expect(text).not.toContain(c.canary);
      expect(cap).not.toContain(c.slot.token);
      const forwarded = c.lines().filter((l) => l.outcome === 'forwarded');
      expect(forwarded.map((l) => [l.provider, l.model, l.status, l.served_provider ?? null, l.served_elsewhere ?? false])).toEqual([
        ['openrouter', NAME, 200, 'DeepSeek', false], ['openrouter', NAME, 200, 'DeepSeek', false], ['openrouter', NAME, 400, null, false]]);
      expect(forwarded.slice(0, 2).every((l) => (l.actual_usd ?? 0) > 0)).toBe(true);
      const mine = c.lines().filter((l) => l.key === c.trial);
      expect(effortsSent(mine)).toEqual({ [MODEL]: { reasoning_effort: { high: 3 } } });
      expect(agentLoopEfforts(c.captureFile, MODEL, 'high')).toMatchObject({ requests: 3, matching: 3 });
      expect(reasoningReplay(c.captureFile, MODEL)).toEqual({ requests: 3, replaying: 2, with_reasoning: 1, fields: { reasoning: 1 } });
    } finally {
      c.stop();
    }
  });
  test('an answer from another provider is marked served_elsewhere and makes the trial infra_error (served_elsewhere)', async () => {
    const c = await chain('Chutes');
    try {
      const r = await fetch(c.slot.base_url + '/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + c.slot.token },
        body: JSON.stringify({ model: NAME, reasoning: { effort: 'high' }, messages: [{ role: 'user', content: 'hi' }] }) });
      expect(r.status).toBe(200);
      const lines = c.lines().filter((l) => l.key === c.trial);
      expect(lines.map((l) => [l.served_provider, l.served_elsewhere])).toEqual([['Chutes', true]]);
      const h: HarborTrial = { name: c.trial, dir: c.dir, task: 't', cell: 'pi-ds', attempt: 1, model: 'openrouter/' + NAME, started_at: null, finished_at: null, finished: true, reward: 1, exception: null };
      expect(infraClass(h, true, lines)).toBe('served_elsewhere');
      expect(infraClass({ ...h, finished: false }, true, lines)).toBe('unfinished');
      expect(infraClass(h, true, lines.map((l) => ({ ...l, served_elsewhere: false })))).toBeNull();
    } finally {
      c.stop();
    }
  });
});

/** One real turn of a harness on its rendered Harbor config, through the keyless chain: Harbor's own command line for the
 *  harness (agents.py and Harbor 0.24.0's class), no key in its environment, every non-loopback request sent to a dead
 *  proxy, so nothing leaves the machine. */
async function realTurn(h: string, bin: string) {
  const c = await chain();
  const dir = fresh('real-' + h);
  for (const d of ['ws', 'home', 'pi-agent', 'sessions', 'hermes']) mkdirSync(join(dir, d), { recursive: true });
  const r = rendered(h, c.slot.token, c.slot.base_url);
  const instruction = 'Use a tool once, then say ok.';
  const env: Record<string, string> = { PATH: [dirname(bin), dirname(process.execPath), '/usr/local/bin', '/usr/bin', '/bin'].join(':'), HOME: join(dir, 'home'), NODE_USE_ENV_PROXY: '1',
    HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost', ...r.env };
  let argv: string[];
  if (h === 'pi') {
    writeFileSync(join(dir, 'pi-agent', 'models.json'), JSON.stringify(r.config, null, 2) + '\n');
    env.PI_CODING_AGENT_DIR = join(dir, 'pi-agent');
    argv = [bin, '--print', '--mode', 'json', '--session-dir', join(dir, 'sessions'), '--provider', 'harbor-endpoint', '--model', NAME, '--thinking', r.harbor_kwargs.thinking, instruction];
  } else if (h === 'hermes') {
    writeFileSync(join(dir, 'hermes', 'config.yaml'), JSON.stringify(r.config) + '\n');
    Object.assign(env, { HERMES_HOME: join(dir, 'hermes'), TERMINAL_ENV: 'local' });
    argv = [bin, '--yolo', 'chat', '-q', instruction, '-Q', '--model', NAME, '--provider', r.config.model.provider];
  } else {
    const setup = spawnSync(bin, ['setup', '--baseline', '--workspace', '.'], { cwd: join(dir, 'ws'), env, encoding: 'utf8', timeout: 120_000 });
    if (setup.status !== 0) throw new Error(setup.stdout + setup.stderr);
    const overlay = r.config;
    const deny = overlay.tools.deny as string[];
    const cfg = { agents: { defaults: { workspace: '.', ...overlay.agents.defaults } }, gateway: { mode: 'local' }, models: overlay.models, memory: overlay.memory, tools: { ...overlay.tools, deny: ['message', ...deny, 'group:web'].filter((d, i, a) => a.indexOf(d) === i) } };
    mkdirSync(join(dir, 'home', '.openclaw'), { recursive: true });
    writeFileSync(join(dir, 'home', '.openclaw', 'openclaw.json'), JSON.stringify(cfg, null, 2) + '\n');
    argv = [bin, 'agent', '--local', '--json', '--agent', 'main', '--thinking', r.harbor_kwargs.thinking, '--model', 'openrouter-proxy/' + NAME, '--message', instruction];
  }
  const child = Bun.spawn(argv, { cwd: join(dir, 'ws'), env, stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => child.kill('SIGKILL'), 170_000);
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const exit = await child.exited;
  clearTimeout(timer);
  c.stop();
  const bodies = c.seen.filter((s) => s.body).map((s) => ({ path: s.path, body: JSON.parse(s.body) as Record<string, any> }));
  return { exit, out: out + err, bodies, c, lines: c.lines().filter((l) => l.key === c.trial), settings: r.settings };
}

const REAL: Record<string, string | undefined> = { pi: process.env.HE_TEST_PI_BIN, hermes: process.env.HE_TEST_HERMES_BIN, openclaw: process.env.HE_TEST_OPENCLAW_BIN };
describe('the real harness on its Harbor config (keyless, through the proxy to fake-upstream.ts)', () => {
  for (const h of ROUTED) {
    test.skipIf(!REAL[h])(h + ' sends effort high and the 128,000 cap, passes the tool-call turn\'s reasoning back, and calls nothing else', async () => {
      const r = await realTurn(h, REAL[h]!);
      expect(r.exit, r.out.slice(-3000)).toBe(0);
      expect(r.bodies.every((b) => b.path === '/openrouter/v1/chat/completions' && b.body.model === NAME)).toBe(true);
      const agent = r.bodies.filter((b) => Array.isArray(b.body.tools) && b.body.tools.length > 0);
      expect(agent.length).toBeGreaterThanOrEqual(2);
      for (const { body } of agent) {
        expect(body).toMatchObject({ reasoning: { effort: 'high' }, max_completion_tokens: 128_000, stream: true, stream_options: { include_usage: true } });
        expect(body.provider).toMatchObject({ only: ['deepseek'], allow_fallbacks: false });
        expect(body.messages.some((m: any) => m.role === 'developer')).toBe(false);
      }
      const replay = reasoningReplay(r.c.captureFile, MODEL)!;
      expect(replay.replaying).toBeGreaterThanOrEqual(1);
      expect(replay.with_reasoning).toBe(replay.replaying);
      expect(Object.keys(replay.fields)).toContain(r.settings.reasoning_replay.field);
      expect(r.lines.filter((l) => l.outcome === 'forwarded').every((l) => l.status === 200 && !l.served_elsewhere)).toBe(true);
      expect(r.out).not.toContain(r.c.canary);
      console.log(h + ' observed: ' + JSON.stringify({ requests: r.bodies.length, agent: agent.length, replay, efforts: effortsSent(r.lines), keys: [...new Set(agent.flatMap((b) => Object.keys(b.body)))].sort(),
        other: r.bodies.filter((b) => !(Array.isArray(b.body.tools) && b.body.tools.length)).map((b) => ({ reasoning: b.body.reasoning ?? null, reasoning_effort: b.body.reasoning_effort ?? null, max_completion_tokens: b.body.max_completion_tokens ?? null, max_tokens: b.body.max_tokens ?? null })) }));
    }, 200_000);
  }
});
