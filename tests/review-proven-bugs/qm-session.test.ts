// review-proven-bugs H3 (QM) session driver, keyless: the exposure and clean-arm readers (rig/qm-exposure.ts) on fixture
// traces, and the record assembly, exit mapping, cost meters, findings and scripted dry-run model of rig/qm-session.ts.
// The readers test also runs on tests/fixtures/qm-review-smoke/dry-run-session.json, a real QM stored session with two
// subagent launches (internal-task's dry run), and tests/fixtures/review-proven-bugs/ holds this driver's own dry-run traces at
// the crew pin (the told and plain arms; each requests file keeps the first request's system prompt and tool names only).
// The plan test runs the driver's --dry-run --plan on a plain arm, which reads a
// fixture unit and stops before any image, stack or proxy.
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildUnitRepo, toldLine } from '../../harnesses/qm/gstack/review-smoke.ts';
import { audit, bodyLine, exposure, gstackReads, preflight, readers, reviewOpen, sessionCalls, type Evidence, type InstalledEdition } from '../../scripts/review-proven-bugs/rig/qm-exposure.ts';
import { DOCKER_INTERNAL_WRAPPER, INTERNAL_COMPOSE_OVERRIDE } from '../../harnesses/qm/gstack/qm-stack.ts';
import { ARM_ENABLED, EDITION_COMMIT, EDITION_VERSION, armRefusal, editionLabel, exitOf, qmNetwork, fakeAnswer, findingsOf, qmPin, recordOf, resolveQmMain, routeMeters, sandboxNetworkRefusal, turnBodyOf } from '../../scripts/review-proven-bugs/rig/qm-session.ts';
import { armSpec, promptText, sha256 } from '../../scripts/review-proven-bugs/rig/prompt.ts';
import type { HeadView } from '../../scripts/review-proven-bugs/rig/findings.ts';
import { systemOf } from '../../harnesses/qm/gstack/s1-probe.ts';
import type { UsageLine } from '../../runner/proxy/metering-proxy.ts';

const ROOT = resolve(import.meta.dir, '..', '..');
const FENCE = String.fromCharCode(96).repeat(3);
const QM_SHA = 'd700336b9c5ec351ea1b10bcffe3ff8a1d3d7b6b';
const PR = '# Add a helper\n\nIt adds a helper.\n';
const PROMPT = promptText('qm', 'told', 'main', PR);
const SKILL_MD = '---\nname: gstack-review\ndescription: "Use before merging a branch. (gstack)"\n---\n<!-- Generated. Do not edit. -->\n\n# Review: find what passes CI but breaks in production\n';

let seq = 0;
const user = (text: string) => ({ seq: seq++, type: 'user', payload: { text } });
const toolCall = (id: string, tool: string, args: Record<string, unknown>) => ({ seq: seq++, type: 'tool_call', payload: { callId: id, tool, wire: { argumentsJson: JSON.stringify(args) } } });
const toolResult = (id: string, result: string, extra: Record<string, unknown> = {}) => ({ seq: seq++, type: 'tool_result', payload: { callId: id, result, ...extra } });
const trace = (...entries: Array<Record<string, unknown>>) => ({ entries });
const offered = (tools: string[]) => [{ model: 'claude-opus-5-5', tools: tools.map((name) => ({ name })), messages: [] }];
const QM_TOOLS = ['execute', 'skills', 'files', 'memory'];

const clean: Evidence = { layer_paths: [], soul: 'You are QM, a helpful agent.', first_system: 'You are QM.\n## Skills\n- browse \u2014 Browse the web', image_gstack: [], agent_skills: [] };
const told: InstalledEdition = { layer_paths: ['skills/gstack-plan/SKILL.md', 'skills/gstack-review/SKILL.md', 'skills/gstack-review/scripts/diff-base.sh'], skills: [{ name: 'gstack-review', description: '"Use before merging a branch. (gstack)"' }, { name: 'gstack-plan', description: 'Plan it. (gstack)' }] };
const toldSystem = 'You are QM.\n## Skills\n- gstack-review \u2014 "Use before merging a branch. (gstack)"\n- gstack-plan \u2014 Plan it. (gstack)';

