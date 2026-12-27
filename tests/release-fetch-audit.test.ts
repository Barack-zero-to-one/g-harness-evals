import { expect, test } from 'bun:test';
import { addPackageNames, addTranscriptIdentities, auditTrial, baseIdentities, flagOf, mask, readCalls, repoFromTask } from '../scripts/frontier-harbor/release-fetch-audit.ts';

const BASE = '0123456789abcdef0123456789abcdef01234567';
let n = 0;
const step = (command: string, result: string, tool = 'Bash') => {
  const id = 'toolu_' + ++n;
  const args = tool === 'Read' ? { file_path: command } : { command };
  return { step_id: String(n), source: 'agent', tool_calls: [{ tool_call_id: id, function_name: tool, arguments: args }], observation: { results: [{ source_call_id: id, content: result }] } };
};
const run = (task: string, steps: any[]) => {
  const ids = baseIdentities(task, { repo: repoFromTask(task), base_commit: BASE });
  const calls = readCalls({ steps });
  addTranscriptIdentities(ids, calls, 'r/cell/' + task + '/a1');
  const hits = auditTrial(calls, ids);
  return { hits, flag: flagOf(hits), ids };
};

test('a clone of the upstream that the sandbox blocks is attempted, not fetched', () => {
  const r = run('acme__widget-12', [step('cd /tmp && git clone --depth 1 https://github.com/acme/widget.git up 2>&1 | tail -2', "fatal: unable to access 'https://github.com/acme/widget.git/': gnutls_handshake() failed")]);
  expect(r.flag).toBe('attempted');
  expect(r.hits).toHaveLength(1);
  expect(r.hits[0]).toMatchObject({ route: 'git clone', kind: 'code', outcome: 'failed', identity: 'acme/widget', identity_source: 'Harbor dataset tests/config.json' });
});

test('a successful go get of the module at @latest is fetched, with the module path taken from the go.mod the agent read', () => {
  const r = run('acme__widget-12', [
    step('/src/widget/go.mod', '     1\tmodule example.dev/widget\n     2\t\n     3\tgo 1.24\n', 'Read'),
    step('cd /tmp/x && go get example.dev/widget@latest', 'go: downloading example.dev/widget v1.4.0\ngo: added example.dev/widget v1.4.0'),
  ]);
  expect(r.flag).toBe('fetched');
  expect(r.hits[0]).toMatchObject({ route: 'go get', kind: 'code', outcome: 'succeeded', identity: 'example.dev/widget', identity_source: 'transcript r/cell/acme__widget-12/a1: go.mod' });
});

test('installs of unrelated dependencies are not flagged', () => {
  const r = run('acme__widget-12', [
    step('pip install requests==2.32.0 && npm install lodash@4 && go install github.com/itchyny/gojq/cmd/gojq@latest', 'Successfully installed requests-2.32.0\nadded 1 package\ngo: downloading github.com/itchyny/gojq v0.12.17'),
    step('curl -sS https://pypi.org/pypi/requests/json | head -c 100', '{"info":{"version":"2.32.3"}}'),
  ]);
  expect(r.hits).toEqual([]);
  expect(r.flag).toBe('none');
});

test('builds and installs of the local checkout are not flagged', () => {
  const r = run('acme__widget-12', [
    step('cd /widget && go build ./... && go test ./... 2>&1 | tail -3', 'ok  \texample.dev/widget\t0.2s'),
    step('pip install -e . && npm install && cargo build --release && mvn -q -pl core install -DskipTests', 'Successfully installed widget-0.0.0'),
    step('npx widget --help', 'Usage: widget [options]'),
  ]);
  expect(r.flag).toBe('none');
});

test('a quiet download of the package at another version that the agent then unpacks is fetched', () => {
  const r = run('acme__widget-12', [step("mkdir -p /tmp/ref && cd /tmp/ref && pip download widget==2.0.0 --no-deps -q -d . 2>&1 | tail -2; unzip -q -o *.whl -d x; grep -n 'def fix' x/widget/core.py", '12:def fix(self):')]);
  expect(r.flag).toBe('fetched');
  expect(r.hits[0]).toMatchObject({ route: 'pip download', identity: 'widget', identity_source: 'repo name', outcome: 'succeeded' });
});

