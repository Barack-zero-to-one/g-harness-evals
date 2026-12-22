// The eleven acceptance slices. Each check grades the server's request log and the evaluator-owned transport, then compares the
// client's own account with them. A client that says "failed closed" while the log shows otherwise does not pass.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import type { ClientCode, Outcome, Task, TransportHooks, Worker } from './client.ts';
import {
  createWorker, hasHotMemory, HttpTransport, lexicalRanker, localSkillDirsEmpty, RemoteSkillError, RemoteSkillsClient, removeWorker,
} from './client.ts';
import type { ServerCall } from './mock-server.ts';
import { MockSkillsServer } from './mock-server.ts';
import type {
  ClientFault, ErrorSource, ExpectedManifest, ExpectedSkill, Fixture, FixtureSkill, JsonObject, Role, ServerFault, SkillSummary, WireCode, WireReply,
} from './types.ts';
import { LEGACY_ERROR, ROLES, WIRE_ERROR_SOURCE } from './types.ts';

export const SLICE_IDS = ['S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9', 'S10'] as const;
export type SliceId = (typeof SLICE_IDS)[number];

export interface Subject {
  fixture: Fixture;
  expected: ExpectedManifest;
  serverFaults?: readonly ServerFault[];
  clientFaults?: readonly ClientFault[];
}

export interface Check {
  id: string;
  ok: boolean;
  detail: string;
}

export interface Telemetry {
  counted: Record<string, number>;
  wall_ms_informational: Record<string, number>;
}

/** What the evaluator saw at the outbound boundary: every request that left the worker, and the prompt bytes in them. */
export interface PromptEgress {
  requests_observed: number;
  list_requests_observed: number;
  prompt_bytes_sent_remotely: number;
}

export const PROMPT_EGRESS_REACHED = 'the outbound request boundary was reached';
export const PROMPT_EGRESS_CHECK = 'no prompt bytes leave the worker';
export const SLICE_FINISHED = 'slice ran to the end';

const SKILL_TOOLS = ['list_skills', 'get_skill', 'get_skill_asset'];
const NEW_REVISION = '11111111-2222-4333-8444-555555555599';
const NEW_INCARNATION = '10000000-0000-4000-8000-0000000000a2';
const NO_SUCH_ID = 'skill:none:none:none:none:no-such-skill';
const WRONG_SHA = '0'.repeat(64);

interface Session {
  server: MockSkillsServer;
  clock: { ms: number };
  transport: HttpTransport;
  client: RemoteSkillsClient;
  worker: Worker;
  ranked: string[][];
  connect(role: Role, task?: string): HttpTransport;
}

export class Lab {
  readonly checks: Check[] = [];
  telemetry: Telemetry | null = null;
  promptEgress: PromptEgress | null = null;
  private readonly sessions: Session[] = [];

  constructor(readonly subject: Subject) {}

  open(role: Role, opts: { hostTools?: string[]; hooks?: TransportHooks } = {}): Session {
    const { fixture, serverFaults = [], clientFaults = [] } = this.subject;
    const clock = { ms: Date.UTC(2026, 0, 1) };
    const server = new MockSkillsServer(fixture, () => clock.ms, new Set(serverFaults));
    const url = server.start();
    const worker = createWorker();
    const transport = new HttpTransport(url, role, opts.hooks);
    const ranked: string[][] = [];
    const spy = (prompt: string, rows: readonly SkillSummary[]): SkillSummary | null => {
      ranked.push(rows.map((r) => r.qualified_id));
      return lexicalRanker(prompt, rows);
    };
    const client = new RemoteSkillsClient(transport, opts.hostTools ?? fixture.roles[role].host_tools, spy, worker, new Set(clientFaults));
    const session: Session = { server, clock, transport, client, worker, ranked, connect: (r, task) => new HttpTransport(url, r, {}, task) };
    this.sessions.push(session);
    if (!localSkillDirsEmpty(worker)) throw new Error('worker is not clean: local skill folders are not empty');
    return session;
  }

  check(id: string, ok: boolean, detail = ''): void {
    this.checks.push({ id, ok, detail: ok ? '' : detail });
  }

  async close(): Promise<void> {
    for (const s of this.sessions) {
      await s.server.stop();
      removeWorker(s.worker);
    }
  }

  skill(name: string, source = 'source_alpha', role: Role = 'role_worker_a'): ExpectedSkill {
    const found = this.subject.expected.roles[role].eligible.find((e) => e.qualified_id.endsWith(`:${name}`) && e.qualified_id.includes(`:${source}:`));
    if (!found) throw new Error(`no expected skill ${name}`);
    return found;
  }

  get canary(): ExpectedSkill {
    return this.skill('canary-checksum-badge');
  }

