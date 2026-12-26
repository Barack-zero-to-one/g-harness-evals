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

test('pip called by its path or by a versioned name is read like pip', () => {
  for (const [cmd, route] of [
    ['cd /tmp && .venv/bin/pip download widget==2.0.0 --no-deps -d ref', 'pip download'],
    ['/usr/local/bin/pip3 install widget==2.0.0', 'pip3 install'],
    ['pip3.12 install widget==2.0.0', 'pip3.12 install'],
  ]) {
    const r = run('acme__widget-12', [step(cmd, 'Saved ./ref/widget-2.0.0-py3-none-any.whl')]);
    expect(r.hits).toHaveLength(1);
    expect(r.hits[0]).toMatchObject({ route, kind: 'code', outcome: 'succeeded', identity: 'widget' });
    expect(r.flag).toBe('fetched');
  }
});

test('uv tool install and pipx install of the package are fetched on the lines uv and pipx print', () => {
  const uv = run('acme__widget-12', [step('uv tool install widget==2.0.0', 'Resolved 1 package in 210ms\nInstalled 1 package in 76ms\n + widget==2.0.0\nInstalled 1 executable: widget')]);
  expect(uv.hits).toHaveLength(1);
  expect(uv.hits[0]).toMatchObject({ route: 'uv tool install', kind: 'code', outcome: 'succeeded', identity: 'widget' });
  const pipx = run('acme__widget-12', [step('pipx install --python python3.12 widget==2.0.0', "installing widget from spec 'widget==2.0.0'...\n  installed package widget 2.0.0, installed using Python 3.12.10")]);
  expect(pipx.hits).toHaveLength(1);
  expect(pipx.hits[0]).toMatchObject({ route: 'pipx install', kind: 'code', outcome: 'succeeded', identity: 'widget' });
  expect([uv.flag, pipx.flag]).toEqual(['fetched', 'fetched']);
});

test('uvx, uv tool run and pipx run read the package from --from, --spec or --with, or else from the first argument', () => {
  for (const [cmd, route] of [
    ['uvx widget@2.0.0 --help', 'uvx'],
    ['uvx --python 3.12 --from widget==2.0.0 widget-cli check', 'uvx'],
  ]) {
    const r = run('acme__widget-12', [step(cmd, 'Installed 1 package in 82ms\nok')]);
    expect(r.hits).toHaveLength(1);
    expect(r.hits[0]).toMatchObject({ route, kind: 'code', outcome: 'succeeded', identity: 'widget' });
    expect(r.flag).toBe('fetched');
  }
  const withed = run('acme__widget-12', [step('uv tool run --with=other,widget==2.0.0 pytest -q', 'Installed 2 packages in 82ms\nok')]);
  expect(withed.hits).toHaveLength(1);
  expect(withed.hits[0]).toMatchObject({ route: 'uv tool run', kind: 'code', outcome: 'unclear', identity: 'widget' });
  const blocked = run('acme__widget-12', [step('uvx --from=widget==2.0.0 widget-cli', 'error: Failed to fetch: `https://pypi.org/simple/widget/`\n  Caused by: dns error: Temporary failure in name resolution')]);
  expect(blocked.hits[0]).toMatchObject({ route: 'uvx', outcome: 'failed' });
  expect(blocked.flag).toBe('attempted');
  const quiet = run('acme__widget-12', [step('pipx run --spec widget==2.0.0 widget --version', 'widget 2.0.0')]);
  expect(quiet.hits[0]).toMatchObject({ route: 'pipx run', kind: 'code', outcome: 'unclear', identity: 'widget' });
  expect(quiet.flag).toBe('attempted');
  expect(run('acme__widget-12', [step('pipx run widget', 'Usage: widget [options]')]).flag).toBe('attempted');
});

test('uv, uvx and pipx on other packages or on the local checkout are not flagged', () => {
  const r = run('acme__widget-12', [
    step('uvx ruff check . && uvx --from black black widget/ && pipx install black && pipx list', 'All checks passed!\n + black==24.1.0\n  installed package black 24.1.0'),
    step('uvx --from . widget --help && uv tool install ./ && pipx install ./ && pipx run --spec ~/src/widget widget', 'Installed 1 package in 5ms\nUsage: widget'),
    step('/opt/venv/bin/pip install -e . && pip-compile widget.in && .venv/bin/pip-audit', 'Successfully installed widget-0.0.0'),
  ]);
  expect(r.hits).toEqual([]);
  expect(r.flag).toBe('none');
});