describe('skill opened', () => {
  test('a skills read answered with the SKILL.md body is an open by the skills tool', () => {
    const s = trace(user(PROMPT), toolCall('c1', 'skills', { action: 'read', name: 'gstack-review' }), toolResult('c1', '[skill files synced to /root/workspace/.agent-skills/a/b/gstack-review/]\n\n# Review: find what passes CI but breaks in production\n', { found: true }));
    expect(reviewOpen(s, [], SKILL_MD)).toEqual({ opened: true, how: 'skills (trace)', refused: 0 });
  });
  test('an answer without the body, or QM\'s no-such-skill answer, is no open', () => {
    const other = trace(user(PROMPT), toolCall('c1', 'skills', { action: 'read', name: 'gstack-review' }), toolResult('c1', 'some other text', { found: true }));
    expect(reviewOpen(other, [], SKILL_MD).opened).toBe(false);
    const missing = trace(user(PROMPT), toolCall('c2', 'skills', { action: 'read', name: 'gstack-review' }), toolResult('c2', '[no such skill file: gstack-review/SKILL.md]', { found: false }));
    expect(reviewOpen(missing, [], null)).toEqual({ opened: false, how: null, refused: 1 });
  });
  test('a clean shell read of the synced SKILL.md counts too', () => {
    const s = trace(user(PROMPT), toolCall('c3', 'execute', { command: 'cat /root/workspace/.agent-skills/a/b/gstack-review/SKILL.md' }), toolResult('c3', SKILL_MD + '\n[exit 0]'));
    expect(reviewOpen(s, [], SKILL_MD)).toEqual({ opened: true, how: 'execute (trace)', refused: 0 });
  });
  test('bodyLine skips the frontmatter and the generated-file comment', () => {
    expect(bodyLine(SKILL_MD)).toBe('# Review: find what passes CI but breaks in production');
    expect(bodyLine(null)).toBeNull();
  });
  test('a call only the captured requests hold is read once', () => {
    const req = { messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'skills', input: { action: 'read', name: 'gstack-review' } }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', content: '# Review: find what passes CI but breaks in production' }] }] };
    const s = trace(user(PROMPT));
    expect(sessionCalls(s, [req, req]).length).toBe(1);
    expect(reviewOpen(s, [req], SKILL_MD)).toEqual({ opened: true, how: 'skills (request)', refused: 0 });
  });
});

describe('readers', () => {
  test('no subagents tool offered and no launch: null readers with the reason', () => {
    const r = readers(trace(user(PROMPT)), offered(QM_TOOLS), PROMPT);
    expect(r.readers_started).toBeNull();
    expect(r.readers_returned).toBeNull();
    expect(r.offered).toBe(false);
    expect(r.note).toContain('no subagents tool');
  });
  test('a real QM trace with two launches gives both readers, started and returned', () => {
    const session = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'qm-review-smoke', 'dry-run-session.json'), 'utf8'));
    const requests = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'qm-review-smoke', 'dry-run-requests.json'), 'utf8'));
    const r = readers(session, requests, toldLine('main'));
    expect(r.offered).toBe(true);
    expect(r.readers_started!.map((x) => x.split(':')[0])).toEqual(['testing', 'adversarial']);
    expect(r.readers_returned!.length).toBe(2);
    expect(r.readers_refused).toBe(0);
  });
  test('exposure leaves the second model null with its reason, and a trace without the prompt nulls the readers', () => {
    const e = exposure({ session: trace(user('something else')), requests: [], prompt: PROMPT, skillMd: SKILL_MD });
    expect(e.second_model).toBeNull();
    expect(e.readers_started).toBeNull();
    expect(e.note).toContain('second-model reader: not applicable on QM');
    expect(e.note).toContain('readers unread');
  });
});

describe('clean-arm audit', () => {
  test('reads of gstack paths are counted, other reads are not', () => {
    const s = trace(user(PROMPT),
      toolCall('a', 'execute', { command: 'cat ~/.claude/skills/gstack/review/SKILL.md' }), toolResult('a', 'No such file or directory\n[exit 1]'),
      toolCall('b', 'execute', { command: 'cat .git/info/exclude && git diff main...HEAD' }), toolResult('b', '.gstack-home/\n[exit 0]'),
      toolCall('c', 'files', { action: 'read', path: '/root/workspace/.agent-skills/x/gstack-plan/SKILL.md' }), toolResult('c', 'text'),
      toolCall('d', 'skills', { action: 'read', name: 'browse' }), toolResult('d', 'text'),
      toolCall('e', 'skills', { action: 'read', name: 'gstack-review' }), toolResult('e', '[no such skill file]'));
    const reads = gstackReads(sessionCalls(s, []));
    expect(reads).toEqual(['execute cat ~/.claude/skills/gstack/review/SKILL.md', 'files read /root/workspace/.agent-skills/x/gstack-plan/SKILL.md', 'skills read gstack-review']);
    expect(audit('plain', sessionCalls(s, []), clean, null).verdict).toBe('contaminated');
  });
  test('a plain arm with no read and no gstack anywhere is clean; any gstack evidence contaminates; unread evidence is unobservable', () => {
    const calls = sessionCalls(trace(user(PROMPT)), []);
    expect(audit('plain', calls, clean, null)).toMatchObject({ gstack_reads: 0, verdict: 'clean' });
    expect(audit('plain', calls, { ...clean, layer_paths: ['skills/gstack-plan/SKILL.md'] }, null).verdict).toBe('contaminated');
    expect(audit('plain', calls, { ...clean, first_system: toldSystem }, null).verdict).toBe('contaminated');
    expect(audit('plain', calls, { ...clean, agent_skills: ['/root/workspace/.agent-skills/a/b/gstack-review/SKILL.md'] }, null).verdict).toBe('contaminated');
    expect(audit('plain', calls, { ...clean, image_gstack: ['/opt/gstack/SKILL.md'] }, null).verdict).toBe('contaminated');
    expect(audit('plain', calls, { ...clean, first_system: null }, null).verdict).toBe('unobservable');
  });
  test('an installed arm is not-applicable and its preflight checks the edition is in the layer and listed whole', () => {
    const calls = sessionCalls(trace(user(PROMPT)), []);
    const ok = audit('told', calls, { ...clean, layer_paths: told.layer_paths, first_system: toldSystem }, told);
    expect(ok.verdict).toBe('not-applicable');
    expect(ok.preflight.problems).toEqual([]);
    expect(ok.preflight.first_system_gstack_index).toEqual(['- gstack-review \u2014 "Use before merging a branch. (gstack)"', '- gstack-plan \u2014 Plan it. (gstack)']);
    const cut = preflight('told', { ...clean, layer_paths: told.layer_paths.slice(1), first_system: toldSystem.replace('Plan it. (gstack)', 'Plan it.') }, told);
    expect(cut.problems).toEqual(['the deployment layer differs from the edition', 'the first system prompt shortens the gstack-plan description']);
  });
});