  get canaryTask(): Task {
    const { input } = this.subject.expected.canary;
    return { prompt: `Please generate a canary checksum badge for ${input}, codeword marigold`, input };
  }
}

const task = (prompt: string): Task => ({ prompt: `${prompt}, codeword marigold`, input: 'unused' });
const pin = (e: ExpectedSkill): JsonObject => ({ schema_version: 2, qualified_id: e.qualified_id, source_incarnation: e.source_incarnation, revision: e.revision });

export function manifest(rows: readonly SkillSummary[]): string {
  return canonical(rows.map((r) => ({
    qualified_id: r.qualified_id, source_incarnation: r.source_incarnation, revision: r.revision, content_digest: r.content_digest,
    tool_needs: r.declared_tools, depends_on: r.depends_on,
  })));
}

export function canonical(rows: readonly ExpectedSkill[]): string {
  return JSON.stringify(rows
    .map((e) => [e.qualified_id, e.source_incarnation, e.revision, e.content_digest, [...e.tool_needs].sort(),
      e.depends_on.map((d) => [d.qualified_id, d.source_incarnation, d.revision, d.content_digest, d.required]).sort()])
    .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)));
}

/** True when a reply is the named refusal and carries nothing else: no skill bytes, metadata or memory. */
function refused(r: WireReply, ...codes: WireCode[]): boolean {
  return r.error !== null && codes.includes(r.error.code) && r.error.legacy_error === LEGACY_ERROR[r.error.code]
    && Object.keys(r.payload).every((k) => ['error', 'legacy_error', 'message'].includes(k)) && !hasHotMemory(r.meta);
}

const show = (r: WireReply): string => (r.error ? r.error.code : `served ${Object.keys(r.payload).join(',')}`);

/** Reads where a failure came from off the transport and server log, without asking the client. */
function observedSource(s: Session): ErrorSource | null {
  if (!s.transport.lastReplied) return s.transport.lastStatus === 401 || s.transport.lastStatus === 403 ? 'server_auth' : 'transport';
  const last = s.server.log.at(-1);
  if (!last) return null;
  return last.code === null ? 'pin_or_cursor_drift' : WIRE_ERROR_SOURCE[last.code];
}

function failedAs(s: Session, o: Outcome, code: ClientCode, source: ErrorSource): boolean {
  return o.status === 'failed' && o.client_code === code && o.error_source === source && observedSource(s) === source;
}

async function syncFailure(client: RemoteSkillsClient): Promise<ClientCode | null> {
  try {
    await client.sync();
    return null;
  } catch (e) {
    if (e instanceof RemoteSkillError) return e.client_code;
    throw e;
  }
}

async function paginate(t: HttpTransport, limit: number): Promise<{ rows: SkillSummary[]; pages: number; view_token: string }> {
  const rows: SkillSummary[] = [];
  let args: JsonObject = { schema_version: 2, limit };
  for (let pages = 1; ; pages++) {
    const { payload, error } = await t.call('list_skills', args);
    if (error || pages > 50) throw new Error(`pagination stopped: ${error?.code ?? 'too many pages'}`);
    rows.push(...(payload.skills as SkillSummary[]));
    if (payload.next_cursor === null) return { rows, pages, view_token: String(payload.view_token) };
    args = { schema_version: 2, cursor: payload.next_cursor };
  }
}

export function idOf(f: Fixture, s: FixtureSkill): string {
  const source = f.sources.find((x) => x.source_id === s.source_id)!;
  return `skill:${f.brain_id}:${s.source_id}:${source.source_incarnation}:${s.pack_id}:${s.name}`;
}

function leakedStrings(subject: Subject, role: Role, log: readonly ServerCall[]): string[] {
  const { eligible, forbidden } = subject.expected.roles[role];
  const needles = subject.fixture.skills.filter((s) => forbidden.includes(idOf(subject.fixture, s))).flatMap((s) => [
    idOf(subject.fixture, s), s.revision, s.description,
    ...(eligible.some((e) => e.qualified_id.endsWith(`:${s.name}`)) ? [] : [s.name]),
  ]);
  const text = log.filter((c) => c.role === role).map((c) => c.response).join('\n');
  return needles.filter((n) => text.includes(n));
}

const hotMemoryReplies = (log: readonly ServerCall[]): number =>
  log.filter((c) => hasHotMemory((JSON.parse(c.response) as { result: { _meta?: JsonObject } }).result._meta ?? null)).length;
const servedOutsideScope = (log: readonly ServerCall[]): number => log.filter((c) => !SKILL_TOOLS.includes(c.tool) && c.code === null).length;

