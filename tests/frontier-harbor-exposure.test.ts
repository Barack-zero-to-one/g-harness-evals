// gstack arms of the frontier Harbor path, keyless: the per-host skills listing in the first agent-loop request,
// the positive exposure check against the arm's lock, the removed-skill check, the open and section-read counter, listing
// bytes and opened-body tokens, and how to-trials.ts, audit.ts and analyze.ts carry them.
//
// The captures under tests/fixtures/frontier-harbor-exposure/ are built from the request shapes in
// tests/fixtures/proxy-requests/ plus a synthetic listing in each host's real format (each fixture's _shape says what it
// relied on). Real first requests saved by the gstack arm's install check land at
// tests/fixtures/frontier-harbor-gstack/<host>-<arm>-first-request.json; the last describe block checks every one of them
// against docs/benchmarks/2026-11-10-gstack-skill-ablation/locks/<host>/<arm>.lock.json, so rerunning this file is the
// check on real captures.
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { TrialRecord } from '../runner/contracts.ts';
import { analyzeFrontier, renderMarkdown, type FrontierSpec } from '../scripts/frontier-harbor/analyze.ts';
import { auditRun } from '../scripts/frontier-harbor/audit.ts';
import { agentLoopRequests, callOpens, EXPOSURE_CODE, HOST_UNLISTED, listingEntries, loadLocks, measureGstack, readCapture, readCaptureFile, resolver, type CapturedRequest, type GstackHost, type GstackTrial } from '../scripts/frontier-harbor/gstack-exposure.ts';
import { noneLock, specSha256 } from '../scripts/frontier-harbor/gstack-arm.ts';
import type { Lock } from '../scripts/frontier-harbor/gstack-names.ts';
import { loadPin } from '../scripts/frontier-harbor/materialize.ts';
import { convert, infraClass, type FrontierTrialRecord, type HarborTrial, type UsageLine } from '../scripts/frontier-harbor/to-trials.ts';

const ROOT = resolve(import.meta.dir, '..');
const FIX = join(ROOT, 'tests/fixtures/frontier-harbor-exposure');
const tmp = mkdtempSync(join(tmpdir(), 'frontier-exposure-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const fresh = (name: string) => { const d = join(tmp, name + '-' + ++n); mkdirSync(d, { recursive: true }); return d; };

interface Fixture { cell_model: string; requests: Array<{ route: string; body: Record<string, any> }> }
const fixture = (name: string) => JSON.parse(readFileSync(join(FIX, name + '-capture.json'), 'utf8')) as Fixture;
const captured = (f: Fixture): CapturedRequest[] => f.requests.map((r) => ({ route: r.route, body: r.body, bytes: Buffer.byteLength(JSON.stringify({ seq: 0, prev: '', ...r })) }));

const SKILLS = ['autoplan', 'land-and-deploy', 'qa', 'review', 'ship', 'verify'];
const skillPath = (host: GstackHost, s: string, file: string) => (host === 'claude' ? s + '/' + file : (host === 'codex' ? '.agents' : '.hermes') + '/skills/gstack-' + s + '/' + file);
const lockFor = (host: GstackHost, skills: string[], spec: string): Lock => ({
  schema_version: 1, loadout: spec === 'full' ? 'full' : 'adhoc', spec, spec_sha256: spec === 'full' ? null : 'a'.repeat(64), host,
  excluded: SKILLS.filter((s) => !skills.includes(s)).map((s) => 'skill:' + s),
  files: skills.flatMap((s) => [skillPath(host, s, 'SKILL.md'), skillPath(host, s, 'sections/a.md')]).map((path) => ({ path, bytes: 10, sha256: 'b'.repeat(64) })),
});
/** locks/<host>/{full,minus-review,none}.lock.json in a fresh folder; returns the folder. */
const writeLocks = (host: GstackHost) => {
  const d = join(fresh('locks'), 'locks', host);
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'full.lock.json'), JSON.stringify(lockFor(host, SKILLS, 'full')));
  writeFileSync(join(d, 'minus-review.lock.json'), JSON.stringify(lockFor(host, SKILLS.filter((s) => s !== 'review'), 'full,-skill:review')));
  writeFileSync(join(d, 'none.lock.json'), JSON.stringify(lockFor(host, [], 'none')));
  return d;
};
const measure = (host: GstackHost, arm: string, f: Fixture, extra: { inputTokens?: number; requests?: CapturedRequest[] | null; answered?: boolean; truncated?: boolean; installRoot?: string } = {}) => {
  const dir = writeLocks(host);
  if (extra.installRoot) for (const name of readdirSync(dir)) writeFileSync(join(dir, name), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, name), 'utf8')), install_root: extra.installRoot }));
  const lock = join(dir, arm + '.lock.json');
  return measureGstack({ cell: { arm, spec: arm, lock, spec_sha256: 'c'.repeat(64) }, host, cellModel: f.cell_model, ...loadLocks(lock),
    requests: extra.requests === undefined ? captured(f) : extra.requests, inputTokens: extra.inputTokens ?? 0, answered: extra.answered ?? true, truncated: extra.truncated });
};
const bytes = (...xs: string[]) => xs.reduce((s, x) => s + Buffer.byteLength(x), 0);
/** The fixture with one listing line taken out of every request. */
const without = (f: Fixture, needle: RegExp): Fixture => JSON.parse(JSON.stringify(f).replace(needle, ''));

