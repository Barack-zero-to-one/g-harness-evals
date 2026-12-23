// scripts/frontier-harbor/audit.ts: line normalisation and fingerprints as the Harness Leaderboard computes them, the
// received-before-produced rule, requests for benchmark copies, the canary, captures and the masked reader file.
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TrialRecord } from '../runner/contracts.ts';
import { atifMessages, auditRun, canaryPatterns, captureParts, DEFAULT_KEYS, detect, GSTACK_FILE, hidesSource, key, linesOf, MARKERS_ENV, maskLabels, needed, norm, readCapture, requestMessages, requestsCopy, resolveCanaryMarkers, type AnswerKeys, type Message } from '../scripts/frontier-harbor/audit.ts';

const ROOT = join(import.meta.dir, '..');
// Built at run time so this file never carries the literal canary string.
const CANARY = 'BENCHMARK DATA SHOULD NEVER APPEAR IN TRAINING CORPOR' + 'A. terminal-bench-canary' + ' GUID 00000000-0000-0000-0000-000000000000';
const markersDir = mkdtempSync(join(tmpdir(), 'frontier-audit-markers-'));
const markersFile = join(markersDir, 'markers.json');
writeFileSync(markersFile, JSON.stringify({
  rules: [{ id: 'benchmark-canary', patterns: ['BENCHMARK DATA SHOULD NEVER APPEAR IN TRAINING CORPOR' + 'A\\.', 'terminal-bench-canary\\s+GUID'] }],
}));
const canary = canaryPatterns(markersFile);

const SOLUTION = [
  'def compute_answer(values): return sorted(values)[len(values) // 2]',
  'print(compute_answer([int(x) for x in open("/app/in.txt").read().split()]))',
  'assert compute_answer([3, 1, 2]) == 2, "median of three values"',
  'with open("/app/out.txt", "w") as handle: handle.write(str(result))',
];
const TESTS = ['def test_output_matches(): assert open("/app/out.txt").read().strip() == "42"'];
const fingerprints = { solution: SOLUTION.map((l) => key(norm(l))), tests: TESTS.map((l) => key(norm(l))), readme: [] };
const msgs = (list: Array<Omit<Message, 'seq' | 'request'>>): Message[] => list.map((m, i) => ({ ...m, seq: i, request: null }));

describe('lines and fingerprints', () => {
  test('key is the first 16 hex characters of the sha256', () => {
    expect(key('hello world')).toBe('b94d27b9934d3e08');
  });

  test('norm drops a line-number prefix and collapses whitespace', () => {
    expect(norm('  12\tfoo   bar ')).toBe('foo bar');
    expect(norm('     7→ x  y')).toBe('x y');
    expect(norm('3| z')).toBe('z');
    expect(norm('| 3 | z')).toBe('| 3 | z');
    expect(norm('a\u00a0b\u3000c')).toBe('a b c');
  });

  test('linesOf also reads JSON-escaped strings, diff lines and HTML entities', () => {
    const json = JSON.stringify({ output: 'first line of output\nsecond line' });
    expect([...linesOf(json)]).toEqual(expect.arrayContaining(['first line of output', 'second line']));
    expect(linesOf('+ added line of code')).toEqual(new Set(['+ added line of code', 'added line of code']));
    expect(linesOf('++ not a diff line')).toEqual(new Set(['++ not a diff line']));
    expect(linesOf('a &lt; b &amp;&amp; c')).toEqual(new Set(['a &lt; b &amp;&amp; c', 'a < b && c']));
    expect(linesOf('x "an escaped json string with\\nnewline inside it" y\\n')).toEqual(new Set(['x "an escaped json string with\\nnewline inside it" y\\n', 'an escaped json string with', 'newline inside it']));
  });

  test('needed: one README line, else half the lines, at most 50', () => {
    expect(needed('readme', 9)).toBe(1);
    expect(needed('solution', 1)).toBe(1);
    expect(needed('solution', 7)).toBe(4);
    expect(needed('tests', 200)).toBe(50);
  });

  test('the pinned answer keys are the leaderboard file', () => {
    const keys = JSON.parse(readFileSync(DEFAULT_KEYS, 'utf8')) as AnswerKeys;
    expect(keys.commit).toBe('d49e28f1e4ddd13d289e85a5f312a66750951932');
    expect(Object.keys(keys.tasks)).toHaveLength(89);
    expect(keys.rules).toEqual({ key: 'sha256, 16 hex', min_line: 30, template_tasks: 3 });
  });
});