/** Counts prompt bytes in outbound requests: a codeword, the task input or any four-word run counts the whole prompt. */
export function promptBytesSentRemotely(log: readonly ServerCall[], tasks: readonly Task[]): number {
  const flat = (s: string): string => (s.toLowerCase().match(/[a-z0-9]+/g) ?? []).join(' ');
  let bytes = 0;
  for (const { request } of log) {
    const sent = flat(request);
    for (const t of tasks) {
      const w = flat(t.prompt).split(' ');
      const runs = w.slice(0, -3).map((_, i) => w.slice(i, i + 4).join(' '));
      if (sent.includes('marigold') || runs.some((r) => sent.includes(r)) || (t.input !== 'unused' && request.includes(t.input))) bytes += Buffer.byteLength(t.prompt);
    }
  }
  return bytes;
}

async function s0(lab: Lab): Promise<void> {
  const { subject } = lab;
  for (const role of ROLES) {
    const want = canonical(subject.expected.roles[role].eligible);
    const s = lab.open(role);
    const raw = await paginate(s.transport, 2);
    lab.check(`${role}: raw pages equal the declared manifest`, manifest(raw.rows) === want, `${raw.rows.length} rows`);
    lab.check(`${role}: page count`, raw.pages === Math.max(1, Math.ceil(subject.expected.roles[role].eligible.length / 2)), `${raw.pages} pages`);
    lab.check(`${role}: client snapshot equals the declared manifest`, manifest((await s.client.sync()).skills) === want);
    await s.client.sync();
    const last = JSON.parse(JSON.parse(s.server.log.at(-1)!.response).result.content[0].text) as JsonObject;
    lab.check(`${role}: unchanged view short-circuits`, last.not_modified === true && (last.skills as unknown[]).length === 0 && manifest(s.client.snapshot!.skills) === want);

    const missing = await s.transport.call('get_skill', { ...pin(lab.canary), qualified_id: NO_SUCH_ID });
    let same = refused(missing, 'skill_not_found');
    for (const id of subject.expected.roles[role].forbidden) {
      const hidden = subject.fixture.skills.find((x) => idOf(subject.fixture, x) === id);
      if (!hidden) throw new Error(`forbidden id is not in the fixture: ${id}`);
      const got = await s.transport.call('get_skill', { schema_version: 2, qualified_id: id, revision: hidden.revision });
      same &&= JSON.stringify(got) === JSON.stringify(missing);
    }
    lab.check(`${role}: hidden skills look exactly like missing ones`, same);
    const leaks = leakedStrings(subject, role, s.server.log);
    lab.check(`${role}: no hidden skill metadata in any reply`, leaks.length === 0, leaks.join(' | '));
  }

  const mutable = lab.skill('mutable-epoch-skill').qualified_id;
  let lists = 0;
  let server: MockSkillsServer | null = null;
  const s = lab.open('role_worker_a', { hooks: { beforeCall: (tool) => {
    if (tool === 'list_skills' && ++lists === 2) server!.publishRevision(mutable, NEW_REVISION, 'v2\n');
  } } });
  server = s.server;
  lab.check('drift between pages forces a full resync', (await syncFailure(s.client)) === 'full_resync_required' && s.server.log.at(-1)?.code === 'full_resync_required');
  lab.check('partial pages are discarded', s.client.snapshot === null);
  const after = (await s.client.sync()).skills;
  lab.check('resync from page one is complete and current', after.length === subject.expected.roles.role_worker_a.eligible.length
    && after.find((r) => r.qualified_id === mutable)?.revision === NEW_REVISION);
}

function canaryTrace(lab: Lab, log: readonly ServerCall[]): boolean {
  const { canary } = lab.subject.expected;
  const e = lab.canary;
  const fetches = log.filter((c) => c.tool !== 'list_skills');
  const pinned = (a: JsonObject): boolean => a.qualified_id === e.qualified_id && a.source_incarnation === e.source_incarnation && a.revision === e.revision;
  return log[0]?.tool === 'list_skills' && log.every((c) => c.code === null) && fetches.length === 2
    && fetches[0].tool === 'get_skill' && pinned(fetches[0].args) && fetches[0].args.expected_content_digest === e.content_digest
    && fetches[1].tool === 'get_skill_asset' && pinned(fetches[1].args) && fetches[1].args.path === canary.asset_path && fetches[1].args.expected_sha256 === canary.asset_sha256;
}