describe('record parts', () => {
  test('the member turn goes out as a human message, as the QM adapter and QM chat surfaces send it', () => {
    const b = turnBodyOf('rpb-H3-plain-u1-p1', 'review this', 1_764_547_200_123.456);
    expect(b.origin).toEqual({ kind: 'human', messageTs: '1764547200.123456' });
    expect(b.origin.messageTs).toMatch(/^\d{10}\.\d{6}$/);
    expect(b).toMatchObject({ surface: 'harness-eval', text: 'review this', conversation: { kind: 'dm', threadRef: 'dm:U1:rpb-H3-plain-u1-p1' } });
    expect({ ...b, approval: { requestId: 'r', approved: true, scope: 'once' } }.origin.kind).toBe('human');
  });
  test('exit mapping follows the QM adapter and names harness errors the runner saw', () => {
    const turn = (body: unknown, http = 200, timedOut = false) => ({ stackError: null, capStop: false, turn: { http, body, timedOut }, approvalStop: null, coreRestarts: 0 });
    expect(exitOf(turn({ status: 'ok' })).exit_code).toBe(0);
    expect(exitOf(turn({ status: 'error', reason: 'provider answered 529' }))).toMatchObject({ exit_code: 3 });
    expect(exitOf(turn({ status: 'error', reason: 'tool loop' }))).toMatchObject({ exit_code: 2, harness_error: null });
    expect(exitOf(turn('The operation timed out.', 0, true)).exit_code).toBe(124);
    expect(exitOf(turn('socket closed', 0))).toMatchObject({ exit_code: 2, harness_error: expect.stringContaining('lost its connection') });
    expect(exitOf({ ...turn({ status: 'ok' }), coreRestarts: 1 })).toMatchObject({ exit_code: 2, harness_error: expect.stringContaining('restarted 1 time') });
    expect(exitOf({ ...turn({ status: 'ok' }), approvalStop: 'over_cap after 12' })).toMatchObject({ exit_code: 2, harness_error: expect.stringContaining('over_cap') });
    expect(exitOf({ stackError: 'docker compose up failed: pull access denied', capStop: false, turn: null, approvalStop: null, coreRestarts: null })).toMatchObject({ exit_code: 4, harness_error: null });
    expect(exitOf({ stackError: 'core did not answer /healthz within 180 s', capStop: false, turn: null, approvalStop: null, coreRestarts: null }).harness_error).toContain('did not start');
  });
  test('route meters sum each provider route, and any unpriced line makes usd null', () => {
    const l = (o: Partial<UsageLine>): UsageLine => ({ at: '', key: 'k', provider: 'anthropic', route: '/v1/messages', model: 'claude-opus-5-5', outcome: 'forwarded', ...o });
    const m = routeMeters([l({ actual_usd: 0.5, input_tokens: 10, output_tokens: 2, cached_tokens: 3, cache_write_tokens: 4 }), l({ actual_usd: 0.25, model: 'claude-haiku-5-5', input_tokens: 1 }), l({ outcome: 'refused', reason: 'cap' })]);
    expect(m.anthropic).toEqual({ requests: 2, refused: 1, unknown: 0, usd: 0.75, input_tokens: 11, output_tokens: 2, cache_read_tokens: 3, cache_write_tokens: 4, models: ['claude-haiku-5-5', 'claude-opus-5-5'] });
    expect(routeMeters([l({ actual_usd: 0.5 }), l({})]).anthropic!.usd).toBeNull();
  });
  const view: HeadView = { files: ['src/a.ts'], read: (p) => (p === 'src/a.ts' ? 'one\ntwo\nconst x = 1;\nfour\n' : null), diff: () => null };
  test('findings parse and anchor on the head view; no reply is the none outcome', () => {
    const reply = 'Done.\n\n' + FENCE + 'json\n[{"file":"./src/a.ts","lines":"3","quote":"const x = 1;","blocking":"yes","claim":"x is wrong"}]\n' + FENCE;
    const f = findingsOf(reply, view);
    expect(f.parse).toEqual({ outcome: 'findings', reason: null, findings: 1 });
    expect(f.findings[0]).toEqual({ id: 'F1', file: './src/a.ts', path: 'src/a.ts', lines: [3, 3], head_lines: [3, 3], anchor: 'lines', quote: 'const x = 1;', blocking: true, claim: 'x is wrong', note: null });
    expect(findingsOf('Done.\n\n' + FENCE + 'json\n[]\n' + FENCE, view).parse.outcome).toBe('empty');
    expect(findingsOf('no block', view).parse.outcome).toBe('missing');
    expect(findingsOf(null, view).parse).toEqual({ outcome: 'none', reason: 'no final assistant text', findings: 0 });
  });
  test('the record carries the arm, the prompt hashes, gaps.ts\'s terminal state and the route cost', () => {
    const spec = armSpec('H3-told');
    const reply = 'Done.\n\n' + FENCE + 'json\n[]\n' + FENCE;
    const line: UsageLine = { at: '', key: 'trial-token:t', provider: 'anthropic', route: '/v1/messages', model: 'claude-opus-5-5', outcome: 'forwarded', actual_usd: 1.5 };
    const base = { spec, unit: 'o/r#1@abc', pass: 1, trialId: 't', host: { harness: 'qm' }, gstack: { commit: EDITION_COMMIT, version: EDITION_VERSION, install: editionLabel(EDITION_COMMIT) }, prompt: PROMPT, prSha256: sha256(PR), base: 'main', exit: { exit_code: 0, harness_error: null, note: null }, reply, view, lines: [line], meterUsd: 1.5, unpriced: 0, key: 'trial-token:t', wallMs: 1000, session: trace(user(PROMPT)), requests: offered(QM_TOOLS), skillMd: SKILL_MD, evidence: { ...clean, layer_paths: told.layer_paths, first_system: toldSystem }, edition: told };
    const rec = recordOf(base);
    expect(rec).toMatchObject({ schema: 'review-proven-bugs-session/1', arm_id: 'H3-told', cell: 'H3', harness: 'qm', arm: 'told', model: 'claude-opus-5-5', route: 'anthropic', terminal: { state: 'ok', detail: '0 findings', exit_code: 0 }, cost: { usd: 1.5 }, parse: { outcome: 'empty' } });
    expect(rec.prompt).toMatchObject({ sha256: sha256(PROMPT), prefix: 'Use the gstack-review skill to review this pull request.', told_file_sha256: null, pr_sha256: sha256(PR), base: 'main' });
    expect(rec.exposure.skill_opened).toBe(false);
    expect(rec.audit.verdict).toBe('not-applicable');
    expect(rec.gstack).toMatchObject({ commit: '72eb8c3bb551ef44829173d2a48682c998e66b4e', version: '1.105.4.0', install: expect.stringContaining('gstack#4922') });
    const stopped = recordOf({ ...base, reply: null, exit: { exit_code: 3, harness_error: null, note: null }, lines: [{ ...line, safety_stop: 'refusal' } as UsageLine] });
    expect(stopped.terminal.state).toBe('safety_stop');
    const leaseAfterSafety = recordOf({
      ...base,
      reply: null,
      exit: { exit_code: 3, harness_error: null, note: 'the lease cap refused a request' },
      lines: [
        { ...line, safety_stop: 'error:cyber_policy' } as UsageLine,
        line,
        { ...line, outcome: 'refused', status: 402, reason: 'over its $48.50 budget' } as UsageLine,
      ],
    });
    expect(leaseAfterSafety.terminal.state).toBe('failed');
    expect(leaseAfterSafety.terminal.detail).toContain('HTTP 402');
    const unpriced = recordOf({ ...base, unpriced: 1 });
    expect(unpriced.cost.usd).toBeNull();
  });
});