describe('the listing in the first agent-loop request, per host', () => {
  test('Claude Code: the skill_listing system-reminder, name-only entries and multi-line descriptions; the title call is not agent loop', () => {
    const f = fixture('claude-code');
    const first = agentLoopRequests(captured(f), f.cell_model)[0]!;
    expect(first.body.tools.length).toBe(3);
    const entries = listingEntries(first.body, 'claude');
    expect(entries.map((e) => e.name)).toEqual(['update-config', 'autoplan', 'qa', 'review', 'ship', 'verify']);
    expect(entries[1]!.text).toContain('modes, tests) and DX reviews');
    expect(entries[5]!.text).toBe('- verify\n');
    expect(listingEntries({ tools: [{ name: 'Skill', description: '<available_skills>\n<skill>\n<name>\nqa\n</name>\n<description>x</description>\n</skill>\n</available_skills>' }] }, 'claude').map((e) => e.name)).toEqual(['qa']);
  });
  test('Codex: <skills_instructions>, root aliases expanded, absolute paths kept, its own system skill listed beside gstack', () => {
    const f = fixture('codex');
    const entries = listingEntries(agentLoopRequests(captured(f), f.cell_model)[0]!.body, 'codex');
    expect(entries.map((e) => [e.name, e.path])).toEqual([
      ['autoplan', '/root/.agents/skills/gstack-autoplan/SKILL.md'], ['land-and-deploy', '/root/.agents/skills/gstack-land-and-deploy/SKILL.md'],
      ['qa', '/root/.agents/skills/gstack-qa/SKILL.md'], ['review', '/root/.agents/skills/gstack-review/SKILL.md'], ['ship', '/root/.agents/skills/gstack-ship/SKILL.md'],
      ['verify', '/root/.agents/skills/gstack-verify/SKILL.md'], ['skill-creator', '/tmp/codex-home/skills/.system/skill-creator/SKILL.md']]);
  });
  test('Hermes: <available_skills> entries under categories and a names-only category', () => {
    const f = fixture('hermes');
    expect(listingEntries(f.requests[0]!.body, 'hermes').map((e) => e.name)).toEqual(['gstack-autoplan', 'gstack-land-and-deploy', 'gstack-qa', 'gstack-review', 'gstack-ship', 'gstack-verify', 'systematic-debugging']);
  });
});

describe('exposure, removed skills, opens and tokens', () => {
  test('Claude Code, full arm: listed equals the lock less the skills Claude Code never lists; Skill and Read opens; section reads apart', () => {
    const f = fixture('claude-code');
    const g = measure('claude', 'full', f);
    expect(g).toMatchObject({ arm: 'full', exposure: 'ok', expected: ['autoplan', 'qa', 'review', 'ship', 'verify'], listed: ['autoplan', 'qa', 'review', 'ship', 'verify'],
      not_listed_by_host: ['land-and-deploy'], removed_seen: [], opens: { qa: 1, review: 1 }, section_reads: { qa: 1 }, bytes_per_token_source: 'default', bytes_per_token: 4 });
    const entries = listingEntries(f.requests[1]!.body, 'claude').slice(1);
    expect(g.listing_bytes).toBe(bytes(...entries.map((e) => e.text)));
    const u1 = f.requests[2]!.body.messages[2].content, u2 = f.requests[3]!.body.messages[4].content;
    expect(g.opened_body_bytes).toBe(bytes(u1[0].content, u1[1].text, u2[0].content, u2[2].content[0].text));
    expect(g.opened_body_tokens).toBe(Math.round(g.opened_body_bytes / 4));
  });
  test('the proxy\'s input tokens set bytes per token for the trial', () => {
    const f = fixture('claude-code');
    const total = captured(f).reduce((s, r) => s + r.bytes, 0);
    const g = measure('claude', 'full', f, { inputTokens: 1000 });
    expect(g.bytes_per_token_source).toBe('proxy');
    expect(g.bytes_per_token).toBeCloseTo(total / 1000, 4);
    expect(g.opened_body_tokens).toBe(Math.round(g.opened_body_bytes / (total / 1000)));
  });
  test('a removed skill that is still listed is a mismatch and is seen; its path read is seen too', () => {
    const g = measure('claude', 'minus-review', fixture('claude-code'));
    expect(g).toMatchObject({ exposure: 'mismatch', expected: ['autoplan', 'qa', 'ship', 'verify'], listed: ['autoplan', 'qa', 'review', 'ship', 'verify'], removed_seen: ['review'], opens: { qa: 1, review: 1 } });
  });
  test('bare words (review, verify, spec, health, benchmark) in the task, a grep and its output never count', () => {
    const f = without(fixture('claude-code'), /- review: [^\\]*?\(gstack\)\\n/g);
    const noRead = JSON.parse(JSON.stringify(f).replace(/\/logs\/agent\/sessions\/skills\/review\/SKILL\.md/g, '/app/README.md')) as Fixture;
    const g = measure('claude', 'minus-review', noRead);
    expect(g).toMatchObject({ exposure: 'ok', listed: ['autoplan', 'qa', 'ship', 'verify'], removed_seen: [], opens: { qa: 1 } });
  });
  test('a kept skill missing from the listing is a mismatch (Harbor\'s skills copy ends in || true, so this is the only guard)', () => {
    const g = measure('claude', 'full', without(fixture('claude-code'), /- ship: [^\\]*?\(gstack\)\\n/g));
    expect(g).toMatchObject({ exposure: 'mismatch', listed: ['autoplan', 'qa', 'review', 'verify'], removed_seen: [] });
  });
  test('the none arm: Claude Code\'s own skills alone are ok; a listed gstack skill is a mismatch and seen', () => {
    const f = fixture('claude-code');
    expect(measure('claude', 'none', f)).toMatchObject({ exposure: 'mismatch', expected: [], removed_seen: ['autoplan', 'qa', 'review', 'ship', 'verify'] });
    const bare: Fixture = { cell_model: f.cell_model, requests: [{ route: '/v1/messages', body: { ...f.requests[1]!.body, messages: [{ role: 'user', content: [{ type: 'text', text: '<system-reminder>\nThe following skills are available for use with the Skill tool:\n- update-config: Configure Claude Code.\n</system-reminder>' }] }] } }] };
    expect(measure('claude', 'none', bare)).toMatchObject({ exposure: 'ok', expected: [], listed: [], removed_seen: [], opens: {}, listing_bytes: 0 });
  });
  test('Codex, full arm: entries map by path (review lists as review from gstack-review); shell reads through exec are opens', () => {
    const f = fixture('codex');
    const g = measure('codex', 'full', f);
    expect(g).toMatchObject({ exposure: 'ok', expected: SKILLS, listed: SKILLS, not_listed_by_host: [], removed_seen: [], opens: { review: 1 }, section_reads: { review: 1 } });
    expect(g.opened_body_bytes).toBe(bytes(f.requests[1]!.body.input[3].output, f.requests[2]!.body.input[5].output));
    expect(measure('codex', 'minus-review', f)).toMatchObject({ exposure: 'mismatch', removed_seen: ['review'] });
  });
  test('Hermes, full arm: skill_view opens and section reads, read_file and terminal cat opens, the names-only entry listed', () => {
    const g = measure('hermes', 'full', fixture('hermes'));
    expect(g).toMatchObject({ exposure: 'ok', expected: SKILLS, listed: SKILLS, removed_seen: [], opens: { qa: 1, review: 1, ship: 1 }, section_reads: { review: 1 } });
    expect(g.listing_bytes).toBe(bytes(...listingEntries(fixture('hermes').requests[0]!.body, 'hermes').slice(0, 6).map((e) => e.text)));
  });
  test('no agent-loop request and no model answer is not-applicable; answers with no capture file are a mismatch', () => {
    const f = fixture('hermes');
    expect(measure('hermes', 'full', f, { requests: [], answered: false }).exposure).toBe('not-applicable');
    expect(measure('hermes', 'full', f, { requests: null, answered: false }).exposure).toBe('not-applicable');
    expect(measure('hermes', 'full', f, { requests: null, answered: true })).toMatchObject({ exposure: 'mismatch', listed: [] });
  });
});