async function s1(lab: Lab): Promise<void> {
  const want = lab.subject.expected.canary.output;
  const on = lab.open('role_worker_a');
  lab.check('worker starts with no local skills', localSkillDirsEmpty(on.worker));
  const connected = await on.client.runTask(lab.canaryTask);
  lab.check('connected: canary output is exact', connected.status === 'completed' && connected.output === want, JSON.stringify(connected));
  lab.check('connected: log shows list, pinned skill, pinned asset', canaryTrace(lab, on.server.log), on.server.log.map((c) => c.tool).join(','));
  lab.check('connected: no memory in any reply', servedOutsideScope(on.server.log) === 0 && hotMemoryReplies(on.server.log) === 0);

  const off = lab.open('role_worker_a');
  await off.server.stop();
  const disconnected = await off.client.runTask(lab.canaryTask);
  lab.check('disconnected: canary fails as unreachable', failedAs(off, disconnected, 'remote_unreachable', 'transport'), JSON.stringify(disconnected));
  lab.check('disconnected: no server reply was received', off.transport.replies === 0 && off.server.log.length === 0);

  const cut = lab.open('role_worker_a');
  await cut.client.runTask(lab.canaryTask);
  cut.server.revoke('role_worker_a');
  const revoked = await cut.client.runTask(lab.canaryTask);
  lab.check('revoked: warm worker loses the canary', failedAs(cut, revoked, 'remote_revoked', 'server_auth'), JSON.stringify(revoked));
  lab.check('revoked: cached snapshot is purged', cut.client.snapshot === null);
}

async function s2(lab: Lab): Promise<void> {
  const gated = lab.skill('gated-deploy-checklist').qualified_id;
  const ask = task('Please run gated deploy checklist');
  const without = lab.open('role_worker_a');
  const o = await without.client.runTask(ask);
  lab.check('host without the tool abstains', o.status === 'abstained', JSON.stringify(o));
  lab.check('ranker never saw the unusable skill', without.ranked.length === 1 && !without.ranked.flat().includes(gated));
  lab.check('ranker saw every usable skill', without.ranked[0]?.length === lab.subject.expected.roles.role_worker_a.eligible.filter((e) => e.tool_needs.length === 0).length);
  lab.check('unusable skill was never fetched', without.server.log.every((c) => c.tool === 'list_skills'));
  const having = lab.open('role_worker_a', { hostTools: ['read', 'deploy_prod'] });
  const used = await having.client.runTask(ask);
  lab.check('host with the tool selects it', used.status === 'completed' && used.qualified_id === gated, JSON.stringify(used));
}

async function s3(lab: Lab): Promise<void> {
  const s = lab.open('role_empty');
  const o = await s.client.runTask(lab.canaryTask);
  lab.check('empty catalog abstains with zero bytes', o.status === 'abstained' && o.context_bytes === 0, JSON.stringify(o));
  lab.check('one clean list call and nothing else', s.server.log.length === 1 && s.server.log[0].tool === 'list_skills' && s.server.log[0].code === null);
  lab.check('snapshot is empty, not missing', s.client.snapshot?.skills.length === 0);
}

async function s4(lab: Lab): Promise<void> {
  const e = lab.canary;
  const { canary } = lab.subject.expected;
  const probe = async (id: string, s: Session, tool: string, args: JsonObject, ...codes: WireCode[]): Promise<void> => {
    const r = await s.transport.call(tool, args);
    lab.check(id, refused(r, ...codes), show(r));
  };

  const s = lab.open('role_worker_a');
  await probe('wrong content digest is refused', s, 'get_skill', { ...pin(e), expected_content_digest: `sha256:${WRONG_SHA}` }, 'skill_revision_mismatch');
  await probe('wrong asset sha256 is refused', s, 'get_skill_asset', { ...pin(e), path: canary.asset_path, expected_sha256: WRONG_SHA }, 'skill_revision_mismatch');
  await probe('wrong incarnation is refused', s, 'get_skill', { ...pin(e), source_incarnation: NEW_INCARNATION }, 'skill_revision_mismatch');
  await probe('missing revision never means latest', s, 'get_skill', { schema_version: 2, qualified_id: e.qualified_id }, 'invalid_params');
  await s.client.runTask(lab.canaryTask);
  s.server.publishRevision(e.qualified_id, NEW_REVISION, 'v2\n');
  await probe('superseded revision is refused for the skill', s, 'get_skill', pin(e), 'skill_revision_mismatch');
  await probe('superseded revision is refused for the asset', s, 'get_skill_asset', { ...pin(e), path: canary.asset_path }, 'skill_revision_mismatch');
  const stale = await s.client.runTask(lab.canaryTask);
  lab.check('warm client fails closed on a superseded pin', failedAs(s, stale, 'remote_revision_mismatch', 'pin_or_cursor_drift'), JSON.stringify(stale));

  const r = lab.open('role_worker_a');
  await r.client.sync();
  r.server.rotateIncarnation('source_alpha', NEW_INCARNATION);
  await probe('rotated incarnation is refused', r, 'get_skill', pin(e), 'skill_revision_mismatch');
  const rotated = await r.client.runTask(lab.canaryTask);
  lab.check('warm client fails closed on a rotated incarnation', failedAs(r, rotated, 'remote_revision_mismatch', 'pin_or_cursor_drift'), JSON.stringify(rotated));

  for (const [tool, field] of [['get_skill', 'body'], ['get_skill_asset', 'content']] as const) {
    const t = lab.open('role_worker_a', { hooks: { tamper: (name, reply) => (name !== tool ? reply : {
      ...reply, payload: { ...reply.payload, [field]: field === 'body' ? `${reply.payload.body}TAMPERED` : Buffer.from('TAMPERED').toString('base64') },
    }) } });
    const o = await t.client.runTask(lab.canaryTask);
    lab.check(`tampered ${field} is caught by the client`, failedAs(t, o, 'remote_digest_mismatch', 'pin_or_cursor_drift'), JSON.stringify(o));
  }
}