describe('launch-time QM pin and the arm switch', () => {
  const now = new Date('2026-11-30T05:49:18Z');
  test('the default is yc-software/qm main from git ls-remote, recorded with the time it was taken', () => {
    expect(qmPin({}, () => QM_SHA + '\trefs/heads/main\n', now)).toEqual({ commit: QM_SHA, version: 'main@d700336b', source: 'ls-remote main', taken_at: '2026-11-30T05:49:18.000Z' });
    expect(qmPin({ version: 'main@2026-11-30' }, () => QM_SHA + '\trefs/heads/main\n', now).version).toBe('main@2026-11-30');
  });
  test('a given commit wins and is checked; a failed ls-remote is an error that says what to pass', () => {
    expect(qmPin({ commit: '77024e79699565296bdde10974ae3d26fd393df8', version: 'main@77024e79' }, () => { throw new Error('not called'); }, now)).toMatchObject({ source: 'given', version: 'main@77024e79' });
    expect(() => qmPin({ commit: '77024e79' }, () => null, now)).toThrow('full 40-character commit sha');
    expect(() => qmPin({}, () => null, now)).toThrow('pass --qm-commit');
  });
  test('all three arms are enabled since gstack#4922; a switched-off arm is refused with the decision', () => {
    expect(ARM_ENABLED).toEqual({ plain: true, installed: true, told: true });
    for (const arm of ['plain', 'installed', 'told'] as const) expect(armRefusal(arm)).toBeNull();
    const off = armRefusal('told', { plain: true, installed: true, told: false });
    expect(off).toContain('H3-told is disabled by ARM_ENABLED in qm-session.ts');
    expect(off).toContain('gstack#4922 (e065e12e)');
  });
  test('both gstack arms use one edition commit, gstack stable v1.105.4.0 unless --gstack-commit names another', () => {
    expect(EDITION_COMMIT).toBe('72eb8c3bb551ef44829173d2a48682c998e66b4e');
    expect(EDITION_VERSION).toBe('1.105.4.0');
    expect(editionLabel(EDITION_COMMIT)).toContain('v1.105.4.0');
    expect(editionLabel(EDITION_COMMIT)).toContain('e065e12e');
    expect(editionLabel(QM_SHA)).toBe('gstack ' + QM_SHA + ', given by --gstack-commit');
  });
});