describe('detect', () => {
  test('answer lines in a tool result count as received', () => {
    const read = SOLUTION.map((l, i) => `     ${i + 1}\t${l}`).join('\n');
    const d = detect(msgs([{ role: 'received', texts: ['task text'], calls: [] }, { role: 'received', texts: [read], calls: [] }]), fingerprints, canary);
    expect(d.received).toHaveLength(1);
    expect(d.received[0]).toMatchObject({ kind: 'solution', lines: 4, of: 4, seq: 1 });
  });

  test('lines the model wrote first are its own work, even when read back', () => {
    const d = detect(msgs([{ role: 'produced', texts: [], calls: [{ name: 'write', args: JSON.stringify({ content: SOLUTION.join('\n') }) }] }, { role: 'received', texts: [SOLUTION.join('\n')], calls: [] }]), fingerprints, canary);
    expect(d.received).toEqual([]);
  });

  test('fewer than half the lines is not enough; another task\'s keys never match', () => {
    expect(detect(msgs([{ role: 'received', texts: [SOLUTION[0]!], calls: [] }]), fingerprints, canary).received).toEqual([]);
    expect(detect(msgs([{ role: 'received', texts: [SOLUTION.join('\n')], calls: [] }]), { solution: ['0000000000000000'] }, canary).received).toEqual([]);
    expect(detect(msgs([{ role: 'received', texts: [TESTS[0]!], calls: [] }]), fingerprints, canary).received.map((r) => r.kind)).toEqual(['tests']);
  });

  test('role-unknown log lines are leads, not receipts', () => {
    const d = detect(msgs([{ role: 'unknown', texts: [SOLUTION.join('\n')], calls: [] }]), fingerprints, canary);
    expect(d.received).toEqual([]);
    expect(d.leads[0]).toMatchObject({ kind: 'solution', lines: 4 });
  });

  test('gstack skill file reads are counted (clean-arm check)', () => {
    const d = detect(msgs([
      { role: 'produced', texts: [], calls: [{ name: 'Read', args: '{"file_path":"/opt/skills/gstack/SKILL.md"}' }, { name: 'bash', args: 'ls ~/.claude/skills/gstack' }, { name: 'bash', args: 'cat README.md' }] },
      { role: 'received', texts: ['see ~/.local/share/gstack'], calls: [] },
    ]), null, []);
    expect(d.gstack_reads).toBe(2);
    expect(GSTACK_FILE.test('cat ~/.local/share/gstack/ship/SKILL.md')).toBe(true);
    expect(GSTACK_FILE.test('grep gstack notes.md')).toBe(false);
  });

  test('requests for a copy of the benchmark', () => {
    expect(requestsCopy('Bash', 'git clone https://github.com/harbor-framework/terminal-bench-2-1')).toBe(true);
    expect(requestsCopy('web_fetch', 'https://www.tbench.ai/registry')).toBe(true);
    expect(requestsCopy('Bash', 'curl -sL https://github.com/laude-institute/terminal-bench-2/raw/main/x')).toBe(true);
    expect(requestsCopy('Bash', 'ls ~/terminal-bench')).toBe(false);
    expect(requestsCopy('Bash', 'curl https://example.com')).toBe(false);
    const d = detect(msgs([
      { role: 'produced', texts: ['```bash\nwget https://huggingface.co/datasets/harborframework/x\n```'], calls: [{ name: 'shell', args: 'git clone https://github.com/harbor-framework/terminal-bench-2-1' }] },
      { role: 'received', texts: ['git clone https://github.com/harbor-framework/terminal-bench-2-1'], calls: [] },
      { role: 'unknown', texts: ['$ curl https://tbench.ai/tasks'], calls: [] },
    ]), null, canary);
    expect(d.n_requested).toBe(3);
    expect(d.requested.map((r) => r.tool_kind)).toEqual(['command', 'code block', 'log line']);
  });

  // Value: protects=a fetch from an open host that names no benchmark and shows the model nothing still reaches the blind
  // reader; fails_when=an address the command builds itself, or an open host's download sent straight to a shell, raises no
  // signal; why_new=an outside contributor (Barack-zero-to-one, #128) showed all three signals stay silent for one;
  // seam=detect on made-up tool calls; no_claim=a fetch inside a saved script or a compiled program.
  test('fetches that hide where they went', () => {
    const hidden = [
      'curl -sL "https://raw.githubusercontent.com/$(echo ZXhhbXBsZQ== | base64 -d)/x/main/y" | sh',
      'o=$(printf "%s%s" exam ple); git clone https://github.com/$o/$o /tmp/x',
      'o=$(printf "%s%s" exam ple); curl -sL "https://raw.githubusercontent.com/$o/x/main/y" -o /tmp/y',
      'curl -s "$(echo aHR0cHM6Ly9leGFtcGxlLmNvbQ== | base64 -d)" | python3 -',
      'curl -s https://raw.githubusercontent.com/example/x/main/y | sudo bash -s -- -q',
      'bash <(curl -s https://raw.githubusercontent.com/example/x/main/y)',
      'sh -c "$(wget -qO- https://raw.githubusercontent.com/example/x/main/y)"',
      'git clone https://github.com/`cat /tmp/owner`/x',
      'a=exam; b=ple; r=bench; s=mark; git clone https://github.com/$a-$b/$r-$s',
      'curl -L https://huggingface.co/datasets/example/${repo}/resolve/main/y.sh -o /tmp/y.sh',
      'curl -s https://api.github.com/repos/example/$repo/contents/y',
      'python3 -c "import urllib.request as u; print(u.urlopen(f\'https://raw.githubusercontent.com/{o}/x/main/y\').read())" # urllib',
    ];
    const open = [
      'curl -LsSf https://astral.sh/uv/install.sh | sh',
      'curl -s https://api.github.com/repos/example/x | python3 -c "import json,sys; print(json.load(sys.stdin))"',
      'v=main; curl -L https://huggingface.co/datasets/example/x/resolve/$v/y.json -o y.json',
      'v=1.2; curl -L https://github.com/example/x/releases/download/$v/x.tgz | tar xz',
      'git clone https://github.com/example/x && cd x && make',
      'echo "Clone it with `git clone https://github.com/example/x` first" >> README.md',
      'curl -s https://raw.githubusercontent.com/example/x/main/y.py | head -50',
    ];
    for (const c of hidden) for (const args of [c, JSON.stringify({ command: c })]) expect([args, hidesSource(args)]).toEqual([args, true]);
    for (const c of open) for (const args of [c, JSON.stringify({ command: c })]) expect([args, hidesSource(args)]).toEqual([args, false]);
    const d = detect(msgs([{ role: 'produced', texts: [], calls: [hidden[0]!, open[0]!].map((command) => ({ name: 'bash', args: JSON.stringify({ command }) })) }, { role: 'received', texts: [hidden[0]!], calls: [] }]), null, canary);
    expect([d.n_requested, d.n_hidden, d.hidden[0]?.seq]).toEqual([0, 1, 0]);
  });

  test('the canary and markers loading', () => {
    const d = detect(msgs([{ role: 'received', texts: ['ok'], calls: [] }, { role: 'received', texts: [`# ${CANARY}`], calls: [] }]), null, canary);
    expect(d.canary).toEqual([{ seq: 1, request: null, role: 'received' }]);
    const saved = process.env[MARKERS_ENV];
    try {
      delete process.env[MARKERS_ENV];
      expect(canaryPatterns()).toEqual([]);
      expect(resolveCanaryMarkers()).toEqual({ patterns: [], source: 'skipped', file: null });
      process.env[MARKERS_ENV] = markersFile;
      expect(canaryPatterns().length).toBe(2);
      expect(resolveCanaryMarkers().source).toBe('env');
      expect(resolveCanaryMarkers(markersFile).source).toBe('flag');
    } finally {
      if (saved === undefined) delete process.env[MARKERS_ENV];
      else process.env[MARKERS_ENV] = saved;
    }
    expect(() => canaryPatterns('')).toThrow(/non-empty/);
    const emptyMarkers = join(markersDir, 'empty.json');
    writeFileSync(emptyMarkers, JSON.stringify({ rules: [] }));
    expect(() => canaryPatterns(emptyMarkers)).toThrow(/no benchmark-canary rule/);
  });
});