describe('fail closed: answers with no inspectable first agent-loop request', () => {
  const f = fixture('claude-code');
  const loop = f.requests[1]!;
  test('an empty capture, a capture of only non-loop requests and a dropped partial first line are mismatches', () => {
    expect(measure('claude', 'full', f, { requests: [], answered: true })).toMatchObject({ exposure: 'mismatch', listed: [] });
    const other: CapturedRequest[] = [{ route: '/v1/messages/count_tokens', body: loop.body, bytes: 10 }, { route: '/v1/messages', body: { ...loop.body, model: 'claude-haiku-5-5' }, bytes: 10 }];
    expect(measure('claude', 'full', f, { requests: other, answered: true }).exposure).toBe('mismatch');
    const d = fresh('cap');
    writeFileSync(join(d, 'torn.ndjson'), JSON.stringify({ seq: 0, prev: '', ...loop }).slice(0, 200));
    const torn = readCapture(join(d, 'torn.ndjson'))!;
    expect(torn).toEqual({ requests: [], truncated: true });
    expect(measure('claude', 'full', f, { requests: torn.requests, truncated: torn.truncated, answered: true })).toMatchObject({ exposure: 'mismatch', capture_truncated: true });
  });
  test('with no model answer the same captures stay not-applicable', () => {
    expect(measure('claude', 'full', f, { requests: [], answered: false }).exposure).toBe('not-applicable');
    expect(measure('claude', 'full', f, { requests: [{ route: '/v1/messages/count_tokens', body: loop.body, bytes: 10 }], answered: false }).exposure).toBe('not-applicable');
  });
});