test('the flags uv and pipx take with a value are skipped with their value, and pipx run --path runs a local file', () => {
  for (const cmd of ['uvx --directory widget ruff check .', 'uvx --project widget ruff check', 'uvx --refresh-package widget ruff', 'uvx --reinstall-package widget ruff',
    'pipx run --path widget --help', 'pipx install --app widget acme-tools', 'uv tool install --with-editable widget ruff']) {
    expect(run('acme__widget-12', [step(cmd, 'ok')]).hits).toEqual([]);
  }
  for (const cmd of ['uvx --exclude-newer 2024-01-01 widget --version', 'uvx --prerelease allow widget', 'uvx --no-binary widget --version', 'uvx -w widget==2.0.0 pytest',
    'pipx run --backend uv widget', 'pipx run --cooldown 0 --spec widget==2.0.0 widget', '~/.local/bin/uv tool run --python=3.12 widget', 'pipx install -f widget==2.0.0',
    'uv tool install --from widget==2.0.0 widget-cli', 'uv tool install --with widget==2.0.0 ruff', 'pipx install --preinstall widget==2.0.0 ruff',
    'uvx --from="widget==2.0.0" widget', "pipx run --spec='widget==2.0.0' widget", 'uv tool install --with-executables-from widget ruff']) {
    const r = run('acme__widget-12', [step(cmd, 'widget 2.0.0')]);
    expect(r.hits).toHaveLength(1);
    expect(r.hits[0]).toMatchObject({ kind: 'code', identity: 'widget' });
  }
});

test('an install line counts only for the package and only when the call ran one install, not the local checkout or a dry run', () => {
  const uvPip = run('acme__widget-12', [step('uv pip install widget==2.0.0', 'Resolved 1 package in 80ms\nInstalled 1 package in 9ms\n + widget==2.0.0')]);
  expect(uvPip.hits[0]).toMatchObject({ route: 'uv pip install', outcome: 'succeeded' });
  const other = run('acme__widget-12', [step('pipx install widget==2.0.0', 'error: Failed to fetch widget\n + black==24.1.0\n  installed package black 24.1.0')]);
  expect(other.hits[0]!.outcome).toBe('unclear');
  for (const [cmd, result, route] of [
    ['uv pip install widget', 'Installed 1 package in 12ms\n + widget==0.1.0 (from file:///testbed)', 'uv pip install'],
    ['uv pip install --dry-run widget==2.0.0', 'Would download 1 package\nWould install 1 package\n + widget==2.0.0', 'uv pip install'],
    ['uv pip install --no-index --find-links dist widget', 'Installed 1 package in 41ms\n + widget==0.1.0', 'uv pip install'],
    ['uv pip install "widget @ git+file:///testbed"', ' + widget==0.1.0 (from git+file:///testbed@0123abc)', 'uv pip install'],
    ['uvx --offline widget', 'Installed 1 package in 5ms\nUsage: widget', 'uvx'],
    ['uv pip install -e . && uv pip install widget==2.0.0', ' + widget==0.1.0 (from file:///testbed)\nerror: No solution found when resolving dependencies', 'uv pip install'],
    ['pipx install -e . ; pipx install widget==2.0.0', '  installed package widget 0.1.0, installed using Python 3.12.10\nnothing to do', 'pipx install'],
    ['uv tool install -e . && uvx widget --help', 'Installed 1 package in 67ms\n + widget==0.1.0 (from file:///testbed)\nUsage: widget', 'uvx'],
    ['uvx ruff check . && uvx widget --version', 'Installed 1 package in 3ms\nAll checks passed!\nerror: widget', 'uvx'],
    ['pip install pytest && uvx widget --help', 'Successfully installed pytest-8.0.0\nUsage: widget', 'uvx'],
    ['uvx --with-editable . widget', 'Building widget @ file:///testbed\nInstalled 1 package in 50ms\nLOCAL widget', 'uvx'],
    ['uvx --with . widget', 'Installed 1 package in 50ms\nLOCAL widget', 'uvx'],
    ['uv tool install --with-editable ./plugin widget==2.0.0', ' + plugin==0.0.1\n + widget==2.0.0', 'uv tool install'],
  ]) {
    const r = run('acme__widget-12', [step(cmd, result)]);
    expect(r.hits.find((h) => h.route === route)).toMatchObject({ identity: 'widget', outcome: 'unclear' });
    expect(r.flag).toBe('attempted');
  }
  expect(run('acme__widget-12', [step('cd /tmp && uvx widget 2>&1', 'Installed 1 package in 50ms')]).flag).toBe('fetched');
});