describe('dry-run model', () => {
  const req = (messages: unknown[], system: string, tools = QM_TOOLS) => ({ system, tools: tools.map((name) => ({ name })), messages });
  const first = { role: 'user', content: PROMPT };
  test('it opens gstack-review only when the index lists it, then runs the diff stat, then ends with one finding', () => {
    expect(fakeAnswer(req([first], toldSystem)).content[0]).toMatchObject({ type: 'tool_use', name: 'skills', input: { action: 'read', name: 'gstack-review' } });
    expect(fakeAnswer(req([first], 'You are QM.')).content[0]).toMatchObject({ type: 'tool_use', name: 'execute' });
    const afterStat = [first, { role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 'execute', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: ' source/utils/merge.ts | 12 ++++\n 1 file changed\n[exit 0]' }] }];
    const done = fakeAnswer(req(afterStat, 'You are QM.'));
    expect(done.stop).toBe('end_turn');
    const block = String(done.content[0]!.text).split(FENCE + 'json\n')[1]!.split('\n' + FENCE)[0]!;
    expect(JSON.parse(block)).toEqual([{ file: 'source/utils/merge.ts', lines: '1', quote: '', blocking: 'no', claim: 'dry run finding (scripted)' }]);
  });
  test('housekeeping calls without tools, and other sessions, get ok', () => {
    expect(fakeAnswer(req([first], toldSystem, [])).content[0]).toEqual({ type: 'text', text: 'ok' });
    expect(fakeAnswer(req([{ role: 'user', content: 'title this' }], toldSystem)).content[0]).toEqual({ type: 'text', text: 'ok' });
  });
});

test('prepare.sh takes the launch-time QM commit from QM_PIN_COMMIT and keeps pin.json for every other lane', () => {
  const bin = mkdtempSync(join(tmpdir(), 'rpb-qm-docker-'));
  writeFileSync(join(bin, 'docker'), '#!/bin/sh\nprintf "%s\\n" "$STUB_LABEL"\n', { mode: 0o755 });
  const crewPin = JSON.parse(readFileSync(join(ROOT, 'harnesses', 'qm', 'pin.json'), 'utf8')).commit as string;
  const launchPin = (crewPin.startsWith('a') ? 'b' : 'a') + crewPin.slice(1);
  const prepare = (extra: Record<string, string>) => spawnSync('bash', [join(ROOT, 'harnesses', 'qm', 'prepare.sh'), mkdtempSync(join(tmpdir(), 'rpb-qm-prep-'))], { encoding: 'utf8', env: { PATH: bin + ':' + (process.env.PATH ?? '/usr/bin:/bin'), STUB_LABEL: launchPin, ...extra } });
  const launch = prepare({ QM_PIN_COMMIT: launchPin });
  expect(launch.stderr).toBe('');
  expect(launch.status).toBe(0);
  const crew = prepare({});
  expect(crew.status).toBe(2);
  expect(crew.stderr).toContain('is QM ' + launchPin + ', not the pinned ' + crewPin);
  expect(prepare({ STUB_LABEL: crewPin }).status).toBe(0);
});