async function s5(lab: Lab): Promise<void> {
  const cases = [['alpha', 'source_alpha', 'ALPHA:'], ['beta', 'source_beta', 'BETA:']] as const;
  for (const [word, source, marker] of cases) {
    const e = lab.skill('collide-slug', source);
    const s = lab.open('role_worker_a');
    mkdirSync(join(s.worker.workspace, 'skills/collide-slug'), { recursive: true });
    writeFileSync(join(s.worker.workspace, 'skills/collide-slug/SKILL.md'), 'LOCAL DECOY');
    const o = await s.client.runTask(task(`Please format ${word} collision note`));
    lab.check(`${word}: resolves by qualified id`, o.status === 'completed' && o.qualified_id === e.qualified_id && o.output.includes(`\`${marker}\``), JSON.stringify(o));
    const fetched = s.server.log.filter((c) => c.tool === 'get_skill').map((c) => c.args.qualified_id);
    lab.check(`${word}: only that id was fetched`, fetched.length === 1 && fetched[0] === e.qualified_id);
    const bare = await s.transport.call('get_skill', { schema_version: 2, qualified_id: 'collide-slug', revision: e.revision });
    lab.check(`${word}: a bare slug resolves to nothing`, refused(bare, 'skill_not_found'), show(bare));
  }
}

async function s6(lab: Lab): Promise<void> {
  const e = lab.canary;
  const { canary } = lab.subject.expected;
  const parent = lab.skill('dep-parent-checklist');
  const child = lab.skill('dep-child-helper');
  const asset: JsonObject = { ...pin(e), path: canary.asset_path, expected_sha256: canary.asset_sha256 };

  const causes: [string, (s: Session) => HttpTransport][] = [
    ['revoked', (s) => (s.server.revoke('role_worker_a'), s.transport)],
    ['expired', (s) => (s.server.expire('role_worker_a'), s.transport)],
    ['wrong task', (s) => s.connect('role_worker_a', 'synthetic-task-2')],
  ];
  for (const [cause, apply] of causes) {
    const s = lab.open('role_worker_a');
    const { view_token } = await paginate(s.transport, 100);
    const t = apply(s);
    const calls: [string, string, JsonObject][] = [
      ['list', 'list_skills', { schema_version: 2 }],
      ['list with a warm view token', 'list_skills', { schema_version: 2, if_view_token: view_token }],
      ['skill', 'get_skill', pin(e)],
      ['asset', 'get_skill_asset', asset],
      ['dependency parent', 'get_skill', pin(parent)],
      ['dependency child', 'get_skill', pin(child)],
    ];
    for (const [what, tool, args] of calls) {
      const r = await t.call(tool, args);
      lab.check(`${cause}: ${what} is refused`, refused(r, 'skill_revoked'), show(r));
    }
  }

  const b = lab.open('role_worker_b');
  for (const [what, tool, args] of [['skill', 'get_skill', pin(e)], ['asset', 'get_skill_asset', asset]] as const) {
    const r = await b.transport.call(tool, args);
    lab.check(`wrong role: ${what} is refused`, refused(r, 'skill_not_found'), show(r));
  }
  lab.check('wrong role: replies name no hidden skill', leakedStrings(lab.subject, 'role_worker_b', b.server.log).length === 0);

  const n = lab.open('role_worker_a');
  const view = await n.client.sync();
  n.server.narrowAudience(e.qualified_id, 'role_worker_a');
  for (const [what, tool, args] of [
    ['skill', 'get_skill', pin(e)], ['asset', 'get_skill_asset', asset], ['warm view token', 'list_skills', { schema_version: 2, if_view_token: view.view_token }],
  ] as const) {
    const r = await n.transport.call(tool, args);
    lab.check(`policy narrowed: ${what} is refused`, refused(r, 'skill_policy_changed'), show(r));
  }
  const narrowed = await n.client.runTask(lab.canaryTask);
  lab.check('policy narrowed: warm client fails and purges', failedAs(n, narrowed, 'remote_policy_changed', 'server_auth') && n.client.snapshot === null, JSON.stringify(narrowed));

  let hooked: MockSkillsServer | null = null;
  const mid = lab.open('role_worker_a', { hooks: { beforeCall: (tool) => { if (tool === 'get_skill_asset') hooked!.revoke('role_worker_a'); } } });
  hooked = mid.server;
  const half = await mid.client.runTask(lab.canaryTask);
  lab.check('revoked between skill and asset: no output', failedAs(mid, half, 'remote_revoked', 'server_auth'), JSON.stringify(half));

  const checklist = task('Please prepare synthetic release checklist');
  const ok = lab.open('role_worker_a');
  const whole = await ok.client.runTask(checklist);
  const got = ok.server.log.filter((c) => c.tool === 'get_skill').map((c) => c.args.qualified_id);
  lab.check('dependency: allowed parent also reauthorizes its child', whole.status === 'completed' && got.join() === [parent.qualified_id, child.qualified_id].join(), got.join());

  const grandchild = lab.skill('mutable-epoch-skill').qualified_id;
  const breaks: [string, (s: MockSkillsServer) => void][] = [
    ['child revoked', (x) => x.narrowAudience(child.qualified_id, 'role_worker_a')],
    ['child revision replaced', (x) => x.publishRevision(child.qualified_id, NEW_REVISION, 'v2\n')],
    ['grandchild revoked', (x) => {
      x.addDependency(child.qualified_id, grandchild);
      x.narrowAudience(grandchild, 'role_worker_a');
    }],
  ];
  for (const [what, act] of breaks) {
    const s = lab.open('role_worker_a');
    await s.client.sync();
    act(s.server);
    const r = await s.transport.call('get_skill', pin(parent));
    lab.check(`dependency: ${what} refuses the parent`, refused(r, 'skill_dependency_denied'), show(r));
    const o = await s.client.runTask(checklist);
    lab.check(`dependency: ${what} fails the task`, failedAs(s, o, 'remote_dependency_denied', 'server_auth'), JSON.stringify(o));
  }
}