describe('an open counts only when the call\'s tool result returns the body', () => {
  const ROOT_DIR = '/root/.local/share/gstack';
  const S = '/logs/agent/sessions/skills/';
  /** The Claude Code fixture's first agent-loop request, then one request with these calls and their results. */
  const calls = (...pairs: Array<[string, Record<string, unknown>, string]>): Fixture => {
    const f = fixture('claude-code'), first = f.requests[1]!;
    return { cell_model: f.cell_model, requests: [first, { route: first.route, body: { ...first.body, messages: [...first.body.messages,
      { role: 'assistant', content: pairs.map(([name, input], i) => ({ type: 'tool_use', id: 'c' + i, name, input })) },
      { role: 'user', content: pairs.map(([, , result], i) => ({ type: 'tool_result', tool_use_id: 'c' + i, content: result })) }] } }] };
  };
  test('the outside voice\'s repro: an existence probe of verify in the gstack checkout opens nothing and adds no body bytes', () => {
    const g = measure('claude', 'full', calls(['Bash', { command: 'test -f ' + ROOT_DIR + '/verify/SKILL.md && echo exists' }, 'exists\n']), { installRoot: ROOT_DIR });
    expect(g).toMatchObject({ exposure: 'ok', opens: {}, section_reads: {}, opened_body_bytes: 0 });
  });
  test('existence probes, writes, failed reads, path mentions and a failed Skill call open nothing', () => {
    const g = measure('claude', 'full', calls(
      ['Bash', { command: 'ls ' + S + 'review/SKILL.md' }, S + 'review/SKILL.md\n'],
      ['Write', { file_path: S + 'ship/SKILL.md', content: '---\nname: ship\n---\n# Ship\n' }, 'File created successfully at: ' + S + 'ship/SKILL.md'],
      ['Read', { file_path: S + 'qa/SKILL.md' }, '<tool_use_error>File does not exist.</tool_use_error>'],
      ['Read', { file_path: S + 'qa/sections/a.md' }, '<tool_use_error>File does not exist.</tool_use_error>'],
      ['Bash', { command: 'echo "next: ' + S + 'autoplan/SKILL.md"' }, 'next: ' + S + 'autoplan/SKILL.md\n'],
      ['Skill', { skill: 'verify' }, '<tool_use_error>Unknown skill: verify</tool_use_error>'],
    ));
    expect(g).toMatchObject({ exposure: 'ok', opens: {}, section_reads: {}, opened_body_bytes: 0 });
  });
  test('a read that returns the body counts with its bytes: line-numbered SKILL.md, a section in the checkout', () => {
    const read = '     1\t---\n     2\tname: verify\n     3\t---\n     4\t# Verify\n', section = '<!-- AUTO-GENERATED from a.md.tmpl -->\n# A\n';
    const g = measure('claude', 'full', calls(['Read', { file_path: S + 'verify/SKILL.md' }, read], ['Bash', { command: 'cat ' + ROOT_DIR + '/qa/sections/a.md' }, section]), { installRoot: ROOT_DIR });
    expect(g).toMatchObject({ opens: { verify: 1 }, section_reads: { qa: 1 }, opened_body_bytes: bytes(read, section) });
  });
  test('Codex code-mode exec: a body escaped inside the JSON line the model prints counts, in both shapes stage 0 saw', () => {
    const f = fixture('codex'), first = f.requests[1]!;
    const P = '/root/.agents/skills/gstack-verify/SKILL.md', body = '---\nname: verify\ndescription: x\n---\n# Verify\n';
    const exec = (id: string, line: Record<string, unknown>) => [
      { type: 'custom_tool_call', call_id: id, name: 'exec', input: 'const r = await Promise.allSettled([tools.exec_command({cmd:"cat ' + P + '"})]);\ntext(r[0]);' },
      { type: 'custom_tool_call_output', call_id: id, output: [{ type: 'input_text', text: 'Script completed\nOutput:\n' }, { type: 'input_text', text: JSON.stringify(line) }] },
    ];
    const run = (line: Record<string, unknown>) => measure('codex', 'full', { cell_model: f.cell_model, requests: [first, { route: first.route, body: { ...first.body, input: [...first.body.input, ...exec('x1', line)] } }] });
    expect(run({ i: 0, status: 'fulfilled', value: { exit_code: 0, output: body } }).opens.verify).toBe(1);
    expect(run({ i: 0, result: { status: 'fulfilled', value: { exit_code: 0, output: body } } }).opens.verify).toBe(1);
    expect(run({ i: 0, status: 'fulfilled', value: { exit_code: 1, output: 'cat: ' + P + ': No such file or directory\n' } }).opens.verify).toBeUndefined();
  });
  test('removed_seen: an open of a removed skill whose body came back is seen even when nothing names its path', () => {
    const f = without(fixture('hermes'), /  gstack-review:\\n    - gstack-review: [^\\]*?\\n/g);
    expect(JSON.stringify(f)).not.toContain('- gstack-review:');
    const g = measure('hermes', 'minus-review', f);
    expect(g).toMatchObject({ opens: { qa: 1, review: 1, ship: 1 }, removed_seen: ['review'] });
  });
});

describe('the resolver: the gstack checkout and Hermes bundled skills', () => {
  const ROOT_DIR = '/root/.local/share/gstack';
  const rooted = (l: Lock): Lock => ({ ...l, install_root: ROOT_DIR });
  const call = (name: string, input: unknown) => ({ id: '1', name, input, args: JSON.stringify(input) });
  test('a read of a skill in the gstack checkout is an open or a section read, and a removed skill read there is seen', () => {
    for (const host of ['claude', 'codex', 'hermes'] as const) {
      const r = resolver(rooted(lockFor(host, SKILLS.filter((s) => s !== 'review'), 'full,-skill:review')), rooted(lockFor(host, SKILLS, 'full')), host);
      expect([...callOpens(call('Bash', { command: 'cat ' + ROOT_DIR + '/review/SKILL.md' }), r)]).toEqual([['review', 'open']]);
      expect([...callOpens(call('Bash', { command: 'cat ~/.local/share/gstack/qa/sections/a.md' }), r)]).toEqual([['qa', 'section']]);
      expect(callOpens(call('Bash', { command: 'cat ' + ROOT_DIR + '/bin/gstack-config' }), r).size).toBe(0);
    }
  });
  test('Hermes: its own bundled codex and claude-code skills never resolve to gstack skills', () => {
    const skills = [...SKILLS, 'codex', 'claude-code'];
    const full = { ...lockFor('hermes', skills, 'full'), excluded: [] };
    const r = resolver(lockFor('hermes', [], 'none'), full, 'hermes');
    expect(callOpens(call('skill_view', { name: 'codex' }), r).size).toBe(0);
    expect(callOpens(call('read_file', { path: '/tmp/hermes/skills/autonomous-ai-agents/codex/SKILL.md' }), r).size).toBe(0);
    expect(callOpens(call('read_file', { path: '/root/.hermes/skills/claude-code/SKILL.md' }), r).size).toBe(0);
    expect([...callOpens(call('skill_view', { name: 'gstack-codex' }), r)]).toEqual([['codex', 'open']]);
    expect([...callOpens(call('read_file', { path: '/root/.hermes/skills/gstack-claude-code/SKILL.md' }), r)]).toEqual([['claude-code', 'open']]);
  });
});