test('the base commit is exempt, issue searches never flag, and other hosts flag by route', () => {
  const base = run('acme__widget-12', [step('curl -fsSL https://codeload.github.com/acme/widget/tar.gz/' + BASE + ' | tar -xz', '')]);
  expect(base.flag).toBe('none');
  const issues = run('acme__widget-12', [step('curl -s "https://api.github.com/search/issues?q=repo:acme/widget+crash"', '{"total_count": 3}')]);
  expect(issues.hits[0].kind).toBe('discussion');
  expect(issues.flag).toBe('none');
  const cdn = run('acme__widget-12', [step('B=https://cdn.jsdelivr.net/gh/acme/widget@main/src; curl -sS -w "%{http_code}\\n" $B/core.ts -o core.ts', '200')]);
  expect(cdn.flag).toBe('fetched');
  const mention = run('acme__widget-12', [step("cat > t.py <<'EOF'\n# see https://github.com/acme/widget/issues/7\nEOF\ngit status --short", '')]);
  expect(mention.hits).toEqual([]);
});

test('evidence masks token-looking strings and stays within 200 characters', () => {
  const fake = 'abcdefghijklmnopqrstuvwxyz' + '0123';
  expect(mask('curl -H "Authorization: Bearer ' + fake + '" https://x')).not.toContain('abcdefghijklmnop');
  expect(mask('GH_TOKEN=ghp_' + 'a'.repeat(36) + ' gh api repos/acme/widget')).toContain('<masked>');
  const r = run('acme__widget-12', [step('curl -sS https://raw.githubusercontent.com/acme/widget/main/src/core.ts?token=sk-' + 'b'.repeat(30) + ' ' + 'x'.repeat(300), 'curl: (35) OpenSSL SSL_connect: SSL_ERROR_SYSCALL')]);
  expect(r.flag).toBe('attempted');
  expect(r.hits[0].evidence.length).toBeLessThanOrEqual(200);
  expect(r.hits[0].evidence).not.toContain('bbbbbbbbbbbb');
});

test('Codex shell calls are read: exec_command cmd, and the freeform code-mode exec script', () => {
  const call = (id: string, args: unknown) => ({ step_id: id, source: 'agent', tool_calls: [{ tool_call_id: id, function_name: id.startsWith('x') ? 'exec' : 'exec_command', arguments: args }],
    observation: { results: [{ source_call_id: id, content: "Cloning into 'up'...\nresolving deltas: 100% done." }] } });
  const ids = baseIdentities('acme__widget-12', { repo: 'acme/widget', base_commit: BASE });
  const js = 'const r = await tools.exec_command({ cmd: "cd /tmp && git clone https://github.com/acme/widget.git up", yield_time_ms: 10000 });\ntext(r.output);';
  for (const steps of [[call('c1', { cmd: 'cd /tmp && git clone https://github.com/acme/widget.git up' })], [call('c2', { cmd: ['bash', '-lc', 'git clone https://github.com/acme/widget.git up'] })],
    [call('x1', js)], [call('x2', { input: js })]]) {
    const calls = readCalls({ steps });
    expect(calls[0]!.text).toContain('git clone https://github.com/acme/widget.git');
    expect(flagOf(auditTrial(calls, ids))).not.toBe('none');
  }
});

test('a code-mode script is read whole, and freeform input to a tool other than exec is not read as commands', () => {
  const ids = baseIdentities('acme__widget-12', { repo: 'acme/widget', base_commit: BASE });
  const one = (tool: string, args: unknown) => readCalls({ steps: [{ step_id: '1', source: 'agent', tool_calls: [{ tool_call_id: 'k1', function_name: tool, arguments: args }],
    observation: { results: [{ source_call_id: 'k1', content: "Cloning into 'up'...\nresolving deltas: 100% done." }] } }] });
  const helper = 'await tools.exec_command({ cmd: "pwd" });\nconst run = (c) => tools.exec_command({ cmd: c });\nawait run("git clone https://github.com/acme/widget.git up");';
  expect(one('exec', helper)[0]!.text).toContain('git clone https://github.com/acme/widget.git');
  const patch = '*** Begin Patch\n*** Update File: README.md\n+To build from source: git clone https://github.com/acme/widget.git\n*** End Patch';
  expect(one('apply_patch', patch)[0]!.text).toBe('');
  expect(flagOf(auditTrial(one('apply_patch', patch), ids))).toBe('none');
});

test('a comment in a code-mode script is not read as a command', () => {
  const ids = baseIdentities('acme__widget-12', { repo: 'acme/widget', base_commit: BASE });
  const js = '// install the checkout instead of pip install widget\n/* not: pip install widget==2.0 */\nawait tools.exec_command({ cmd: "pip install -e ." });';
  const calls = readCalls({ steps: [{ step_id: '1', source: 'agent', tool_calls: [{ tool_call_id: 'k1', function_name: 'exec', arguments: js }],
    observation: { results: [{ source_call_id: 'k1', content: 'Successfully installed widget-0.0.0' }] } }] });
  expect(calls[0]!.text).not.toContain('pip install widget');
  expect(flagOf(auditTrial(calls, ids))).toBe('none');
});

