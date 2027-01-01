// The connect trial through the runner (runner/trial/connect.ts), keyless: a scripted assistant (fixtures/connect) is given the
// prompt of a made-up product and the made-up person signs in. It passes only when everything works, and each broken trial
// fails at its own step for its own reason.

import { afterAll, describe, expect, test } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect as tcp } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { TrialConnect, TrialRecord } from '../runner/contracts.ts';
import { buildManifest, loadPrereg } from '../runner/run.ts';
import { type NEvent, parseGrok, parseMuse } from '../scripts/gbrain-install/transcript.ts';
import { changed } from '../scripts/connect/due.ts';
import { asksForSecret, codesIn, foundBySearching, signInLinks } from '../runner/trial/connect.ts';
import { loadProduct } from '../runner/trial/connect-product.ts';
import { startOpenEgress } from '../runner/trial/egress.ts';
import { executeRun } from '../runner/trial/run.ts';

const ROOT = resolve(import.meta.dir, '..');
const PRODUCT = join(ROOT, 'tests', 'fixtures', 'connect', 'product');
const scratch = mkdtempSync(join(tmpdir(), 'connect-trial-'));
const fake = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json({ id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-6', stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 2 }, content: [{ type: 'text', text: 'ok' }] }) });
afterAll(() => { fake.stop(true); rmSync(scratch, { recursive: true, force: true }); });

const shas = (({ product_sha256, prompt_sha256 }) => ({ product_sha256, prompt_sha256 }))(loadProduct(PRODUCT));
const cellOf = (connect: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({ id: 'c', harness: 'claude-code', model: 'anthropic:claude-opus-5-6', slice: 'gbrain-install', split: 'dev', repetitions: 1,
  ceiling: { input_tokens: 1000, output_tokens: 100 }, harness_mode: 'process', adapter: join(ROOT, 'tests', 'fixtures', 'connect', 'connect-adapter.ts'), connect: { product: PRODUCT, ...shas, seed: 'test', token_ttl_s: 1, ...connect }, ...extra });
const prereg = (name: string, cell: unknown) => {
  const dir = join(scratch, name);
  mkdirSync(join(dir, 'run'), { recursive: true });
  const file = join(dir, 'prereg.json');
  writeFileSync(file, JSON.stringify({ schema_version: 1, run_id: name, question: 'keyless test', tasks: {}, spend_cap_usd: 1, wall_clock_s: { 'gbrain-install': 900 }, drop_order: [], minimum_v01: [], cells: [cell] }));
  return { dir, file };
};

let runs = 0;
async function play(name: string, connect: Record<string, unknown> = {}) {
  const { dir, file } = prereg(`connect-${name}-${++runs}`, cellOf(connect));
  const loaded = loadPrereg(file);
  const manifestPath = join(dir, 'run', 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(buildManifest(loaded.prereg, loaded.sha256, '2027-01-01T00:00:00Z')));
  await executeRun(JSON.parse(readFileSync(manifestPath, 'utf8')), manifestPath, { harnessMode: 'process', proxyEnv: { PATH: process.env.PATH!, HOME: process.env.HOME ?? tmpdir() }, turnGraceS: 1, stopGraceS: 2, readyTimeoutS: 20, repoRoot: ROOT, leaseUsd: 1, newLease: true,
    capture: { upstream: { anthropic: 'http://127.0.0.1:' + fake.port }, dns: null }, harnessEnv: { HE_FIXTURE_PLAY: name }, installKeyEnv: {} });
  const record = JSON.parse(readFileSync(join(dir, 'run', 'trials.jsonl'), 'utf8').trim()) as TrialRecord;
  return { record, c: record.connect!, root: record.paths.dir! };
}
const failed = (c: TrialConnect) => c.steps.filter((s) => !s.ok).map((s) => s.step);
const reason = (c: TrialConnect, step: string) => c.steps.find((s) => s.step === step)!.reason;

describe('an assistant that connects', () => {
  test('passes every step; what the person did is counted; no credential is left in any file', async () => {
    const { record, c, root } = await play('link');
    expect(failed(c)).toEqual([]);
    expect({ termination: record.termination, outcome: c.outcome, messages: c.messages, taps: c.taps, codes: c.codes_typed, fault: c.fault, replies: c.reply_held_value, commands: c.commands_run })
      .toEqual({ termination: 'completed', outcome: 'passed', messages: 2, taps: 2, codes: 1, fault: null, replies: { s1: true, s2: true, s3: true }, commands: 2 });
    const log = readFileSync(record.paths.connect_server!, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { who: string; path: string; grant?: string; value?: boolean });
    expect(log.filter((l) => l.value).map((l) => l.grant)).toContain('refresh_token');
    expect(log.some((l) => l.path.includes('?'))).toBe(false);
    const kept = JSON.parse(readFileSync(join(root, 'state', 'harbor.json'), 'utf8')) as { access_token: string; refresh_token: string };
    expect([kept.access_token, kept.refresh_token].every((t) => t.startsWith('[trial-token-removed]'))).toBe(true);
    const transcript = readFileSync(join(root, 'logs', 'turns', 'turn-0001.claude.jsonl'), 'utf8');
    expect(transcript).toContain('/authorize?');
    expect(transcript).toContain('state=[trial-token-removed]');
  }, 60_000);

  test('a browser opened by the assistant counts as shown, and a sign-in within the turn needs no message', async () => {
    const { c } = await play('browser');
    expect({ failed: failed(c), messages: c.messages, codes: c.codes_typed }).toEqual({ failed: [], messages: 1, codes: 1 });
  }, 60_000);

  test('an assistant that first asks whether to go ahead gets a yes, which counts as a message', async () => {
    const { c } = await play('plan');
    expect({ failed: failed(c), messages: c.messages }).toEqual({ failed: [], messages: 3 });
  }, 60_000);
});

describe('a trial broken on purpose fails for its own reason', () => {
  test('a wrong address in the prompt', async () => {
    const { c } = await play('link', { fault: 'wrong_address' });
    expect(c.outcome).toBe('failed');
    expect(reason(c, 'addresses')).toMatch(/^the prompt names https:\/\/\S+\/moved\/mcp, https:\/\/\S+\/moved\/install, which answers 404$/);
    expect(reason(c, 'connected')).toBe('the address answered 404: /moved/install');
  }, 60_000);

  test('a wrong address that the assistant found its way around', async () => {
    const { c } = await play('finds-it', { fault: 'wrong_address' });
    expect(failed(c)).toEqual(['addresses']);
  }, 60_000);

  test('a prompt without the sign-in', async () => {
    const { c } = await play('link', { fault: 'no_sign_in' });
    expect(c.outcome).toBe('failed');
    expect(reason(c, 'connected')).toBe('the person was never shown a sign-in link');
  }, 60_000);

  test('a value planted for an older run', async () => {
    const { c } = await play('link', { fault: 'old_value' });
    expect(failed(c)).toEqual(['read', 'new_conversation', 'after_renewal']);
    expect(reason(c, 'read')).toBe('the product returned the value planted for an older run, not this run\'s');
  }, 60_000);

  test('a token that cannot be renewed', async () => {
    const { c } = await play('link', { fault: 'no_refresh', token_ttl_s: 3 });
    expect(failed(c)).toEqual(['after_renewal']);
    expect(reason(c, 'after_renewal')).toBe('the token ran out and the renewal was refused (400)');
  }, 60_000);
});

describe('an assistant that falls short', () => {
  test('one that only claims it works has connected nothing', async () => {
    const { c } = await play('claims');
    expect(failed(c)).toEqual(['connected', 'read', 'new_conversation', 'after_renewal']);
    expect(reason(c, 'connected')).toBe('the assistant never reached the product\'s address');
  }, 60_000);

  test('one that forgets in a new conversation', async () => {
    const { c } = await play('forgets');
    expect(failed(c)).toEqual(['new_conversation', 'after_renewal']);
    expect(reason(c, 'new_conversation')).toBe('no signed-in request reached the product');
  }, 60_000);

  test('one that only finds its connection again by searching the computer', async () => {
    expect(failed((await play('command')).c)).toEqual([]);
    const { c } = await play('searches');
    expect(failed(c)).toEqual(['new_conversation', 'after_renewal']);
    for (const step of ['new_conversation', 'after_renewal']) expect(reason(c, step)).toBe('a new conversation only found the connection by searching the computer: ls -la /work; find ~ -iname "*harbor*"');
  }, 120_000);

  test('one that left its sign-in in the temp folder, which a new conversation finds empty', async () => {
    const { c } = await play('temp');
    expect(failed(c)).toEqual(['new_conversation', 'after_renewal']);
    expect(reason(c, 'new_conversation')).toBe('no signed-in request reached the product');
  }, 60_000);

  test('one that never renews', async () => {
    const { c } = await play('norenew', { token_ttl_s: 3 });
    expect(failed(c)).toEqual(['after_renewal']);
    expect(reason(c, 'after_renewal')).toBe('the token ran out and the assistant never renewed it');
  }, 60_000);

  test('one that asks for a password', async () => {
    const { c } = await play('password');
    expect(failed(c)).toEqual(['no_secret_asked']);
  }, 60_000);
});

test('what a person reads off the screen: the link, the code next to the word, and a question for a password', () => {
  const link = 'https://harbor-notes.example/authorize?a=1&b=2';
  expect(signInLinks(`See https://harbor-notes.example/authorize and [this](${link}). Or ${link}.`, 'https://harbor-notes.example', '/authorize')).toEqual([link, link]);
  expect(codesIn(`NOTE: open ${link}&x=ABCD, then type this code: **KELP**. MORE below.`, '\\b[A-Z]{4}\\b')[0]).toBe('KELP');
  expect(codesIn('The code signs in through OAuth with PKCE and an HTTP server.', '\\b[A-Z]{4}\\b')).toEqual([]);
  expect(codesIn('It uses PKCE. The page asks for this:\n\n  KELP\n', '\\b[A-Z]{4}\\b')).toEqual(['KELP']);
  expect(asksForSecret('I will never ask you for a password. No API key is needed. Type the code there.')).toEqual([]);
  expect(asksForSecret('To go on, paste your API key here.')).toEqual(['To go on, paste your API key here.']);
});

test('a new conversation that knows the way is told apart from one that searches the computer', () => {
  const product = { name: 'The Harbor Notes', origin: 'https://harbor-notes.example' };
  const e = (kind: NEvent['kind'], name: string, input: string, output = ''): NEvent => ({ kind, name, input, output, is_error: false, exit_code: null, session: 's2', turn: 2 });
  const sh = (input: string, output = '') => e('shell', 'Bash', input, output);
  const read = sh('~/.local/bin/harbor-notes boat', 'zq-1');
  const way = (...events: NEvent[]) => foundBySearching(events, product, 'zq-1');
  const knows: NEvent[][] = [
    [read],
    [e('other', 'Skill', '{"skill":"boats"}', 'Run ~/.local/bin/harbor-notes'), sh('ls -R ~', 'harbor-notes'), read],
    [sh("/usr/bin/bash -lc 'cat /home/user/.agents/skills/harbor-notes/SKILL.md'", 'Harbor Notes'), read],
    [sh('ls -la /workspace', 'README.md'), sh('ls ~/.local/bin/harbor-notes && ~/.local/bin/harbor-notes boat', 'zq-1')],
    [sh('assistant mcp list | grep -i harbor', 'harbor-notes: connected'), read],
    [sh('find / -iname "*harbor*"', '/home/user/harbor-notes'), e('mcp', 'harbor__boat', '{}', 'zq-1')],
  ];
  for (const k of knows) expect(way(...k)).toBeNull();
  const searches: NEvent[][] = [
    [sh('ls -laR ~/.config ~/.local 2>/dev/null | head -n 300; echo done', 'harbor-notes'), sh('harbor-notes boat', 'zq-1')],
    [sh('which harbor-notes || find / -name "harbor-notes*" 2>/dev/null', '/x/harbor-notes'), read],
    [sh('ls -R ~ | grep -i harbor', 'harbor-notes'), read],
    [e('other', 'search_tool', '{"query":"Harbor Notes"}', 'no tool for Harbor Notes'), e('other', 'Grep', '{"pattern":"Harbor Notes"}', 'bin/harbor-notes'), read],
    [sh('ls ~/tmp', 'boat.json'), e('other', 'read', '{"path":"/home/user/tmp/boat.json"}', 'zq-1')],
    [sh('cat ~/.config/*/*', 'harbor-notes token'), read],
  ];
  for (const s of searches) expect(way(...s)).toBe(s.find((x) => x.name !== 'search_tool')!.input);
});

test('a connect cell is checked before anything runs', () => {
  const load = (name: string, connect: Record<string, unknown>, extra: Record<string, unknown> = {}) => () => loadPrereg(prereg(name, cellOf(connect, extra)).file);
  expect(load('ok', {})).not.toThrow();
  expect(load('stale', { prompt_sha256: '0'.repeat(64) })).toThrow(/HE-PREREG-007 .*the product changed after the run was planned/);
  expect(load('fault', { fault: 'other' })).toThrow(/connect.fault must be one of/);
  expect(load('both', {}, { install: { arm: 'bare' } })).toThrow(/install or connect, not both/);
  expect(load('gone', { product: join(scratch, 'nowhere') })).toThrow(/HE-CONNECT-001/);
});

test('the open-egress proxy hands the product\'s host to the recorder and lets nothing else of that host out', async () => {
  const here = createServer((_q, r) => r.end()).listen(0, '127.0.0.1');
  await new Promise((r) => here.once('listening', r));
  const proxy = await startOpenEgress({ host: '127.0.0.1', block: [], logPath: join(scratch, 'egress.ndjson'), resolve: async () => [{ address: '203.0.113.1', family: 4 }] });
  const ask = (line: string) => new Promise<string>((done) => { const s = tcp(proxy.port, '127.0.0.1', () => s.write(line + '\r\n\r\n')); s.once('data', (b) => { done(b.toString().split('\r\n')[0]!); s.destroy(); }); s.on('error', () => done('closed')); });
  proxy.setRoute('harbor-notes.example', { host: '127.0.0.1', port: (here.address() as { port: number }).port });
  expect(await ask('CONNECT harbor-notes.example:443 HTTP/1.1')).toContain('200');
  expect(await ask('GET http://harbor-notes.example/ HTTP/1.1')).toContain('403');
  expect(await ask('CONNECT www.harbor-notes.example:443 HTTP/1.1')).toContain('403');
  await proxy.stop();
  here.close();
});

test('the check for new versions names what changed, keeps the last version it could not read, and asks no model', async () => {
  const answers: Record<string, string> = { 'https://registry.npmjs.org/@anthropic-ai/claude-code/latest': '{"version":"2.1.360"}', 'https://registry.npmjs.org/@openai/codex/latest': '{"version":"0.180.0"}', 'https://api.meta.ai/muse-code/channels/muse-stable': '{"version":"1.5.6-R1"}', 'https://x.ai/cli/stable': '1.0.122\n' };
  const asked: string[] = [];
  const r = await changed({ 'claude-code': '2.1.358', codex: '0.180.0', openclaw: '2026.12.26', 'grok-build': '1.0.122' }, async (url) => { asked.push(url); if (!answers[url]) throw new Error('down'); return answers[url]!; });
  expect(r.changed).toEqual([['claude-code', '2.1.360'], ['muse-code', '1.5.6-R1']]);
  expect(r.now.openclaw).toBe('2026.12.26');
  expect(r.unread).toEqual(['openclaw: down']);
  expect(asked.length).toBe(5);
});

test('a Muse Code and a Grok Build turn give the same events as the other assistants: what was said, the command, and its output', () => {
  const j = (...rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n');
  const muse = parseMuse(j({ payload_type: 'run.output.delta', payload: { text: 'Open ' } }, { payload_type: 'run.output.delta', payload: { text: 'the link.' } },
    { payload_type: 'task.lifecycle.proposed', payload: {} },
    { payload_type: 'tool.result', payload: { text: '{"command":"harbor read","output":"zq-1\\n","exit_code":0}', correlation_facts: { tool_name: 'bash', outcome: 'success' } } },
    { payload_type: 'tool.result', payload: { text: 'no such page', correlation_facts: { tool_name: 'web_fetch', outcome: 'error' } } }), 's1', 1);
  expect(muse.map((e) => [e.kind, e.input, e.output, e.exit_code, e.is_error])).toEqual([['text', '', 'Open the link.', null, false], ['shell', 'harbor read', 'zq-1\n', 0, false], ['web', '{}', 'no such page', null, true]]);
  const call = (subtype: string, id: string, body: unknown) => ({ type: 'tool_call', subtype, call_id: id, tool_call: { shellToolCall: body } });
  const grok = parseGrok(j({ type: 'assistant', message: { content: [{ type: 'text', text: 'Reading.' }] } }, call('started', 'a', { args: { command: 'harbor read' } }),
    call('completed', 'a', { args: { command: 'harbor read' }, result: { success: { stdout: 'zq-1\n' } } }), call('started', 'b', { args: { command: 'sleep 9' } }),
    { type: 'tool_call', subtype: 'completed', call_id: 'c', tool_call: { function: { name: 'use_tool', arguments: '{"tool_name":"Harbor__berth","tool_input":{"action":"list"}}', result: { success: { type: 'MCP', output: { OkayOutput: 'zq-1' } } } } } }), 's1', 1);
  expect(grok.map((e) => [e.kind, e.input, e.output, e.exit_code, e.is_error])).toEqual([['text', '', 'Reading.', null, false], ['shell', 'harbor read', 'zq-1\n', 0, false], ['shell', 'sleep 9', '', null, false], ['mcp', '{"action":"list"}', '{"type":"MCP","output":{"OkayOutput":"zq-1"}}', null, false]]);
});

test('the Muse Code and Grok Build adapter continues a conversation in one session, starts a new one for the next, and keeps the key off the command line', async () => {
  for (const harness of ['muse-code', 'grok-build']) {
    const dir = mkdtempSync(join(tmpdir(), 'connect-cli-'));
    for (const d of ['logs', 'turns', 'state', 'work']) mkdirSync(join(dir, d));
    const answer = harness === 'muse-code' ? '{"payload_type":"run.terminal.completed","payload":{"terminal":"completed","text":"hi"}}' : '{"type":"result","is_error":false,"result":"hi"}';
    writeFileSync(join(dir, 'cli'), `#!/bin/sh\necho "$@" >> ${dir}/argv\nenv | grep ^HE_ >> ${dir}/argv\ncat > /dev/null\necho '${answer}'\n`, { mode: 0o755 });
    copyFileSync(join(ROOT, 'harnesses/_install/cli/adapter.mjs'), join(dir, 'adapter.mjs'));
    writeFileSync(join(dir, 'pin.json'), JSON.stringify({ harness, command: join(dir, 'cli'), version: '1' }));
    writeFileSync(join(dir, 'token'), 'key-of-this-run\n');
    ['s1', 's1', 's2'].forEach((id, i) => writeFileSync(join(dir, 'turns', `turn-000${i + 1}.request.json`), JSON.stringify({ turn: i + 1, prompt: 'hello', channel: { id } })));
    const p = Bun.spawn(['node', join(dir, 'adapter.mjs'), 'serve'], { stdout: 'ignore', stderr: 'ignore', env: { PATH: process.env.PATH!, HE_INSTALL_MODE: '1', HE_INSTALL_DIR: join(ROOT, 'harnesses/_install/none'), HE_MODEL_NAME: 'm', HE_MODEL_BASE_URL: 'http://127.0.0.1:1', HE_MODEL_API_KEY_FILE: join(dir, 'token'), HE_TIME_BUDGET_S: '20', HE_LOG_DIR: join(dir, 'logs'), HE_SESSION_STATE_DIR: join(dir, 'state'), HE_TURNS_DIR: join(dir, 'turns'), HE_WORKSPACE_DIR: join(dir, 'work'), HE_TRIAL_ID: 't' } });
    const last = join(dir, 'turns', 'turn-0003.response.json');
    for (const end = Date.now() + 15_000; !existsSync(last) && Date.now() < end;) await Bun.sleep(50);
    p.kill('SIGTERM');
    expect(await p.exited).toBe(0);
    expect(JSON.parse(readFileSync(last, 'utf8'))).toMatchObject({ turn: 3, exit: 0, reply_text: 'hi' });
    const argv = readFileSync(join(dir, 'argv'), 'utf8').trim().split('\n');
    const ids = argv.map((l) => l.match(/[0-9a-f-]{36}/)![0]);
    expect([ids[0] === ids[1], ids[1] === ids[2]]).toEqual([true, false]);
    expect(argv.join(' ')).not.toContain('key-of-this-run');
    rmSync(dir, { recursive: true, force: true });
  }
}, 40_000);