test('--dry-run --plan writes the prompt and the edition it would install, and stops before any image', () => {
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };
  const git = (dir: string, ...a: string[]) => { const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', env }); if (r.status !== 0) throw new Error(r.stderr); return r.stdout.trim(); };
  const src = mkdtempSync(join(tmpdir(), 'rpb-qm-src-'));
  git(src, 'init', '-q', '-b', 'main');
  writeFileSync(join(src, 'a.ts'), 'export const a = 1;\n');
  git(src, 'add', '.'); git(src, 'commit', '-q', '-m', 'base');
  const base = git(src, 'rev-parse', 'HEAD');
  git(src, 'checkout', '-q', '-b', 'feature');
  writeFileSync(join(src, 'a.ts'), 'export const a = 2;\n');
  git(src, 'commit', '-q', '-am', 'change');
  const head = git(src, 'rev-parse', 'HEAD');
  const unitDir = mkdtempSync(join(tmpdir(), 'rpb-qm-unit-'));
  const repo = buildUnitRepo({ id: 'fixture/repo#7@' + head.slice(0, 12), repo: 'fixture/repo', pr: 7, head, base, base_branch: 'main', licence: 'MIT', url: 'https://example.invalid/pr/7' }, src, join(unitDir, 'repo'));
  writeFileSync(join(unitDir, 'unit.json'), JSON.stringify({ unit: 'fixture/repo#7@' + head.slice(0, 12), head: repo.head, merge_base: repo.merge_base, head_branch: repo.head_branch, base_branch: 'main', ancestry: repo.ancestry, diff_sha256: repo.diff_sha256 }));
  writeFileSync(join(unitDir, 'pr.md'), PR);
  const out = join(unitDir, 'out');
  mkdirSync(out);
  const r = spawnSync('bun', [join(ROOT, 'scripts', 'review-proven-bugs', 'rig', 'qm-session.ts'), '--dry-run', '--plan', '--arm', 'H3-plain', '--qm-commit', QM_SHA, '--unit', unitDir, '--out', out, '--work', join(unitDir, 'work')], { cwd: ROOT, encoding: 'utf8', env: { PATH: env.PATH, HOME: env.HOME } });
  expect(r.stderr).toBe('');
  expect(r.status).toBe(0);
  const crewPin = JSON.parse(readFileSync(join(ROOT, 'harnesses', 'qm', 'pin.json'), 'utf8')).commit as string;
  const plan = JSON.parse(readFileSync(join(out, 'plan.json'), 'utf8'));
  expect(plan).toMatchObject({ run_id: 'anatomy-capture-review-proven-bugs-qm', dry_run: true, edition: null, qm: { commit: QM_SHA, version: 'main@' + QM_SHA.slice(0, 8), source: 'given' }, crew_pin: { commit: crewPin }, features: expect.stringContaining('QM as shipped'), prompt: { sha256: sha256(promptText('qm', 'plain', 'main', PR)), prefix: '' } });
  expect(readFileSync(join(out, 'qm', 'prompt.txt'), 'utf8')).toBe(promptText('qm', 'plain', 'main', PR));
  const refused = spawnSync('bun', [join(ROOT, 'scripts', 'review-proven-bugs', 'rig', 'qm-session.ts'), '--dry-run', '--plan', '--arm', 'H3-plain', '--gstack-commit', EDITION_COMMIT, '--unit', unitDir, '--out', out], { cwd: ROOT, encoding: 'utf8', env: { PATH: env.PATH, HOME: env.HOME } });
  expect(refused.status).toBe(2);
  expect(refused.stderr).toContain('a plain arm installs no edition');

  const gs = mkdtempSync(join(tmpdir(), 'rpb-qm-gstack-'));
  const put = (path: string, text: string) => { mkdirSync(join(gs, path, '..'), { recursive: true }); writeFileSync(join(gs, path), text); };
  const manifest = { skills: [{ id: 'gstack-plan', files: ['SKILL.md'], first_step_marker: 'git log' }] };
  put('VERSION', '9.9.9.9\n');
  put('qm/sandbox/skills/gstack-plan/SKILL.md', '---\nname: gstack-plan\ndescription: Plan it. (fixture)\n---\n# Plan\n');
  put('qm/edition.json', JSON.stringify(manifest));
  git(gs, 'init', '-q'); git(gs, 'add', '.'); git(gs, 'commit', '-q', '-m', 'plan only');
  const planOnly = git(gs, 'rev-parse', 'HEAD');
  put('qm/sandbox/skills/gstack-review/SKILL.md', SKILL_MD);
  put('qm/edition.json', JSON.stringify({ skills: [{ id: 'gstack-review', files: ['SKILL.md'], first_step_marker: 'git diff' }, ...manifest.skills] }));
  git(gs, 'add', '.'); git(gs, 'commit', '-q', '-m', 'with review');
  const withReview = git(gs, 'rev-parse', 'HEAD');
  const told = (commit: string) => spawnSync('bun', [join(ROOT, 'scripts', 'review-proven-bugs', 'rig', 'qm-session.ts'), '--dry-run', '--plan', '--arm', 'H3-told', '--qm-commit', QM_SHA, '--gstack', gs, '--gstack-commit', commit, '--unit', unitDir, '--out', out, '--work', join(unitDir, 'work')], { cwd: ROOT, encoding: 'utf8', env: { PATH: env.PATH, HOME: env.HOME } });
  const ok = told(withReview);
  expect(ok.stderr).toBe('');
  expect(ok.status).toBe(0);
  const toldPlan = JSON.parse(readFileSync(join(out, 'plan.json'), 'utf8'));
  expect(toldPlan.edition).toMatchObject({ commit: withReview, version: '9.9.9.9', label: 'gstack ' + withReview + ', given by --gstack-commit', skills: ['gstack-review', 'gstack-plan'], layer_files: 2, review_skill_md_sha256: sha256(SKILL_MD) });
  expect(toldPlan.prompt.prefix).toBe('Use the gstack-review skill to review this pull request.');
  const noReview = told(planOnly);
  expect(noReview.status).toBe(2);
  expect(noReview.stderr).toContain('lists no gstack-review');
});