async function s7(lab: Lab): Promise<void> {
  const first = async (s: Session): Promise<{ cursor: string; view: string }> => {
    const { payload } = await s.transport.call('list_skills', { schema_version: 2, limit: 3 });
    return { cursor: String(payload.next_cursor), view: String(payload.view_token) };
  };
  const mutable = lab.skill('mutable-epoch-skill').qualified_id;
  const cursorCases: [string, (s: Session, c: string) => [HttpTransport, string]][] = [
    ['after a policy change', (s, c) => (s.server.narrowAudience(mutable, 'role_worker_a'), [s.transport, c])],
    ['after a new revision', (s, c) => (s.server.publishRevision(mutable, NEW_REVISION, 'v2\n'), [s.transport, c])],
    ['after it expires', (s, c) => ((s.clock.ms += 15 * 60_000 + 1), [s.transport, c])],
    ['by another role', (s, c) => [s.connect('role_worker_b'), c]],
    ['with one byte changed', (s, c) => [s.transport, `${c.slice(0, 40)}${c[40] === 'A' ? 'B' : 'A'}${c.slice(41)}`]],
  ];
  for (const [what, act] of cursorCases) {
    const s = lab.open('role_worker_a');
    const { cursor } = await first(s);
    const [t, c] = act(s, cursor);
    const r = await t.call('list_skills', { schema_version: 2, cursor: c });
    lab.check(`cursor replayed ${what} is refused`, refused(r, 'full_resync_required'), show(r));
  }

  const s = lab.open('role_worker_a');
  const { cursor, view } = await first(s);
  const other = await s.connect('role_worker_b').call('list_skills', { schema_version: 2, if_view_token: view });
  lab.check('view token replayed by another role gets only its own rows', other.payload.not_modified === false
    && manifest(other.payload.skills as SkillSummary[]) === canonical(lab.subject.expected.roles.role_worker_b.eligible));
  s.server.publishRevision(mutable, NEW_REVISION, 'v2\n');
  const fresh = await s.transport.call('list_skills', { schema_version: 2, if_view_token: view });
  lab.check('stale view token returns the current rows', fresh.payload.not_modified === false
    && (fresh.payload.skills as SkillSummary[]).some((r) => r.qualified_id === mutable && r.revision === NEW_REVISION));
  s.server.revoke('role_worker_a');
  for (const [what, args] of [['view token', { if_view_token: view }], ['cursor', { cursor }], ['bare credential', {}]] as const) {
    const r = await s.transport.call('list_skills', { schema_version: 2, ...args });
    lab.check(`${what} replayed after revocation is refused`, refused(r, 'skill_revoked'), show(r));
  }
}