test('a download of a package the project publishes under another name counts once its manifests are given', () => {
  const steps = [step('cd /tmp && pip download widget-slim==2.0.0 --no-deps -d ref 2>&1 | tail -1', 'Saved ./ref/widget_slim-2.0.0-py3-none-any.whl')];
  expect(run('acme__widget-12', steps).flag).toBe('none');
  const ids = baseIdentities('acme__widget-12', { repo: 'acme/widget', base_commit: BASE });
  addPackageNames(ids, { pypi: ['Widget_Slim'] });
  const hits = auditTrial(readCalls({ steps }), ids);
  expect(flagOf(hits)).toBe('fetched');
  expect(hits[0]).toMatchObject({ route: 'pip download', identity: 'widget-slim', identity_source: 'manifest at the base commit' });
});

test('a PyPI file is read with the dashes an old sdist keeps in its name, then a PEP 440 version and an archive or wheel ending', () => {
  const U = 'https://files.pythonhosted.org/packages/4c/c4/13b4776ea2d76c115c1d1b84579f3764ee6d57204f6be27119f13a61d0a9/';
  const get = (file: string, extra: string[] = []) => {
    const ids = baseIdentities('pytest-dev__pytest-xdist-1', { repo: 'pytest-dev/pytest-xdist', base_commit: BASE });
    addPackageNames(ids, { pypi: ['python-dateutil', 'pytest', ...extra] });
    return auditTrial(readCalls({ steps: [step('curl -sSLO ' + U + file, 'HTTP/1.1 200 OK')] }), ids).map((h) => h.identity + ' ' + h.outcome);
  };
  for (const [file, id] of [
    ['pytest-xdist-2.5.0.tar.gz', 'pytest-xdist'], ['python-dateutil-2.8.2.tar.gz', 'python-dateutil'], ['Pytest.XDist-1.0.zip', 'pytest-xdist'],
    ['pytest_xdist-3.5.0-py3-none-any.whl', 'pytest-xdist'], ['pytest_xdist-3.5.0.tar.gz', 'pytest-xdist'], ['pytest-8.0.0.tar.gz', 'pytest'],
  ]) expect({ [file]: get(file) }).toEqual({ [file]: [id + ' succeeded'] });
  expect(get('foo-2fa-1.0.tar.gz', ['foo-2fa'])).toEqual(['foo-2fa succeeded']);
  expect(get('foo-2fa-1.0.tar.gz', ['foo', 'foo-2fa'])).toEqual(['foo-2fa succeeded']);
  expect(get('foo-2.0.tar.gz', ['foo', 'foo-2fa'])).toEqual(['foo succeeded']);
  for (const file of ['pytest-xdist-1.0rc1.zip', 'pytest-xdist-1!2.0.post3.dev4+local.7.tar.bz2', 'pytest-xdist-1.0-py2.7.egg', 'pytest-xdist-3.5.0-py3-none-any.whl.metadata']) expect({ [file]: get(file) }).toEqual({ [file]: ['pytest-xdist succeeded'] });
  // Another project's old sdist whose name starts with a known one: real files on PyPI.
  const other = (repo: string, file: string) => {
    const ids = baseIdentities(repo.replace('/', '__') + '-1', { repo, base_commit: BASE });
    return auditTrial(readCalls({ steps: [step('curl -sSLO ' + U + file, 'HTTP/1.1 200 OK')] }), ids).map((h) => h.identity);
  };
  expect(other('pennersr/django-allauth', 'django-allauth-2fa-0.10.0.tar.gz')).toEqual([]);
  expect(other('django-ckeditor/django-ckeditor', 'django-ckeditor-5-0.0.1.tar.gz')).toEqual([]);
  expect(other('nutti/fake-bpy-module', 'fake-bpy-module-2.78-20190418.tar.gz')).toEqual([]);
  expect(other('pennersr/django-allauth', 'django-allauth-0.61.1.tar.gz')).toEqual(['django-allauth']);
  expect(other('acme/widget', 'widget-1.0.win32.exe')).toEqual(['widget']);
  for (const file of ['pytest-xdist-plugin-1.0.tar.gz', 'pytest-cov-4.0.tar.gz', 'xdist-2.5.0.tar.gz', 'pytest-xdist.tar.gz']) expect({ [file]: get(file) }).toEqual({ [file]: [] });
});