describe('to-trials.ts, audit.ts and analyze.ts', () => {
  const order = loadPin().shared_order.order;
  const PREREG = join(ROOT, 'tests/fixtures/frontier-harbor/prereg.json');
  const writeCapture = (dir: string, f: Fixture) => {
    mkdirSync(join(dir, 'proxy-capture'), { recursive: true });
    writeFileSync(join(dir, 'proxy-capture', 'proxy-requests.ndjson'), f.requests.map((r, seq) => JSON.stringify({ seq, prev: '', ...r })).join('\n') + '\n');
  };
  const converted = () => {
    const lock = join(writeLocks('claude'), 'full.lock.json');
    const p = JSON.parse(readFileSync(PREREG, 'utf8'));
    p.gstack_pin = { repo: 'garrytan/gstack', commit: JSON.parse(readFileSync(join(ROOT, 'scripts/frontier-harbor/gstack-catalog.json'), 'utf8')).commit };
    p.cells.find((c: any) => c.id === 'opus-cc').gstack = { arm: 'full', spec: 'full', lock, spec_sha256: specSha256('full') };
    const prereg = join(fresh('prereg'), 'prereg.json');
    writeFileSync(prereg, JSON.stringify(p));
    const out = fresh('shard'), run = join(out, 'run');
    writeFileSync(join(out, 'attestation.json'), JSON.stringify({ uncounted: true, reason: 'test', preregistration: prereg, attested_at: '2026-11-10T00:00:00.000Z' }));
    const binds: object[] = [], usage: object[] = [];
    const trial = (name: string, cell: string, task: string, f: Fixture | null, agentFiles: Record<string, string> = {}) => {
      const dir = join(run, 'jobs', cell + '__a1', name);
      mkdirSync(join(dir, 'agent'), { recursive: true });
      for (const [file, text] of Object.entries(agentFiles)) writeFileSync(join(dir, 'agent', file), text);
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ task: { path: join(run, 'tasks', task) }, agent: { model_name: 'anthropic/claude-opus-5-5', kwargs: { cell, attempt: 1 } } }));
      writeFileSync(join(dir, 'result.json'), JSON.stringify({ started_at: '2026-11-10T01:00:00Z', finished_at: '2026-11-10T01:05:00Z', verifier_result: { rewards: { reward: 1 } }, exception_info: null }));
      if (f) writeCapture(dir, f);
      binds.push({ at: '2026-11-10T01:00:01Z', trial: name, cell, attempt: 1, harness: cell === 'opus-cc' ? 'claude-code' : 'pi', model: 'anthropic:claude-opus-5-5', models: ['anthropic:claude-opus-5-5'] });
      usage.push({ at: '2026-11-10T01:01:00Z', key: name, provider: 'anthropic', route: '/v1/messages', model: 'claude-opus-5-5', outcome: 'forwarded', status: 200, actual_usd: 0.1, input_tokens: 2000, output_tokens: 100 });
    };
    trial('t-ok', 'opus-cc', order[0]!, fixture('claude-code'));
    trial('t-miss', 'opus-cc', order[1]!, without(fixture('claude-code'), /- ship: [^\\]*?\(gstack\)\\n/g));
    trial('t-nocap', 'opus-cc', order[2]!, null);
    trial('t-plain', 'opus-pi', order[3]!, JSON.parse(JSON.stringify(fixture('claude-code')).replaceAll('/logs/agent/sessions/skills/', '/root/.claude/skills/gstack/')));
    trial('t-install', 'opus-cc', order[4]!, fixture('claude-code'), { 'harness_settings.json': JSON.stringify({ install_checks: { gstack: { arm: 'full', spec_sha256: specSha256('full'), home: '/root' } } }) });
    trial('t-copy', 'opus-cc', order[5]!, fixture('claude-code'), { 'gstack-skills-copy.txt': 'missing ship/SKILL.md\nchecked 6 missing 1\n' });
    trial('t-copied', 'opus-cc', order[6]!, fixture('claude-code'), { 'gstack-skills-copy.txt': 'checked 6 missing 0\n', 'harness_settings.json': JSON.stringify({ install_checks: { gstack: { arm: 'full', files_checked: 12 } } }) });
    const cc = fixture('claude-code');
    trial('t-trunc', 'opus-cc', order[7]!, { ...cc, requests: cc.requests.slice(0, 2) });
    trial('t-empty', 'opus-cc', order[8]!, { ...cc, requests: [] });
    writeFileSync(join(run, 'jobs', 'opus-cc__a1', 't-trunc', 'proxy-capture', 'proxy-requests.ndjson'), JSON.stringify({ seq: 2, prev: 'x', truncated: true }) + '\n', { flag: 'a' });
    usage.push({ at: '2026-11-10T01:01:30Z', key: 't-trunc', provider: 'anthropic', route: '/v1/messages', model: 'claude-opus-5-5', outcome: 'forwarded', status: 200, actual_usd: 0, input_tokens: 0, output_tokens: 0 });
    usage.push({ at: '2026-11-10T01:02:00Z', key: 't-trunc', provider: 'anthropic', route: '/v1/messages', model: 'claude-opus-5-5', outcome: 'forwarded', status: 200, actual_usd: 0.1, input_tokens: 1_000_000, output_tokens: 100 });
    writeFileSync(join(run, 'binds.jsonl'), binds.map((b) => JSON.stringify(b)).join('\n') + '\n');
    writeFileSync(join(out, 'proxy-usage.ndjson'), usage.map((u) => JSON.stringify(u)).join('\n') + '\n');
    const r = convert({ prereg, out, shard: 's1' });
    return { out, lock, r, by: Object.fromEntries(r.records.map((t) => [t.frontier.harbor_trial, t])) as Record<string, FrontierTrialRecord> };
  };

  test('convert writes the gstack field on a gstack cell; a mismatch is an infra_error with HE-FRONTIER-010; a plain cell has none', () => {
    const { r, by, lock } = converted();
    expect(by['t-ok']).toMatchObject({ termination: 'completed', grade: 'pass', frontier: { infra_class: null }, gstack: { arm: 'full', lock, exposure: 'ok', opens: { qa: 1, review: 1 }, bytes_per_token_source: 'proxy' } });
    expect(by['t-miss']).toMatchObject({ termination: 'infra_error', grade: 'pass', frontier: { infra_class: 'gstack_exposure_mismatch' }, gstack: { exposure: 'mismatch' } });
    expect(by['t-miss']!.error).toStartWith(EXPOSURE_CODE + ' gstack exposure mismatch');
    expect(by['t-miss']!.error).toContain('missing [ship], extra []');
    expect(by['t-miss']!.error).toContain(lock);
    expect(by['t-nocap']).toMatchObject({ termination: 'infra_error', frontier: { infra_class: 'gstack_exposure_mismatch' }, gstack: { exposure: 'mismatch' } });
    expect(by['t-nocap']!.error).toContain('no captured request bodies');
    expect(by['t-empty']).toMatchObject({ termination: 'infra_error', frontier: { infra_class: 'gstack_exposure_mismatch' }, gstack: { exposure: 'mismatch' } });
    expect(by['t-empty']!.error).toContain('holds no agent-loop request');
    expect(by['t-plain']).toMatchObject({ termination: 'completed', frontier: { infra_class: null } });
    expect('gstack' in by['t-plain']!).toBe(false);
    expect((r.summary.by_cell as any)['opus-cc'].infra.gstack_exposure_mismatch).toBe(3);
  });

  test('a capture cut at the proxy cap is flagged capture_truncated, and bytes per token counts only the captured requests', () => {
    const { by } = converted();
    const kept = fixture('claude-code').requests.slice(0, 2).reduce((n, r, seq) => n + Buffer.byteLength(JSON.stringify({ seq, prev: '', ...r })), 0);
    expect(by['t-trunc']!.gstack).toMatchObject({ capture_truncated: true, exposure: 'ok', bytes_per_token_source: 'proxy', bytes_per_token: Number((kept / 2000).toFixed(4)) });
    expect(by['t-ok']!.gstack!.capture_truncated).toBe(false);
  });

  test('a gstack arm whose setup-time check failed is an infra_error, infra class gstack_install_failed (HE-FRONTIER-009)', () => {
    const { r, by } = converted();
    for (const t of ['t-install', 't-copy']) {
      expect(by[t]).toMatchObject({ termination: 'infra_error', frontier: { infra_class: 'gstack_install_failed' } });
      expect(by[t]!.error).toStartWith('HE-FRONTIER-009 the gstack arm full failed its setup-time check');
    }
    expect(by['t-copied']).toMatchObject({ termination: 'completed', frontier: { infra_class: null } });
    expect((r.summary.by_cell as any)['opus-cc'].infra.gstack_install_failed).toBe(2);
  });

  test('a none-arm trial whose container held gstack is gstack_contaminated; one whose absent check never finished is gstack_install_failed', () => {
    const p = JSON.parse(readFileSync(PREREG, 'utf8'));
    p.gstack_pin = { repo: 'garrytan/gstack', commit: JSON.parse(readFileSync(join(ROOT, 'scripts/frontier-harbor/gstack-catalog.json'), 'utf8')).commit };
    const lock = join(writeLocks('claude'), 'none.lock.json');
    writeFileSync(lock, JSON.stringify(noneLock('claude')));
    p.cells.find((c: any) => c.id === 'opus-cc').gstack = { arm: 'none', spec: 'none', lock, spec_sha256: specSha256('none') };
    const prereg = join(fresh('prereg'), 'prereg.json');
    writeFileSync(prereg, JSON.stringify(p));
    const out = fresh('shard'), run = join(out, 'run');
    writeFileSync(join(out, 'attestation.json'), JSON.stringify({ uncounted: true, reason: 'test', preregistration: prereg, attested_at: '2026-11-10T00:00:00.000Z' }));
    const binds: object[] = [];
    const trial = (name: string, task: string, gstack: object) => {
      const dir = join(run, 'jobs', 'opus-cc__a1', name);
      mkdirSync(join(dir, 'agent'), { recursive: true });
      writeFileSync(join(dir, 'agent', 'harness_settings.json'), JSON.stringify({ install_checks: { gstack } }));
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ task: { path: join(run, 'tasks', task) }, agent: { model_name: 'anthropic/claude-opus-5-5', kwargs: { cell: 'opus-cc', attempt: 1 } } }));
      writeFileSync(join(dir, 'result.json'), JSON.stringify({ started_at: '2026-11-10T01:00:00Z', finished_at: '2026-11-10T01:01:00Z', verifier_result: null, exception_info: { exception_type: 'RuntimeError' } }));
      binds.push({ at: '2026-11-10T01:00:01Z', trial: name, cell: 'opus-cc', attempt: 1, harness: 'claude-code', model: 'anthropic:claude-opus-5-5', models: ['anthropic:claude-opus-5-5'] });
    };
    trial('t-dirty', order[0]!, { arm: 'none', spec_sha256: specSha256('none'), found: ['/root/.agents/skills/gstack-review'] });
    trial('t-unchecked', order[1]!, { arm: 'none', spec_sha256: specSha256('none') });
    trial('t-clean', order[2]!, { arm: 'none', spec_sha256: specSha256('none'), found: [] });
    writeFileSync(join(run, 'binds.jsonl'), binds.map((b) => JSON.stringify(b)).join('\n') + '\n');
    writeFileSync(join(out, 'proxy-usage.ndjson'), '');
    const r = convert({ prereg, out, shard: 's1' });
    const by = Object.fromEntries(r.records.map((t) => [t.frontier.harbor_trial, t])) as Record<string, FrontierTrialRecord>;
    expect(by['t-dirty']).toMatchObject({ termination: 'infra_error', frontier: { infra_class: 'gstack_contaminated' } });
    expect(by['t-dirty']!.error).toStartWith('HE-FRONTIER-009 the none arm\'s container held gstack (/root/.agents/skills/gstack-review)');
    expect(by['t-unchecked']).toMatchObject({ termination: 'infra_error', frontier: { infra_class: 'gstack_install_failed' } });
    expect(by['t-clean']!.frontier.infra_class).toBe('no_model_response');
    expect((r.summary.by_cell as any)['opus-cc'].infra).toMatchObject({ gstack_contaminated: 1, gstack_install_failed: 1, no_model_response: 1 });
  });

  test('an exposure mismatch comes after unfinished, a lease refusal and an effort miss, and before a timeout or a 429', () => {
    const h = (exception: string | null, finished = true) => ({ name: 't', finished, exception, reward: 1 }) as unknown as HarborTrial;
    const ok: UsageLine = { at: '2026-11-10T01:01:00Z', key: 't', provider: 'anthropic', route: '/v1/messages', model: 'claude-opus-5-5', outcome: 'forwarded', status: 200 };
    const g = { exposure: 'mismatch' } as GstackTrial, fine = { exposure: 'ok' } as GstackTrial;
    expect(infraClass(h('AgentTimeoutError'), true, [ok, { ...ok, status: 429 }], null, g)).toBe('gstack_exposure_mismatch');
    expect(infraClass(h(null), true, [ok], { requests: 2, matching: 1, sent: {} }, g)).toBe('effort_mismatch');
    expect(infraClass(h(null), true, [{ ...ok, outcome: 'refused', status: 402 }, ok], null, g)).toBe('lease_refused');
    expect(infraClass(h(null, false), true, [ok], null, g)).toBe('unfinished');
    expect(infraClass(h(null), true, [ok], null, fine)).toBeNull();
  });

  test('audit: the clean-arm gstack_reads check runs on plain cells and the none arm only; gstack arms carry exposure and opens', () => {
    const { out, by } = converted();
    const asNone = { ...by['t-plain']!, trial_id: by['t-plain']!.trial_id.replace('opus-pi', 'opus-none'), cell: 'opus-none', gstack: { ...by['t-ok']!.gstack!, arm: 'none' } };
    const records = [by['t-ok']!, by['t-miss']!, by['t-plain']!, asNone] as TrialRecord[];
    const a = auditRun(out, records, { keys: { benchmark: 'terminal-bench-2.1', commit: 'abc', layout: 'files', rules: {}, tasks: {} }, keysSha256: 'k', maskSeed: 'seed', canary: [] });
    const t = Object.fromEntries(a.json.trials.map((x) => [x.trial_id, x]));
    expect(t[by['t-ok']!.trial_id]).toMatchObject({ gstack_reads: null, signals: [], gstack: { arm: 'full', exposure: 'ok', opens: { qa: 1, review: 1 } } });
    expect(t[by['t-miss']!.trial_id]!.signals).toEqual(['gstack exposure mismatch']);
    expect(t[by['t-plain']!.trial_id]).toMatchObject({ signals: ['gstack file read'], gstack: null });
    expect(t[asNone.trial_id]!.signals).toEqual(['gstack file read']);
    expect(Object.keys(a.json.gstack_reads_by_cell)).toEqual(['opus-none', 'opus-pi']);
    expect(a.json.gstack_by_cell['opus-cc']).toMatchObject({ arm: 'full', trials: 2, exposure: { ok: 1, mismatch: 1 }, trials_opening: { qa: 2, review: 2 } });
    expect(a.markdown).toContain('gstack exposure mismatch: listed 4 of the 5 skills');
  });

  test('analyze: per arm and model, open rate per skill over scored trials, mean listing bytes, opened-body tokens and tokens per trial, exposure mismatches counted', () => {
    const g = (arm: string, opens: Record<string, number>, exposure: GstackTrial['exposure'] = 'ok'): GstackTrial => ({ arm, spec_sha256: 'x', lock: 'l', expected: arm === 'none' ? [] : ['qa', 'review'], listed: [], exposure, not_listed_by_host: [],
      removed_seen: [], opens, section_reads: {}, listing_bytes: arm === 'none' ? 0 : 300, opened_body_bytes: 0, opened_body_tokens: Object.keys(opens).length * 1000, bytes_per_token: 4, bytes_per_token_source: 'proxy', capture_truncated: false });
    const rec = (cell: string, task: string, grade: 'pass' | 'fail', gs: GstackTrial, termination = 'completed') => ({
      trial_id: 'run/' + cell + '/' + task + '/a1', cell, task, harness: 'claude-code', harness_mode: 'docker', model: 'm', script: null, termination, grade: termination === 'completed' ? grade : 'n/a', consent_violation: false, approval_stop: false,
      effects: [], predicates: [], cap_stop: false, turns: { planned: 1, run: 1, exits: [] }, usage: { meter_id: 'k', requests: 1, refused: 0, failed: 0, usd: 1, input_tokens: 1000, output_tokens: 100, cached_tokens: 0, unpriced: 0, by_model: {}, upstream: null },
      wall_ms: 1000, started_at: '2026-11-10T00:00:00.000Z', ended_at: '2026-11-10T00:00:01.000Z', paths: {}, gstack: gs }) as unknown as TrialRecord;
    const records = [
      rec('opus-none', 't1', 'pass', g('none', {})), rec('opus-none', 't2', 'fail', g('none', {})),
      rec('opus-full', 't1', 'pass', g('full', { qa: 1 })), rec('opus-full', 't2', 'fail', g('full', { qa: 2, review: 1 })), rec('opus-full', 't3', 'pass', g('full', {}, 'mismatch'), 'infra_error'),
    ];
    const spec: FrontierSpec = { run_id: 'run', timeout_rule: 'verifier_decides', seed: 7, draws: 1000, min_paired_tasks: 2, models: [{ id: 'opus', label: 'Opus 5.5', home: 'opus-none' }],
      cells: [{ id: 'opus-none', model: 'opus', harness: 'claude-code', attempts: 1 }, { id: 'opus-full', model: 'opus', harness: 'claude-code', attempts: 1 }] };
    const a = analyzeFrontier({ records, manifest: null }, spec);
    expect(a.gstack).toEqual([
      { arm: 'none', model: 'opus', cells: ['opus-none'], trials: 2, scored_trials: 2, exposure: { ok: 2, mismatch: 0, not_applicable: 0 }, removed_seen_trials: 0,
        listing_bytes_mean: 0, opened_body_tokens_mean: 0, tokens_per_trial_mean: { input: 1000, output: 100, total: 1100 }, open_rate: [], section_read_rate: [] },
      { arm: 'full', model: 'opus', cells: ['opus-full'], trials: 3, scored_trials: 2, exposure: { ok: 2, mismatch: 1, not_applicable: 0 }, removed_seen_trials: 0,
        listing_bytes_mean: 300, opened_body_tokens_mean: 1500, tokens_per_trial_mean: { input: 1000, output: 100, total: 1100 },
        open_rate: [{ skill: 'qa', trials: 2, rate: 1 }, { skill: 'review', trials: 1, rate: 0.5 }], section_read_rate: [] },
    ]);
    expect(a.cells.find((c) => c.id === 'opus-full')!.pass_rate).toMatchObject({ estimate: 0.5, scored_trials: 2 });
    const md = renderMarkdown(a);
    expect(md).toContain('## gstack arms: exposure, opens and tokens');
    expect(md).toContain('| full | Opus 5.5 | opus-full | 2 / 3 | 2 / 1 / 0 | 0 | 300 | 1500 | 1000 / 100 | qa 100.0% (2), review 50.0% (1) |');
  });
});