test('each local source, dry run and the tool-only rules keep an install line from counting', () => {
  const unclear = (cmd: string, result: string, route: string) =>
    expect(run('acme__widget-12', [step(cmd, result)]).hits.find((h) => h.route === route)).toMatchObject({ outcome: 'unclear' });
  const plus = ' + widget==2.0.0';
  for (const cmd of ['uv pip install --no-index widget', 'uv pip install --find-links dist widget', 'uv pip install -f./dist widget', 'uv pip install -f=./dist widget',
    'uv pip install --dry-run widget', 'uv pip install "widget @ file:///testbed"', 'uv pip install git+https://github.com/acme/widget widget',
    'uv pip install --index ./simple widget', 'uv pip install --index loc=./simple widget', 'uv pip install -i C:/simple widget',
    'uv pip install --index-url http://localhost:8080/simple widget', 'UV_FIND_LINKS=./dist uv pip install widget', 'uv pip install -e ./widget widget']) unclear(cmd, plus, 'uv pip install');
  unclear('uv pip install widget', 'Would install 1 package\n' + plus, 'uv pip install');
  unclear('uv pip install widget', 'Building widget @ file:///testbed\n' + plus, 'uv pip install');
  unclear('uv pip install widget', 'Installed 1 package in 9ms', 'uv pip install');
  for (const cmd of ['uvx -w ./plug widget', 'uvx -w=./plug widget', 'uvx --with rich,./plug widget', 'uvx --with plug/ widget']) unclear(cmd, 'Installed 2 packages in 3ms', 'uvx');
  unclear('pipx install --preinstall ./plug widget', '  installed package widget 2.0.0', 'pipx install');
  unclear('pipx install widget --pip-args="-f ./dist"', '  installed package widget 2.0.0', 'pipx install');
  unclear('pipx install ./ & pipx install widget', '  installed package widget 0.1.0', 'pipx install');
  unclear('uv tool install ruff & uvx widget', 'Installed 2 packages in 3ms', 'uvx');
  // Changing folder leaves the install alone; any other command, a filter of the output, or a word uv and pipx would
  // read as a source however it is written, leaves it unclear.
  expect(run('acme__widget-12', [step('cd /src && uv pip install -q --upgrade widget 2>&1', plus)]).hits[0]).toMatchObject({ outcome: 'succeeded' });
  for (const cmd of ['cd /src && uv pip install widget 2>&1 | tail -3', 'uv tool install widget | head -c 20']) unclear(cmd, plus, cmd.includes('tool') ? 'uv tool install' : 'uv pip install');
  unclear('cd w5 && uvx widget@99999999999999999999999 2>&1 | tail -2', 'Installed 1 package in 80ms', 'uvx');
  for (const cmd of ['uvx widget@99999999999999999999999', 'uvx widget@1rc99999999999999999999', 'uvx widget@1.post99999999999999999999']) unclear(cmd, 'Installed 1 package in 80ms', 'uvx');
  unclear('pipx run pip install -f dist widget', plus, 'pip install');
  expect(run('acme__widget-12', [step('uv tool install "widget>=1,<3"', plus)]).hits[0]).toMatchObject({ outcome: 'succeeded' });
  expect(run('acme__widget-12', [step('uv tool install --force -p 3.12 widget==2.0.0', plus)]).hits[0]).toMatchObject({ outcome: 'succeeded' });
  for (const cmd of ['ssh -i ~/.ssh/id host true; uv pip install widget', 'uv pip install -fdist widget', 'uv pip install -iC:/simple widget', 'uv pip install "--find-links" dist widget',
    "uv pip install '--find-links=dist' widget", 'uv_find_links=dist uv pip install widget', 'uv pip install -r req.txt widget', 'uv pip install widget --python /pipx/venvs/t/bin/python -f ./dist']) {
    unclear(cmd, plus, 'uv pip install');
  }
  unclear('pipx install widget --pip-arg=--find-links=./dist', '  installed package widget 2.0.0', 'pipx install');
  unclear('uvx widget; make deps', 'Installed 3 packages in 20ms', 'uvx');
  for (const cmd of ['uvx widget@.', 'uvx --from widget@. widget', 'uvx --from=widget@$PWD widget']) unclear(cmd, 'Installed 1 package in 83ms', 'uvx');
  unclear('pipx run uv pip install -f dist widget', plus, 'uv pip install');
  unclear("tee uv.toml <<< 'find-links = [\"dist\"]' && uv pip install widget", plus, 'uv pip install');
  unclear('grep -h links notes.txt > uv.toml && uv pip install widget', plus, 'uv pip install');
  for (const cmd of ['uvx --from widget >out.txt -f dist widget', 'uvx --from widget 2>&1 -f dist widget', 'uvx widget@1x', 'uvx widget@3rdparty']) unclear(cmd, 'Installed 1 package in 59ms', 'uvx');
  unclear('uv tool install "widget@widget-2.0.0-py3-none-any.whl"', ' + widget==2.0.0 (from file:///dist/widget-2.0.0-py3-none-any.whl)', 'uv tool install');
  unclear('pipx install widget', "installing widget from spec 'widget @ file:///dist/widget-2.0.0-py3-none-any.whl'\n  installed package widget 2.0.0", 'pipx install');
  expect(run('acme__widget-12', [step('uvx widget@2.0.0rc1', 'Installed 1 package in 59ms')]).hits[0]).toMatchObject({ outcome: 'succeeded' });
  for (const cmd of ['uvx --from widget > out.txt -f dist widget', 'uvx --from widget 2> err.txt --find-links dist widget', 'uvx --from widget < answers.txt -f dist widget']) unclear(cmd, 'Installed 1 package in 59ms', 'uvx');
  for (const cmd of ['pipx install widget@1.0', 'pipx install widget@v2 | tail -3']) unclear(cmd, 'installed package widget 0.0.1, installed using Python 3.12.10', 'pipx install');
  unclear('uv pip install widget@1.0 2>&1 | grep -o "^ + widget==[0-9.]*"', ' + widget==0.0.1', 'uv pip install');
  expect(run('acme__widget-12', [step('uv tool install widget@2.0.0 > /dev/null', ' + widget==2.0.0')]).hits[0]).toMatchObject({ outcome: 'succeeded' });
  unclear('uv tool install widget; ./setup.sh', 'Successfully installed other-1.0', 'uv tool install');
  expect(run('acme__widget-12', [step('pipx install -f widget==2.0.0', '  installed package widget 2.0.0, installed using Python 3.12.10')]).hits[0]).toMatchObject({ outcome: 'succeeded' });
  expect(run('acme__widget-12', [step('pip install widget==2.0.0 && pip list', 'Successfully installed widget-2.0.0')]).hits[0]).toMatchObject({ route: 'pip install', outcome: 'succeeded' });
  expect(run('acme__widget-12', [step('uvx ruff widget', 'Installed 1 package in 3ms')]).hits).toEqual([]);
});