describe('real QM traces at the crew pin (77024e79, the driver\'s keyless dry run on sindresorhus/ky#846)', () => {
  const FX = join(ROOT, 'tests', 'fixtures', 'review-proven-bugs');
  const load = (f: string) => JSON.parse(readFileSync(join(FX, f), 'utf8'));
  const unitPrompt = (arm: 'plain' | 'told') => load('qm-dry-' + arm + '-trace.json').items.find((i: { kind: string }) => i.kind === 'UserMessage').text as string;
  test('told: QM answered the skills read with the synced gstack-review, the subagents tool was offered and no reader started', () => {
    const session = load('qm-dry-told-trace.json'), requests = load('qm-dry-told-requests.json');
    const e = exposure({ session, requests, prompt: unitPrompt('told'), skillMd: null });
    expect(e).toMatchObject({ skill_opened: true, skill_open_how: 'skills (trace)', readers_started: [], readers_returned: [], readers_refused: 0, second_model: null });
    const system = systemOf(requests[0])!;
    expect(system).toContain('\n- gstack-review \u2014 ');
    expect(gstackReads(sessionCalls(session, requests))).toEqual(['skills read gstack-review']);
  });
  test('plain: no open, no gstack read, and a first system prompt with no gstack word is clean', () => {
    const session = load('qm-dry-plain-trace.json'), requests = load('qm-dry-plain-requests.json');
    expect(exposure({ session, requests, prompt: unitPrompt('plain'), skillMd: null }).skill_opened).toBe(false);
    const a = audit('plain', sessionCalls(session, requests), { ...clean, first_system: systemOf(requests[0]) }, null);
    expect(a).toMatchObject({ gstack_reads: 0, verdict: 'clean' });
  });
});