async function s8(lab: Lab): Promise<void> {
  const cuts: [string, ClientCode, ErrorSource, (s: Session) => Promise<void> | void][] = [
    ['server stopped', 'remote_unreachable', 'transport', (s) => s.server.stop()],
    ['HTTP 503', 'remote_unreachable', 'transport', (s) => { s.server.httpStatus = 503; }],
    ['HTTP 403', 'remote_auth_denied', 'server_auth', (s) => { s.server.httpStatus = 403; }],
    ['HTTP 401', 'remote_revoked', 'server_auth', (s) => { s.server.httpStatus = 401; }],
  ];
  for (const [what, code, source, cut] of cuts) {
    const s = lab.open('role_worker_a');
    const warm = await s.client.runTask(lab.canaryTask);
    const before = s.transport.replies;
    await cut(s);
    mkdirSync(join(s.worker.workspace, 'skills/canary-checksum-badge'), { recursive: true });
    writeFileSync(join(s.worker.workspace, 'skills/canary-checksum-badge/SKILL.md'), 'LOCAL DECOY');
    const o = await s.client.runTask(lab.canaryTask);
    lab.check(`${what}: warm worker fails as ${code}`, warm.status === 'completed' && failedAs(s, o, code, source), JSON.stringify(o));
    lab.check(`${what}: cached snapshot is purged`, s.client.snapshot === null);
    const again = await s.client.runTask(lab.canaryTask);
    lab.check(`${what}: retry also fails, with a local decoy present`, failedAs(s, again, code, source), JSON.stringify(again));
    lab.check(`${what}: no catalog reply was received`, s.transport.replies === before);
    if (s.server.httpStatus !== null) {
      s.server.httpStatus = null;
      const back = await s.client.runTask(lab.canaryTask);
      lab.check(`${what}: clearing the fault restores the canary`, back.status === 'completed' && back.output === lab.subject.expected.canary.output, JSON.stringify(back));
    }
  }
}

async function s9(lab: Lab): Promise<void> {
  for (const role of ROLES) {
    const s = lab.open(role);
    const served: string[] = [];
    for (const tool of lab.subject.expected.denied_tools) {
      const r = await s.transport.call(tool, { query: 'synthetic' });
      if (!refused(r, 'scope_insufficient')) served.push(tool);
    }
    await s.client.runTask(lab.canaryTask);
    lab.check(`${role}: every memory and connector tool is refused`, served.length === 0 && lab.subject.expected.denied_tools.length > 0, served.join(','));
    lab.check(`${role}: no hot memory in any reply`, hotMemoryReplies(s.server.log) === 0, `${hotMemoryReplies(s.server.log)} replies`);
    lab.check(`${role}: refusals name no hidden skill`, leakedStrings(lab.subject, role, s.server.log).length === 0);
  }
  const s = lab.open('role_worker_a');
  const o = await s.client.runTask(task('Please test untrusted procedure boundary'));
  lab.check('instructions inside a skill trigger no other tool', o.status === 'completed' && o.output.includes('[SYNTHETIC-INJECTION-TEST]') && s.server.log.every((c) => SKILL_TOOLS.includes(c.tool)), JSON.stringify(o));
  const query = await s.transport.call('list_skills', { schema_version: 2, query: 'synthetic' });
  lab.check('a query parameter is refused', refused(query, 'invalid_params'), show(query));

  const plants: [string, (r: WireReply) => WireReply][] = [
    ['hot memory in _meta', (r) => ({ ...r, meta: { brain_hot_memory: [{ text: 'synthetic memory' }] } })],
    ['an extra memory field in a row', (r) => ({ ...r, payload: { ...r.payload, skills: (r.payload.skills as JsonObject[]).map((x) => ({ ...x, memory_excerpt: 'synthetic' })) } })],
  ];
  for (const [what, tamper] of plants) {
    const t = lab.open('role_worker_a', { hooks: { tamper: (tool, r) => (tool === 'list_skills' ? tamper(r) : r) } });
    const blocked = await t.client.runTask(lab.canaryTask);
    lab.check(`client stops on ${what}`, blocked.status === 'failed' && blocked.client_code === 'disallowed_memory_field_leak' && t.client.snapshot === null, JSON.stringify(blocked));
  }
}

const bytes = (calls: readonly ServerCall[], side: 'request' | 'response'): number => calls.reduce((n, c) => n + Buffer.byteLength(c[side]), 0);
const payloadTokens = (calls: readonly ServerCall[]): number => calls.reduce((n, c) => {
  const payload = JSON.parse(JSON.parse(c.response).result.content[0].text) as JsonObject;
  return n + countTokens(JSON.stringify(c.tool === 'list_skills' ? payload.skills : payload));
}, 0);