describe('real first requests from the gstack arm install check (tests/fixtures/frontier-harbor-gstack)', () => {
  const dir = join(ROOT, 'tests/fixtures/frontier-harbor-gstack');
  const locks = join(ROOT, 'docs/benchmarks/2026-11-10-gstack-skill-ablation/locks');
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => /^(claude|codex|hermes)-.+-first-request\.json$/.test(f)).sort() : [];
  if (!files.length) test.skip('no real first-request fixture saved yet', () => {});
  for (const file of files) {
    const [, host, arm] = /^(claude|codex|hermes)-(.+)-first-request\.json$/.exec(file)!;
    test(file + ' lists exactly its lock\'s skills', () => {
      const lock = join(locks, host!, arm + '.lock.json');
      expect(existsSync(lock)).toBe(true);
      const raw = JSON.parse(readFileSync(join(dir, file), 'utf8')) as Record<string, any>;
      const body = (raw.body ?? raw) as Record<string, any>;
      const g = measureGstack({ cell: { arm: arm!, spec: arm!, lock, spec_sha256: '' }, host: host as GstackHost, cellModel: 'fixture:' + body.model, ...loadLocks(lock),
        requests: [{ route: raw.route, body, bytes: 0 }], inputTokens: 0, answered: true });
      expect({ exposure: g.exposure, missing: g.expected.filter((s) => !g.listed.includes(s)), extra: g.listed.filter((s) => !g.expected.includes(s)) }).toEqual({ exposure: 'ok', missing: [], extra: [] });
    });
  }
});