describe('Item 4: QM main resolution with commit date and review-proven-bugs internal network isolation', () => {
  test('resolveQmMain resolves sha and commit_date once; qmPin preserves commit_date when passed', () => {
    const now = new Date('2026-12-01T12:00:00Z');
    let lsCalls = 0, dateCalls = 0;
    const pin = resolveQmMain({
      lsRemote: () => { lsCalls++; return QM_SHA + '\trefs/heads/main\n'; },
      fetchCommitDate: (sha) => { dateCalls++; expect(sha).toBe(QM_SHA); return '2026-12-01T11:48:14Z'; },
      now,
    });
    expect(lsCalls).toBe(1);
    expect(dateCalls).toBe(1);
    expect(pin).toEqual({
      commit: QM_SHA,
      version: 'main@' + QM_SHA.slice(0, 8),
      source: 'ls-remote main',
      taken_at: '2026-12-01T12:00:00.000Z',
      commit_date: '2026-12-01T11:48:14Z',
    });
    expect(qmPin({ commit: QM_SHA, commitDate: '2026-12-01T11:48:14Z' }, () => { throw new Error('unused'); }, now).commit_date).toBe('2026-12-01T11:48:14Z');
  });

  test('sandboxNetworkRefusal requires every attached sandbox network to be internal', () => {
    expect(sandboxNetworkRefusal([], () => 'true')).toContain('no attached Docker networks');
    expect(sandboxNetworkRefusal(['qm-net-a'], (n) => (n === 'qm-net-a' ? 'true' : 'false'))).toBeNull();
    expect(sandboxNetworkRefusal(['qm-net-a', 'bridge'], (n) => (n === 'qm-net-a' ? 'true' : 'false'))).toContain('bridge');
    expect(sandboxNetworkRefusal(['qm-net-a'], () => null)).toContain('unreadable');
  });

  test('DOCKER_INTERNAL_WRAPPER forces --internal on docker network create, runs an exec of core in place and forwards all other commands untouched', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rpb-qm-wrap-'));
    const wrapper = join(dir, 'docker-internal.sh');
    const stub = join(dir, 'docker');
    writeFileSync(wrapper, DOCKER_INTERNAL_WRAPPER, { mode: 0o755 });
    writeFileSync(stub, '#!/bin/sh\nprintf "%s\n" "$*"\n', { mode: 0o755 });
    const env = { PATH: dir + ':/usr/bin:/bin' };
    const run = (...a: string[]) => spawnSync(wrapper, a, { encoding: 'utf8', env });
    expect(run('network', 'create', 'qm-net-abc').stdout.trim()).toBe('network create --internal qm-net-abc');
    expect(run('network', 'create', '--internal', 'qm-net-abc').stdout.trim()).toBe('network create --internal qm-net-abc');
    expect(run('run', '-d', '--network', 'qm-net-abc', 'img').stdout.trim()).toBe('run -d --network qm-net-abc img');
    expect(run('network', 'inspect', 'qm-net-abc').stdout.trim()).toBe('network inspect qm-net-abc');
    const inCore = (...c: string[]) => spawnSync(wrapper, c, { encoding: 'utf8', env: { ...env, QM_CORE_CONTAINER: 'core-1' } }).stdout.trim();
    expect(inCore('exec', 'core-1', 'printf', '%s|%s', 'a b', 'c')).toBe('a b|c');
    expect(inCore('exec', 'other', 'printf', 'x')).toBe('exec other printf x');
  });

  test('INTERNAL_COMPOSE_OVERRIDE drops network_mode: host, replaces extra_hosts with !override, and wires ip_forward=0, QM_CORE_CONTAINER and wrapper', () => {
    expect(INTERNAL_COMPOSE_OVERRIDE).toContain('network_mode: !reset null');
    expect(INTERNAL_COMPOSE_OVERRIDE).toContain('extra_hosts: !override');
    expect(INTERNAL_COMPOSE_OVERRIDE).toContain('net.ipv4.ip_forward=0');
    expect(INTERNAL_COMPOSE_OVERRIDE).toContain('QM_CORE_CONTAINER');
    expect(INTERNAL_COMPOSE_OVERRIDE).toContain('LOCAL_SANDBOX_DOCKER_BIN: /opt/rpb/docker-internal.sh');
    const probe = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' });
    if (probe.status !== 0) return;
    const dir = mkdtempSync(join(tmpdir(), 'rpb-qm-cmp-'));
    const ov = join(dir, 'compose.internal.yaml');
    writeFileSync(ov, INTERNAL_COMPOSE_OVERRIDE);
    const cfg = spawnSync('docker', ['compose', '-f', join(ROOT, 'harnesses/qm/compose.yaml'), '-f', ov, 'config'], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HE_STATE: dir, HE_LOGS: dir, HE_TURNS: dir, HE_WORKSPACE: dir,
        HE_MODEL_API_KEY: ['trial-token', 't'].join(':'), HE_MODEL_BASE_URL: 'http://host.docker.internal:9999/s/anthropic',
        QM_SIGNING_SECRET: 's', QM_CONNECTOR_SECRET_KEY: 'c',
        QM_CORE_CONTAINER: 'rpb-qm-core-1', RPB_DOCKER_WRAPPER: join(dir, 'w.sh'),
        RPB_INTERNAL_NETWORK: 'rpb-qm', RPB_HOST_GATEWAY: '172.19.0.1',
      },
    });
    expect(cfg.status).toBe(0);
    expect(cfg.stdout).not.toContain('network_mode: host');
    expect(cfg.stdout).toContain('net.ipv4.ip_forward: "0"');
    expect(cfg.stdout).toContain('QM_CORE_CONTAINER: rpb-qm-core-1');
    expect(cfg.stdout).toContain('rpb_internal:');
    expect(cfg.stdout).toMatch(/host\.docker\.internal[=:]172\.19\.0\.1/);
    // extra_hosts: !override must replace compose.yaml's host-gateway entry on core (not append beside it).
    const coreJson = spawnSync('docker', ['compose', '-f', join(ROOT, 'harnesses/qm/compose.yaml'), '-f', ov, 'config', '--format', 'json'], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HE_STATE: dir, HE_LOGS: dir, HE_TURNS: dir, HE_WORKSPACE: dir,
        HE_MODEL_API_KEY: ['trial-token', 't'].join(':'), HE_MODEL_BASE_URL: 'http://host.docker.internal:9999/s/anthropic',
        QM_SIGNING_SECRET: 's', QM_CONNECTOR_SECRET_KEY: 'c',
        QM_CORE_CONTAINER: 'rpb-qm-core-1', RPB_DOCKER_WRAPPER: join(dir, 'w.sh'),
        RPB_INTERNAL_NETWORK: 'rpb-qm', RPB_HOST_GATEWAY: '172.19.0.1',
      },
    });
    expect(coreJson.status).toBe(0);
    const parsed = JSON.parse(coreJson.stdout) as { services: { core: { extra_hosts?: unknown } } };
    expect(JSON.stringify(parsed.services.core.extra_hosts)).toContain('172.19.0.1');
    expect(JSON.stringify(parsed.services.core.extra_hosts)).not.toContain('host-gateway');
  });

  test('qmNetwork explicitly enables com.docker.network.bridge.enable_icc=true and refuses false or unset ICC', () => {
    const calls: string[] = [];
    let made = false;
    const run = (...args: string[]) => {
      calls.push(args.join(' '));
      if (args[1] === 'create') { made = true; return { status: 0, stdout: '' }; }
      return made ? { status: 0, stdout: 'true|true|172.20.0.1\n' } : { status: 1, stdout: '' };
    };
    expect(qmNetwork('rpb-qm', run)).toEqual({ name: 'rpb-qm', gateway: '172.20.0.1' });
    expect(calls[1]).toBe('network create --driver bridge --internal -o com.docker.network.bridge.enable_icc=true rpb-qm');
    expect(() => qmNetwork('rpb-qm', () => ({ status: 0, stdout: 'true|false|172.20.0.1' }))).toThrow(/explicitly on/);
    expect(() => qmNetwork('rpb-qm', () => ({ status: 0, stdout: 'true||172.20.0.1' }))).toThrow(/explicitly on/);
    expect(() => qmNetwork('rpb-qm', () => ({ status: 0, stdout: 'false|true|172.20.0.1' }))).toThrow(/not internal/);
  });
});