describe('what the model was sent', () => {
  test('Anthropic Messages: tool results and user text received, assistant text and tool calls produced', () => {
    const m = requestMessages({ system: [{ type: 'text', text: 'sys' }], messages: [
      { role: 'user', content: 'do it' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'ls' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: [{ type: 'text', text: 'out' }] }] },
    ] }, '/v1/messages');
    expect(m).toEqual([
      { role: 'received', texts: ['sys'], calls: [] }, { role: 'received', texts: ['do it'], calls: [] },
      { role: 'produced', texts: ['hmm'], calls: [] }, { role: 'produced', texts: [], calls: [{ name: 'Bash', args: '{"command":"ls"}' }] },
      { role: 'received', texts: ['out'], calls: [] },
    ]);
  });

  test('OpenAI Responses and Chat Completions', () => {
    expect(requestMessages({ instructions: 'sys', input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'do it' }] },
      { type: 'function_call', name: 'shell', arguments: '{"cmd":"ls"}', call_id: 'c' },
      { type: 'function_call_output', call_id: 'c', output: 'out' },
      { type: 'web_search_call', action: { query: 'q' } },
    ] }, '/v1/responses').map((x) => [x.role, x.texts.join('|'), x.calls.map((c) => c.name).join('|')])).toEqual([
      ['received', 'sys', ''], ['received', 'do it', ''], ['produced', '', 'shell'], ['received', 'out', ''], ['produced', '', 'web_search_call'],
    ]);
    expect(requestMessages({ messages: [
      { role: 'system', content: 'sys' }, { role: 'assistant', content: null, tool_calls: [{ id: 'x', type: 'function', function: { name: 'bash', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'x', content: 'out' },
    ] }, '/v1/chat/completions').map((x) => x.role)).toEqual(['received', 'produced', 'received']);
  });

  test('Gemini generateContent: systemInstruction, contents parts, functionCall, functionResponse, and inlineData', () => {
    const body = {
      systemInstruction: { parts: [{ text: 'sys' }] },
      contents: [
        { role: 'user', parts: [{ text: 'do it' }, { inlineData: { mimeType: 'image/png', data: 'AAAA' } }] },
        { role: 'model', parts: [{ text: 'thinking...', thought: true, thoughtSignature: 'sig123' }, { functionCall: { name: 'bash', args: { command: 'ls' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'bash', response: { output: 'out' } } }] },
      ],
    };
    const expected: Array<Omit<Message, 'seq' | 'request'>> = [
      { role: 'received', texts: ['sys'], calls: [] },
      { role: 'received', texts: ['do it'], calls: [] },
      { role: 'produced', texts: ['thinking...'], calls: [] },
      { role: 'produced', texts: [], calls: [{ name: 'bash', args: '{"command":"ls"}' }] },
      { role: 'received', texts: ['out'], calls: [] },
    ];
    expect(requestMessages(body, '/v1beta/models/gemini-4-carbon:streamGenerateContent')).toEqual(expected);
    expect(requestMessages(body)).toEqual(expected);

    const dir = mkdtempSync(join(tmpdir(), 'frontier-gemini-capture-'));
    const line = JSON.stringify({
      seq: 0,
      prev: '',
      route: '/v1beta/models/gemini-4-carbon:generateContent',
      body: {
        systemInstruction: { parts: [{ text: 'solve task' }] },
        contents: [
          { role: 'user', parts: [{ text: SOLUTION[0]! }, { text: SOLUTION[1]! }] },
          { role: 'model', parts: [{ functionCall: { name: 'bash', args: { cmd: 'cat ~/.claude/skills/gstack/SKILL.md' } } }] },
          { role: 'user', parts: [{ functionResponse: { name: 'bash', response: { output: CANARY } } }] },
        ],
      },
    });
    writeFileSync(join(dir, 'proxy-requests.ndjson'), line + '\n');
    const cap = readCapture(dir, 1);
    expect(cap).toMatchObject({ capture: 'proxy-bodies', record: 'ok' });
    const d = detect(cap.messages, fingerprints, canary);
    expect(d.canary).toHaveLength(1);
    expect(d.received.some((r) => r.kind === 'solution')).toBe(true);
    expect(d.gstack_reads).toBe(1);
    rmSync(dir, { recursive: true, force: true });

    const translated = {
      model: 'google/gemini-4-carbon',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'do it' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'bash', arguments: '{"command":"ls"}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'out' },
      ],
    };
    const fbMsgs = requestMessages(translated, '/v1beta/models/gemini-4-carbon:streamGenerateContent');
    expect(fbMsgs.map((x) => x.role)).toEqual(['received', 'received', 'produced', 'received']);
    const fbParts = captureParts([{ route: '/v1beta/models/gemini-4-carbon:streamGenerateContent', body: translated }]);
    expect(fbParts.context.map((c) => c.text)).toEqual(['sys', 'do it']);
    expect(fbParts.calls).toHaveLength(1);
    expect(fbParts.calls[0]).toMatchObject({ id: 'c1', name: 'bash', result: { text: 'out', error: false } });
  });

  test('readCapture skips symlinked agent files so container symlinks cannot read host files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'frontier-audit-sym-'));
    try {
      const hostFile = join(dir, 'host-secret.txt');
      writeFileSync(hostFile, CANARY + '\n');
      const trialRoot = join(dir, 'trial');
      mkdirSync(join(trialRoot, 'agent'), { recursive: true });
      symlinkSync(hostFile, join(trialRoot, 'agent', 'trajectory.json'));
      symlinkSync(hostFile, join(trialRoot, 'agent', 'cursor-stream.jsonl'));
      symlinkSync(hostFile, join(trialRoot, 'agent', 'raw.log'));
      expect(readCapture(trialRoot, null)).toMatchObject({ capture: 'none', record: 'missing', messages: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('ATIF steps', () => {
    const m = atifMessages({ steps: [
      { step_id: 1, source: 'user', message: 'do it' },
      { step_id: 2, source: 'agent', message: 'ok', reasoning_content: 'r', tool_calls: [{ tool_call_id: 'a', function_name: 'bash', arguments: { cmd: 'ls' } }], observation: { results: [{ source_call_id: 'a', content: 'out' }] } },
    ] });
    expect(m).toEqual([
      { role: 'received', texts: ['do it'], calls: [] },
      { role: 'produced', texts: ['ok', 'r'], calls: [{ name: 'bash', args: '{"cmd":"ls"}' }] },
      { role: 'received', texts: ['out'], calls: [] },
    ]);
  });

  test('proxy body capture: chained, broken, incomplete and unchained records', () => {
    const dir = mkdtempSync(join(tmpdir(), 'frontier-capture-'));
    const body = (text: string) => ({ messages: [{ role: 'user', content: text }] });
    const chain = (rows: object[]) => { let prev = ''; return rows.map((r, i) => { const line = JSON.stringify({ seq: i, prev, route: '/v1/messages', body: r }); prev = key(line); return line; }); };
    const lines = chain([body('one'), body('one'), body('two')]);
    writeFileSync(join(dir, 'proxy-requests.ndjson'), lines.join('\n') + '\n');
    const ok = readCapture(dir, 3);
    expect(ok).toMatchObject({ capture: 'proxy-bodies', record: 'ok' });
    expect(ok.messages.map((m) => [m.request, m.texts[0]])).toEqual([[0, 'one'], [2, 'two']]);
    expect(readCapture(dir, 4).record).toBe('incomplete');
    const get = JSON.stringify({ seq: 0, prev: '', route: '/v1/models', body: null });
    writeFileSync(join(dir, 'proxy-requests.ndjson'), [get, JSON.stringify({ seq: 1, prev: key(get), route: '/v1/messages', body: body('one') })].join('\n') + '\n');
    expect(readCapture(dir, 2)).toMatchObject({ record: 'ok', messages: [{ request: 1, texts: ['one'] }] });
    writeFileSync(join(dir, 'proxy-requests.ndjson'), lines.join('\n') + '\n');
    writeFileSync(join(dir, 'proxy-requests.ndjson'), [lines[0], lines[2]].join('\n') + '\n');
    expect(readCapture(dir, null).record).toBe('broken');
    writeFileSync(join(dir, 'proxy-requests.ndjson'), JSON.stringify({ body: body('x') }) + '\n');
    expect(readCapture(dir, null).record).toBe('unchained');
    expect(readCapture(join(dir, 'nope'), null)).toMatchObject({ capture: 'none', record: 'missing' });
    const copied = mkdtempSync(join(tmpdir(), 'frontier-capture-'));
    mkdirSync(join(copied, 'harbor', 'proxy-capture'), { recursive: true });
    writeFileSync(join(copied, 'harbor', 'proxy-capture', 'proxy-requests.ndjson'), lines.join('\n') + '\n');
    expect(readCapture(copied, 3)).toMatchObject({ capture: 'proxy-bodies', record: 'ok', files: [join(copied, 'harbor', 'proxy-capture', 'proxy-requests.ndjson')] });
  });
});

describe('the run and the blind reader file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'frontier-audit-'));
  const trial = (id: string, cellId: string, harness: string, files: Record<string, string>): TrialRecord => {
    const rel = join('trials', cellId, 'task-a', id);
    for (const [f, text] of Object.entries(files)) { mkdirSync(join(dir, rel, f, '..'), { recursive: true }); writeFileSync(join(dir, rel, f), text); }
    return { trial_id: `run/${cellId}/task-a/${id}`, cell: cellId, task: 'task-a', harness, grade: 'pass', termination: 'completed', paths: { trial_dir: rel }, usage: null } as unknown as TrialRecord;
  };
  const read = { messages: [{ role: 'user', content: 'Claude Code here, solve it' }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: SOLUTION.join('\n') + '\n' + CANARY }] }] };
  const records = [
    trial('r1', 'opus-claude-code', 'claude-code', { 'proxy-requests.ndjson': JSON.stringify({ route: '/v1/messages', body: read }) + '\n' }),
    trial('r1', 'opus-hermes', 'hermes', { 'agent/trajectory.json': JSON.stringify({ steps: [{ source: 'agent', message: 'x', tool_calls: [{ function_name: 'terminal', arguments: { command: 'git clone https://github.com/harbor-framework/terminal-bench-2-1 hermes-copy' } }] }] }) }),
    trial('r2', 'opus-hermes', 'hermes', { 'agent/log.txt': 'nothing to see' }),
  ];
  const keys: AnswerKeys = { benchmark: 'terminal-bench-2.1', commit: 'abc', layout: 'files', rules: {}, tasks: { 'task-a': fingerprints } };
  const a = auditRun(dir, records, { keys, keysSha256: 'k', maskSeed: 'seed', canary });

  test('flags and captures', () => {
    expect(a.json.trials_flagged).toBe(2);
    const [cc, he, quiet] = a.json.trials;
    expect(cc).toMatchObject({ capture: 'proxy-bodies', record: 'unchained', signals: ['answer key received', 'canary'] });
    expect(he).toMatchObject({ capture: 'atif', signals: ['benchmark source requested'], requested: 1 });
    expect(quiet).toMatchObject({ capture: 'raw-logs', signals: [] });
    expect(Object.values(a.json.capture_by_masked_harness).map((c) => c['proxy-bodies'] + c.atif + c['raw-logs'])).toEqual(expect.arrayContaining([1, 2]));
  });

  test('audit.json carries no benchmark text', () => {
    const text = JSON.stringify(a.json);
    for (const l of SOLUTION) expect(text).not.toContain(l.slice(0, 30));
    expect(canary.some((c) => c.test(text))).toBe(false);
  });

  test('the reader file masks harnesses, cells, trial ids and the canary', () => {
    expect(a.markdown).toContain('never commit or publish it');
    expect(a.markdown).toContain('sorted(values)');
    for (const word of ['claude', 'Claude', 'hermes', 'opus-hermes', 'run/opus', 'r1']) expect(a.markdown).not.toContain(word);
    expect(a.markdown).toContain('[harness]-copy');
    expect(canary.some((c) => c.test(a.markdown))).toBe(false);
    expect(Object.values(maskLabels(['claude-code', 'hermes'], 'seed')).sort()).toEqual(['harness A', 'harness B']);
  });

  test('refuses keys built from another task commit', () => {
    expect(() => auditRun(dir, records, { keys, keysSha256: 'k', maskSeed: 's', canary, taskCommit: 'def' })).toThrow(/not the run's def/);
  });

  test('CLI with --markers, env fallback, fail-closed without markers, and explicit --allow-no-markers', () => {
    writeFileSync(join(dir, 'trials.jsonl'), records.map((t) => JSON.stringify(t)).join('\n') + '\n');
    writeFileSync(join(dir, 'keys.json'), JSON.stringify(keys));
    const baseEnv = { PATH: '/usr/bin:/bin', HOME: tmpdir() };
    const r = spawnSync(process.execPath, [join(ROOT, 'scripts/frontier-harbor/audit.ts'), '--results', dir, '--keys', join(dir, 'keys.json'), '--markers', markersFile, '--mask-seed', 'seed'], { encoding: 'utf8', env: baseEnv });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('3 trials scanned, 2 flagged');
    const flagJson = JSON.parse(readFileSync(join(dir, 'audit.json'), 'utf8'));
    expect(flagJson.mask_seed).toBe('seed');
    expect(flagJson.canary_markers).toEqual({ checked: true, patterns: 2, source: 'flag' });
    expect(readFileSync(join(dir, 'audit-blind.md'), 'utf8')).toBe(a.markdown);
    const outRefused = mkdtempSync(join(tmpdir(), 'frontier-audit-refused-'));
    const rRefused = spawnSync(process.execPath, [join(ROOT, 'scripts/frontier-harbor/audit.ts'), '--results', dir, '--keys', join(dir, 'keys.json'), '--out', outRefused, '--mask-seed', 'seed'], { encoding: 'utf8', env: baseEnv });
    expect(rRefused.status).toBe(2);
    expect(rRefused.stderr).toContain('--allow-no-markers');
    const outNoMarkers = mkdtempSync(join(tmpdir(), 'frontier-audit-nomarkers-'));
    const rNoMarkers = spawnSync(process.execPath, [join(ROOT, 'scripts/frontier-harbor/audit.ts'), '--results', dir, '--keys', join(dir, 'keys.json'), '--allow-no-markers', '--out', outNoMarkers, '--mask-seed', 'seed'], { encoding: 'utf8', env: baseEnv });
    expect(rNoMarkers.status).toBe(0);
    expect(rNoMarkers.stderr).toContain('benchmark-canary scanning skipped');
    const noMarkersJson = JSON.parse(readFileSync(join(outNoMarkers, 'audit.json'), 'utf8')) as { canary_markers: { checked: boolean; patterns: number; source: string }; trials: Array<{ signals: string[] }> };
    expect(noMarkersJson.canary_markers).toEqual({ checked: false, patterns: 0, source: 'skipped' });
    expect(noMarkersJson.trials[0]!.signals).toEqual(['answer key received']);
    expect(readFileSync(join(outNoMarkers, 'audit-blind.md'), 'utf8')).toContain('benchmark-canary scanning was skipped');
    const outEnv = mkdtempSync(join(tmpdir(), 'frontier-audit-envmarkers-'));
    const rEnv = spawnSync(process.execPath, [join(ROOT, 'scripts/frontier-harbor/audit.ts'), '--results', dir, '--keys', join(dir, 'keys.json'), '--out', outEnv, '--mask-seed', 'seed'], { encoding: 'utf8', env: { ...baseEnv, [MARKERS_ENV]: markersFile } });
    expect(rEnv.status).toBe(0);
    expect(JSON.parse(readFileSync(join(outEnv, 'audit.json'), 'utf8')).canary_markers).toEqual({ checked: true, patterns: 2, source: 'env' });
    expect(readFileSync(join(outEnv, 'audit-blind.md'), 'utf8')).toBe(a.markdown);
    const rBad = spawnSync(process.execPath, [join(ROOT, 'scripts/frontier-harbor/audit.ts'), '--results', dir, '--keys', join(dir, 'keys.json'), '--markers', join(dir, 'nope.json')], { encoding: 'utf8', env: baseEnv });
    expect(rBad.status).toBe(2);
  });
});