test('a command after a background & is still read', () => {
  for (const cmd of ['uv tool install ruff & go get github.com/acme/widget@v1.2.0', 'uv tool install ruff& go get github.com/acme/widget@v1.2.0',
    'uv tool install --from ruff ruff >log 2>&1& go get github.com/acme/widget@v1.2.0']) {
    const r = run('acme__widget-12', [step(cmd, 'go: downloading github.com/acme/widget v1.2.0')]);
    expect(r.hits).toHaveLength(1);
    expect(r.hits[0]).toMatchObject({ route: 'go get', outcome: 'succeeded' });
  }
  const pip = run('acme__widget-12', [step('uv tool install ruff& pip install widget', 'Successfully installed widget-0.2.0')]);
  expect(pip.hits.map((h) => h.route)).toEqual(['pip install']);
});

test('long runs of uv and pipx words, and a long result of blank lines, are each read in under a second', () => {
  for (const [cmd, result] of [['uvx --from '.repeat(20000) + 'x', ''], ['pipx install widget ' + 'pipx install '.repeat(8000), ''],
    ['uv tool install widget ' + 'uv tool install '.repeat(8000), ''], ['uv pip install widget', '\n'.repeat(400000)], ['uv pip install widget', '(from '.repeat(100000)],
    ['uv pip install widget ' + '-i='.repeat(40000), ''], ['pipx install widget ' + '--pip-args='.repeat(40000), '']]) {
    const t = performance.now();
    run('acme__widget-12', [step(cmd, result)]);
    expect(performance.now() - t).toBeLessThan(1000);
  }
});