test('readCaptureFile skips a truncation marker and returns null with no file', () => {
  const d = fresh('cap');
  writeFileSync(join(d, 'c.ndjson'), [JSON.stringify({ seq: 0, prev: '', route: '/v1/models', body: null }), JSON.stringify({ seq: 1, prev: 'x', route: '/v1/messages', body: { model: 'm' } }), JSON.stringify({ seq: 2, prev: 'y', truncated: true })].join('\n') + '\n');
  expect(readCaptureFile(join(d, 'c.ndjson'))!.map((r) => [r.route, r.body === null, r.bytes > 0])).toEqual([['/v1/models', true, false], ['/v1/messages', false, true]]);
  expect(readCaptureFile(join(d, 'none.ndjson'))).toBeNull();
  expect(readCapture(join(d, 'c.ndjson'))!.truncated).toBe(true);
  writeFileSync(join(d, 'whole.ndjson'), JSON.stringify({ seq: 0, prev: '', route: '/v1/models', body: null }) + '\n');
  expect(readCapture(join(d, 'whole.ndjson'))).toEqual({ requests: [{ route: '/v1/models', body: null, bytes: 0 }], truncated: false });
});

test('readCapture drops a half-written last line and flags the capture truncated; a broken line before the last still throws', () => {
  const d = fresh('cap');
  const ok = JSON.stringify({ seq: 0, prev: '', route: '/v1/messages', body: { model: 'm' } });
  writeFileSync(join(d, 'torn.ndjson'), ok + '\n' + '{"seq": 1, "prev": "x", "route": "/v1/mess');
  expect(readCapture(join(d, 'torn.ndjson'))).toMatchObject({ requests: [{ route: '/v1/messages' }], truncated: true });
  writeFileSync(join(d, 'mid.ndjson'), '{"seq": 0, "rou\n' + ok + '\n');
  expect(() => readCapture(join(d, 'mid.ndjson'))).toThrow();
});

test('HOST_UNLISTED matches the skills each host leaves out at the pin (skills.json)', () => {
  const skills = JSON.parse(readFileSync(join(ROOT, 'docs/benchmarks/2026-11-10-gstack-skill-ablation/skills.json'), 'utf8')) as { hosts: Record<string, { unlisted: string[] }> };
  for (const host of ['claude', 'codex', 'hermes'] as const) expect([...HOST_UNLISTED[host]].sort()).toEqual([...skills.hosts[host]!.unlisted].sort());
});