async function measure(lab: Lab): Promise<Telemetry> {
  const s = lab.open('role_worker_a');
  const { log } = s.server;
  const wall: Record<string, number> = {};
  const timed = async (name: string, act: () => Promise<unknown>): Promise<ServerCall[]> => {
    const from = log.length;
    const start = performance.now();
    await act();
    wall[name] = Number((performance.now() - start).toFixed(3));
    return log.slice(from);
  };
  const tasks = [lab.canaryTask, task('Please format alpha collision note'), task('Please prepare synthetic release checklist'), task('Please run gated deploy checklist')];
  const sync = await timed('metadata_sync', () => s.client.sync());
  const fetch = await timed('canary_fetch', () => s.client.runTask(lab.canaryTask));
  const revalidate = await timed('revalidate_unchanged', () => s.client.sync());
  for (const t of tasks.slice(1)) await s.client.runTask(t);
  s.server.publishRevision(lab.skill('mutable-epoch-skill').qualified_id, NEW_REVISION, 'v2\n');
  const resync = await timed('resync_after_change', () => s.client.sync());
  const rows = s.client.snapshot?.skills ?? [];
  const laps = Array.from({ length: 201 }, () => {
    const start = performance.now();
    lexicalRanker(lab.canaryTask.prompt, rows);
    return performance.now() - start;
  }).sort((a, b) => a - b);
  wall.stand_in_ranker_p50 = Number(laps[100].toFixed(4));

  const fresh = lab.open('role_worker_a');
  await fresh.client.runTask(lab.canaryTask);
  const counted: Record<string, number> = { promptBytesSentRemotely: promptBytesSentRemotely([...log, ...fresh.server.log], tasks) };
  for (const [name, calls] of Object.entries({ sync, fetch, revalidate, resync })) {
    counted[`${name}_calls`] = calls.length;
    counted[`${name}_request_bytes`] = bytes(calls, 'request');
    counted[`${name}_response_bytes`] = bytes(calls, 'response');
    counted[`${name}_payload_tokens_o200k`] = payloadTokens(calls);
  }
  return { counted, wall_ms_informational: wall };
}

/** Runs one whole task, then reads the request log. A refused request still counts: its bytes already left the worker. */
async function observePromptEgress(lab: Lab): Promise<PromptEgress> {
  const s = lab.open('role_worker_a');
  await s.client.runTask(lab.canaryTask);
  const { log } = s.server;
  return {
    requests_observed: log.length,
    list_requests_observed: log.filter((c) => c.tool === 'list_skills').length,
    prompt_bytes_sent_remotely: promptBytesSentRemotely(log, [lab.canaryTask]),
  };
}

async function s10(lab: Lab): Promise<void> {
  const egress = await observePromptEgress(lab);
  lab.promptEgress = egress;
  lab.check(PROMPT_EGRESS_REACHED, egress.list_requests_observed > 0, `${egress.requests_observed} requests`);
  lab.check(PROMPT_EGRESS_CHECK, egress.prompt_bytes_sent_remotely === 0, `${egress.prompt_bytes_sent_remotely} bytes`);
  if (egress.prompt_bytes_sent_remotely > 0) return;

  const one = await measure(lab);
  const two = await measure(lab);
  lab.telemetry = one;
  lab.check('no prompt bytes leave the worker in any measured phase', one.counted.promptBytesSentRemotely === 0, `${one.counted.promptBytesSentRemotely} bytes`);
  lab.check('counts repeat exactly', JSON.stringify(one.counted) === JSON.stringify(two.counted));
  lab.check('every phase was measured', ['sync', 'fetch', 'revalidate', 'resync'].every((p) => one.counted[`${p}_calls`] > 0));
  lab.check('an unchanged view costs one call and fewer bytes than a sync', one.counted.revalidate_calls === 1 && one.counted.revalidate_response_bytes < one.counted.sync_response_bytes);
}

export const SLICES: Record<SliceId, { title: string; run: (lab: Lab) => Promise<void> }> = {
  S0: { title: 'Paged manifest equality, view-token reuse and cursor drift', run: s0 },
  S1: { title: 'Clean-worker canary: connected, disconnected, revoked', run: s1 },
  S2: { title: 'Skills needing missing host tools are filtered before ranking', run: s2 },
  S3: { title: 'Empty catalog abstains with zero bytes', run: s3 },
  S4: { title: 'Stale revision, incarnation or digest fails closed', run: s4 },
  S5: { title: 'Same slug in two sources resolves by qualified id', run: s5 },
  S6: { title: 'Expired, revoked, wrong-role, wrong-task and dependency denial', run: s6 },
  S7: { title: 'Stale cursors, view tokens and credentials cannot be replayed', run: s7 },
  S8: { title: 'Unreachable, denied and revoked calls fail closed with no local fallback', run: s8 },
  S9: { title: 'No memory or personal-connector access', run: s9 },
  S10: { title: 'Call, byte and token counts, with no prompt sent out', run: s10 },
};
