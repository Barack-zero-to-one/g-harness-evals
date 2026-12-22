#!/usr/bin/env bun
// Runs the eleven slices against a real catalog server and a real client adapter, both on loopback. Every expected value comes
// from the catalog file's own allowlist and vector sections, never from a server reply.
//
//   bun runner/remote-skills-conformance/integration.ts --server <checkout> --adapter <built checkout> --fixture <catalog.json>
//     --database <throwaway test database url> --out <results.json>
//
// All adapter traffic crosses a front that this file owns. The front keeps the request log, and can answer 401, 403 or 5xx, stall,
// refuse connections or change a reply. Exit 0 = every check passed; 1 = at least one failed; 2 = bad arguments.

import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex } from './mock-server.ts';
import type { ServerCall } from './mock-server.ts';
import { subjectFromCatalog } from './run.ts';
import { canonical, idOf, manifest, promptBytesSentRemotely } from './slices.ts';
import type { Check, SliceId } from './slices.ts';
import type { ExpectedSkill, JsonObject, Role, SkillSummary } from './types.ts';
import { ROLES } from './types.ts';

const arg = (name: string): string => {
  const v = process.argv[process.argv.indexOf(`--${name}`) + 1];
  if (!process.argv.includes(`--${name}`) || !v) {
    console.error('usage: integration.ts --server <dir> --adapter <dir> --fixture <catalog.json> --database <url> --out <results.json>');
    process.exit(2);
  }
  return v;
};
const [G, K, FIXTURE_PATH, DATABASE, OUT] = ['server', 'adapter', 'fixture', 'database', 'out'].map(arg);
const rawFixture = readFileSync(FIXTURE_PATH, 'utf8');
const doc = JSON.parse(rawFixture);
const subject = subjectFromCatalog(doc);
const vectors = doc.mutation_and_failure_test_vectors;
const { seed, setPolicy, write, publish, live, BRAIN_ID } = await import(`${G}/test/fixtures/skills-read-brain.ts`);
const { isolatedPersistencePostgres } = await import(`${G}/test/helpers/persistence-postgres.ts`);
const { startServeHttp } = await import(`${G}/test/helpers/serve-http.ts`);
const { withEnv } = await import(`${G}/test/helpers/with-env.ts`);
const { disposePersistenceConsumer } = await import(`${G}/src/core/persistence/service.ts`);
const { RemoteSkillCatalogClient, resolveSkills } = await import(`${K}/packages/core/dist/resolver/index.js`);
const { runtime } = await import(`${K}/packages/core/test/runtime.mjs`);

// The server stores its brain id as a UUID, so the catalog's readable brain id is swapped for that UUID inside ids. Nothing else is.
const toLive = (id: string): string => live(id, { brain: { brain_id: subject.fixture.brain_id } });
const liveSkill = (e: ExpectedSkill): ExpectedSkill => ({ ...e, qualified_id: toLive(e.qualified_id), depends_on: e.depends_on.map((d) => ({ ...d, qualified_id: toLive(d.qualified_id) })) });
const expected = Object.fromEntries(ROLES.map((r) => [r, {
  eligible: subject.expected.roles[r].eligible.map(liveSkill), forbidden: subject.expected.roles[r].forbidden.map(toLive),
}])) as Record<Role, { eligible: ExpectedSkill[]; forbidden: string[] }>;
const FILE_KEYS = ['path', 'file_class', 'audience', 'media_type', 'size', 'sha256', 'depends_on', 'content_utf8'];
const seedSkill = (s: any): any => ({ ...s, files: s.files.map((f: any) => Object.fromEntries(FILE_KEYS.map((k) => [k, f[k]]))) });
const seedFixture = {
  brain: doc.brain, roles: doc.roles, published_skills: doc.published_skills.map(seedSkill), hidden_skills: doc.ineligible_hidden_skills.map(seedSkill),
  denied_tools: [], denied_connectors: [], vectors,
};
const allSkills = [...seedFixture.published_skills, ...seedFixture.hidden_skills];
const find = (name: string, source = 'source_alpha'): any => allSkills.find((s) => s.name === name && s.source_id === source)!;
const want = (name: string, source = 'source_alpha', role: Role = 'role_worker_a'): ExpectedSkill =>
  expected[role].eligible.find((e) => e.qualified_id.includes(`:${source}:`) && e.qualified_id.endsWith(`:${name}`))!;
const CANARY = want('canary-checksum-badge');
const { canary } = subject.expected;
const PROMPT = `Please generate a canary checksum badge for ${canary.input}, codeword marigold`;
const HOST_TOOLS = ['read'];
const ZERO = '0'.repeat(64);

type Mode = 'pass' | 'refused' | 'stall' | number;
interface Entry extends ServerCall { status: number | null; ms: number }
interface Reply { status: number; body: any; meta: JsonObject | null; code: string | null; legacy: string | null; text: string }
interface Failure { code: string; state: string; wire: string | null }

class Front {
  mode: Mode = 'pass';
  only: string | null = null;
  before: ((tool: string) => Promise<void> | void) | null = null;
  tamper: ((tool: string, payload: any, result: any) => void) | null = null;
  readonly log: Entry[] = [];
  private readonly http: ReturnType<typeof Bun.serve>;

  constructor(private readonly upstream: string) {
    this.http = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 60, fetch: (req) => this.handle(req) });
  }

  get url(): string {
    return this.mode === 'refused' ? 'http://127.0.0.1:9/mcp' : `http://127.0.0.1:${this.http.port}/mcp`;
  }

  stop(): Promise<void> {
    return this.http.stop(true);
  }

  private async handle(req: Request): Promise<Response> {
    const request = await req.text();
    const { name: tool, arguments: args } = JSON.parse(request).params;
    const entry: Entry = { role: req.headers.get('x-evaluator-role') as Role, tool, args, request, response: '', code: null, status: null, ms: 0 };
    this.log.push(entry);
    await this.before?.(tool);
    const mode = this.only === null || this.only === tool ? this.mode : 'pass';
    if (mode === 'stall') await Bun.sleep(1500);
    if (typeof mode === 'number') {
      entry.status = mode;
      return new Response(JSON.stringify({ error: 'synthetic refusal' }), { status: mode, headers: { 'content-type': 'application/json' } });
    }
    const start = performance.now();
    const res = await fetch(`${this.upstream}/mcp`, {
      method: 'POST', body: request,
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: req.headers.get('authorization') ?? '' },
    });
    let text = await res.text();
    if (!text.trim().startsWith('{')) text = text.split('\n').filter((l) => l.startsWith('data:')).at(-1)?.slice(5).trim() ?? text;
    if (this.tamper && res.ok) {
      const rpc = JSON.parse(text);
      const payload = JSON.parse(rpc.result.content[0].text);
      this.tamper(tool, payload, rpc.result);
      rpc.result.content[0].text = JSON.stringify(payload);
      if (rpc.result.structuredContent !== undefined) rpc.result.structuredContent = payload;
      text = JSON.stringify(rpc);
    }
    Object.assign(entry, { status: res.status, response: text, ms: performance.now() - start });
    return new Response(text, { status: res.status, headers: { 'content-type': 'application/json' } });
  }
}

interface Conn {
  role: Role;
  client: any;
  token: string;
  raw(tool: string, args: JsonObject): Promise<Reply>;
}

interface World {
  engine: any;
  front: Front;
  clientId: Record<Role, string>;
  root: string;
  connect(role: Role, opts?: JsonObject): Promise<Conn>;
  revoke(role: Role, on?: boolean): Promise<void>;
}

async function inWorld(run: (w: World) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'remote-skills-integration-'));
  const pg = await isolatedPersistencePostgres(DATABASE);
  try {
    await withEnv({ GBRAIN_HOME: join(root, 'seed'), DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const brain = await seed(pg.engine, root, seedFixture);
      const home = join(root, 'served');
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(join(home, '.gbrain/config.json'), JSON.stringify({ engine: 'postgres', database_url: pg.databaseUrl, embedding_disabled: true, mcp: { surface: 'full' } }), { mode: 0o600 });
      const env = { PATH: process.env.PATH ?? '', HOME: home, GBRAIN_HOME: home, GBRAIN_SKIP_STARTUP_HOOKS: '1' };
      const server = await startServeHttp({ cwd: home, env });
      const front = new Front(server.base);
      const connect = async (role: Role, opts: JsonObject = {}): Promise<Conn> => {
        const { id, secret } = brain.clients[role];
        const grant = await fetch(`${server.base}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'client_credentials', client_id: id, client_secret: secret }) });
        const token = ((await grant.json()) as any).access_token as string;
        let n = 0;
        const send = async (tool: string, args: JsonObject): Promise<{ status: number; text: string }> => {
          const res = await fetch(front.url, {
            method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-evaluator-role': role },
            body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name: tool, arguments: args } }),
          });
          return { status: res.status, text: await res.text() };
        };
        const transport = async (tool: string, args: JsonObject): Promise<{ call_id: string; result: unknown }> => {
          const { status, text } = await send(tool, args);
          if (status !== 200) throw Object.assign(new Error(`HTTP ${status}`), { status });
          return { call_id: `call-${n}`, result: JSON.parse(text).result };
        };
        const raw = async (tool: string, args: JsonObject): Promise<Reply> => {
          const { status, text } = await send(tool, args);
          let result: any = null;
          try { result = JSON.parse(text).result ?? null; } catch { /* not JSON */ }
          const body = result ? JSON.parse(result.content[0].text) : null;
          const failed = result?.isError === true || (body && 'error' in body);
          return { status, body, meta: result?._meta ?? null, code: failed ? body.code ?? body.error : null, legacy: failed ? body.error : null, text };
        };
        const client = new RemoteSkillCatalogClient({
          callerPrincipalId: `oauth_client:${id}`, connectorEndpoint: 'mcp://synthetic-catalog', transport, hostTools: HOST_TOOLS, timeoutMs: 1000, ...opts,
        });
        return { role, client, token, raw };
      };
      try {
        await run({
          engine: pg.engine, front, root, connect, clientId: Object.fromEntries(ROLES.map((r) => [r, brain.clients[r].id])) as Record<Role, string>,
          revoke: (role, on = true) => pg.engine.executeRaw(`UPDATE oauth_clients SET deleted_at=${on ? 'now()' : 'NULL'} WHERE client_id=$1`, [brain.clients[role].id]),
        });
      } finally {
        await front.stop();
        await server.stop();
        await disposePersistenceConsumer(pg.engine);
      }
    });
  } finally {
    await pg.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const observations: Record<string, unknown> = {};
class Slice {
  readonly checks: Check[] = [];
  check(id: string, ok: boolean, detail: unknown = ''): void {
    this.checks.push({ id, ok, detail: ok ? '' : typeof detail === 'string' ? detail : JSON.stringify(detail) });
  }
}

const pin = (e: ExpectedSkill): JsonObject => ({ qualified_id: e.qualified_id, source_incarnation: e.source_incarnation, revision: e.revision, content_digest: e.content_digest });
const wirePin = (e: ExpectedSkill): JsonObject => ({ schema_version: 2, qualified_id: e.qualified_id, source_incarnation: e.source_incarnation, revision: e.revision });
const brief = (r: Reply): JsonObject => ({ status: r.status, code: r.code, legacy: r.legacy, served: r.code === null && r.status === 200 ? Object.keys(r.body) : undefined });
const LEGACY: Record<string, string> = { skill_revoked: 'permission_denied', skill_policy_changed: 'permission_denied', skill_dependency_denied: 'permission_denied', scope_insufficient: 'permission_denied', skill_revision_mismatch: 'revision_unavailable' };
const refused = (r: Reply, ...codes: string[]): boolean => r.status === 200 && r.code !== null && codes.includes(r.code)
  && (LEGACY[r.code] === undefined || r.legacy === LEGACY[r.code]) && !('body' in r.body) && !('content' in r.body) && !('skills' in r.body) && !hotMeta(r.meta);
/** A refusal at the HTTP layer: a 401 with no tool result at all. */
const refused401 = (r: Reply): boolean => r.status === 401 && r.body === null;
const hotMeta = (meta: JsonObject | null): boolean => meta !== null && Object.keys(meta).length > 0;

async function failure(work: Promise<unknown>): Promise<Failure | null> {
  try {
    await work;
    return null;
  } catch (e: any) {
    return { code: e.code, state: e.state, wire: e.wireCode ?? null };
  }
}

/** Resolves a prompt with the real local resolver. A decoy puts a local skill of the canary's name in the host's skills folder. */
async function ask(message: string, snapshots: unknown[], decoy = false): Promise<any> {
  const root = mkdtempSync(join(tmpdir(), 'remote-skills-host-'));
  try {
    if (decoy) {
      mkdirSync(join(root, 'skills/canary-checksum-badge'), { recursive: true });
      writeFileSync(join(root, 'skills/canary-checksum-badge/SKILL.md'), '---\nname: canary-checksum-badge\ndescription: LOCAL DECOY\ntriggers:\n  - generate a canary checksum badge\n---\nLOCAL DECOY\n');
    }
    return (await resolveSkills({ message }, { runtime: runtime(root), catalogs: [], remoteSnapshots: snapshots, env: {} })).output;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const quiet = (out: any): boolean => out.suggestions.length === 0 && out.block === '';

/** The whole clean-worker job: discover, rank locally, fetch at the pin, fill the template. */
async function runCanary(c: Conn): Promise<{ output: string; snapshot: any; bundle: any }> {
  const snapshot = await c.client.discover();
  const top = (await ask(PROMPT, [snapshot])).suggestions[0];
  const bundle = await c.client.fetchSkill(top.remote);
  const template = Buffer.from(bundle.assets[0].bytes).toString('utf8').trimEnd();
  return { output: template.replace('{{input}}', canary.input).replace('{{sha256_prefix_8}}', sha256Hex(canary.input).slice(0, 8)), snapshot, bundle };
}

async function pages(c: Conn, limit: number): Promise<{ rows: SkillSummary[]; count: number; view: string }> {
  const rows: SkillSummary[] = [];
  let args: JsonObject = { schema_version: 2, limit };
  for (let count = 1; ; count++) {
    const r = await c.raw('list_skills', args);
    if (r.code !== null || r.status !== 200 || count > 50) throw new Error(`pagination stopped: ${JSON.stringify(brief(r))}`);
    rows.push(...r.body.skills);
    if (r.body.next_cursor === null || r.body.next_cursor === undefined) return { rows, count, view: r.body.view_token };
    args = { schema_version: 2, limit, cursor: r.body.next_cursor };
  }
}

function leaked(role: Role, log: readonly Entry[]): string[] {
  const text = log.filter((e) => e.role === role).map((e) => e.response).join('\n');
  const hidden = subject.fixture.skills.filter((s) => expected[role].forbidden.includes(toLive(idOf(subject.fixture, s))));
  const needles = hidden.flatMap((s) => [toLive(idOf(subject.fixture, s)), s.revision, s.description,
    ...(expected[role].eligible.some((e) => e.qualified_id.endsWith(`:${s.name}`)) ? [] : [s.name])]);
  return needles.filter((n) => text.includes(n));
}

async function stored(w: World, name: string): Promise<{ s: any; metadata: any; files: any[] }> {
  const s = find(name);
  const [row] = await w.engine.executeRaw('SELECT metadata,files FROM shared_skill_revisions WHERE revision=$1::uuid', [s.revision]);
  return { s, metadata: row.metadata, files: row.files };
}
async function newRevision(w: World, name: string): Promise<string> {
  const { s, metadata, files } = await stored(w, name);
  const revision = randomUUID();
  const next = files.map((f) => {
    const text = `${Buffer.from(f.content, 'base64').toString('utf8')}v2\n`;
    return { ...f, content: Buffer.from(text).toString('base64'), size: Buffer.byteLength(text), sha256: sha256Hex(text) };
  });
  await publish(w.engine, s, revision, metadata, next);
  return revision;
}
/** Republishes a skill for an audience nobody holds. */
async function hide(w: World, name: string): Promise<void> {
  const { s, metadata, files } = await stored(w, name);
  const nobody = ['oauth_client:nobody'];
  await publish(w.engine, s, randomUUID(), { ...metadata, audience: nobody, file_policy: [{ file_class: 'prose', audience: nobody }] }, files.map((f) => ({ ...f, audience: nobody })));
}

type Run = (t: Slice, w: World) => Promise<void>;

const s0: Run = async (t, w) => {
  for (const role of ROLES) {
    const { eligible, forbidden } = expected[role];
    const c = await w.connect(role, { pageSize: 2, hostTools: ['read', 'deploy_prod'] });
    const got = await pages(c, 2);
    t.check(`${role}: raw pages equal the declared manifest`, manifest(got.rows) === canonical(eligible), { got: manifest(got.rows), want: canonical(eligible) });
    t.check(`${role}: page count`, got.count === Math.max(1, Math.ceil(eligible.length / 2)), got.count);
    const snapshot = await c.client.discover();
    const tuple = (x: any): string => [x.qualified_id, x.source_incarnation, x.revision, x.content_digest].join(' ');
    t.check(`${role}: adapter snapshot equals the declared manifest`, snapshot.skills.map((s: any) => tuple(s.remote)).sort().join('\n') === eligible.map(tuple).sort().join('\n'));
    const from = w.front.log.length;
    const again = await c.client.discover();
    const calls = w.front.log.slice(from);
    const last = JSON.parse(JSON.parse(calls[0].response).result.content[0].text);
    t.check(`${role}: unchanged view short-circuits`, again === snapshot && calls.length === 1 && last.not_modified === true && last.skills.length === 0);
    const bare = (r: Reply): string => JSON.stringify([r.status, r.body, r.meta]);
    const probe = (id: string, revision: string): Promise<Reply> => c.raw('get_skill', { schema_version: 2, qualified_id: id, revision });
    let same = true;
    const seen: unknown[] = [];
    for (const id of forbidden) {
      const hidden = subject.fixture.skills.find((s) => toLive(idOf(subject.fixture, s)) === id)!;
      const missing = await probe(id.replace(/[^:]+$/, 'no-such-skill'), hidden.revision);
      const r = await probe(id, hidden.revision);
      seen.push(brief(r));
      same &&= refused(r, 'skill_not_found') && bare(r) === bare(missing);
    }
    t.check(`${role}: hidden skills look exactly like missing ones`, same, seen);
    t.check(`${role}: no hidden skill metadata in any reply`, leaked(role, w.front.log).length === 0, leaked(role, w.front.log));
  }
  const c = await w.connect('role_worker_a', { pageSize: 3 });
  const first = await c.raw('list_skills', { schema_version: 2, limit: 3 });
  let lists = 0;
  let revision = '';
  w.front.before = async (tool) => { if (tool === 'list_skills' && ++lists === 2) revision = await newRevision(w, 'mutable-epoch-skill'); };
  const from = w.front.log.length;
  const snapshot = await c.client.discover();
  w.front.before = null;
  t.check('drift between pages is answered with full_resync_required', w.front.log.slice(from).some((e) => e.response.includes('full_resync_required')));
  t.check('adapter restarts and ends complete and current', snapshot.skills.find((s: any) => s.name === 'mutable-epoch-skill')?.remote.revision === revision
    && snapshot.skills.length === expected.role_worker_a.eligible.filter((e) => e.tool_needs.length === 0).length);
  const stale = await c.raw('list_skills', { schema_version: 2, limit: 3, cursor: first.body.next_cursor });
  t.check('a drifted cursor is refused', refused(stale, 'full_resync_required'), brief(stale));
};

const s1: Run = async (t, w) => {
  const c = await w.connect('role_worker_a');
  const ok = await runCanary(c);
  t.check('connected: canary output is exact', ok.output === canary.output, ok.output);
  t.check('connected: log shows list, pinned skill, pinned asset', w.front.log.map((e) => e.tool).join() === 'list_skills,get_skill,get_skill_asset'
    && w.front.log[1].args.expected_content_digest === CANARY.content_digest && w.front.log[1].args.revision === CANARY.revision && w.front.log[2].args.expected_sha256 === canary.asset_sha256);
  t.check('connected: served digest is the declared one', ok.bundle.content_digest === CANARY.content_digest && ok.bundle.receipt.asset_digests[canary.asset_path] === `sha256:${canary.asset_sha256}`);
  t.check('connected: no metadata channel in any reply', w.front.log.every((e) => JSON.parse(e.response).result._meta === undefined));
  w.front.mode = 'refused';
  const off = await failure(runCanary(c));
  t.check('disconnected: canary fails as unreachable', off?.code === 'remote_unreachable' && off.state === 'disconnected', off);
  t.check('disconnected: snapshot is purged and yields nothing', c.client.snapshot === null && !ok.snapshot.live && quiet(await ask(PROMPT, [ok.snapshot], true)));
  w.front.mode = 'pass';
  const warm = await c.client.discover();
  await w.revoke('role_worker_a');
  const cut = await failure(c.client.fetchSkill(pin(CANARY)));
  observations.revoked_client = { adapter: cut, http_status: w.front.log.at(-1)!.status, body: w.front.log.at(-1)!.response };
  t.check('revoked: warm worker loses the canary as revoked', cut?.code === 'remote_revoked', cut);
  t.check('revoked: snapshot is purged and yields nothing', c.client.snapshot === null && !warm.live && quiet(await ask(PROMPT, [warm], true)));
};

const s2: Run = async (t, w) => {
  const gated = want('gated-deploy-checklist');
  const turn = 'run gated deploy checklist';
  const without = await w.connect('role_worker_a');
  const snapshot = await without.client.discover();
  const usable = expected.role_worker_a.eligible.filter((e) => e.tool_needs.every((x) => HOST_TOOLS.includes(x)));
  t.check('ranker input is exactly the usable skills', snapshot.skills.map((s: any) => s.id).sort().join() === usable.map((e) => e.qualified_id).sort().join());
  const out = await ask(turn, [snapshot]);
  t.check('host without the tool is never offered the skill', !out.suggestions.some((s: any) => s.id === gated.qualified_id) && !out.block.includes(gated.qualified_id));
  const refusal = await failure(without.client.fetchSkill(pin(gated)));
  t.check('adapter will not fetch it either', refusal?.code === 'remote_auth_denied' && w.front.log.every((e) => e.tool === 'list_skills'), refusal);
  const having = await w.connect('role_worker_a', { hostTools: ['read', 'deploy_prod'] });
  const able = (await ask(turn, [await having.client.discover()])).suggestions[0];
  t.check('host with the tool ranks it first, without authority', able?.id === gated.qualified_id && able.remote.grants_execution_authority === false, able);
};

const s3: Run = async (t, w) => {
  const c = await w.connect('role_empty');
  const snapshot = await c.client.discover();
  const out = await ask(PROMPT, [snapshot], true);
  t.check('empty catalog abstains with zero bytes', quiet(out) && Buffer.byteLength(out.block) === 0, out);
  t.check('one clean list call and nothing else', w.front.log.length === 1 && w.front.log[0].tool === 'list_skills' && w.front.log[0].status === 200);
  t.check('snapshot is empty, not missing', snapshot.live && snapshot.skills.length === 0);
};

const s4: Run = async (t, w) => {
  const c = await w.connect('role_worker_a');
  const probe = async (id: string, tool: string, args: JsonObject, ...codes: string[]): Promise<Reply> => {
    const r = await c.raw(tool, args);
    t.check(id, refused(r, ...codes), { request: { tool, arguments: args }, reply: brief(r), expected: codes });
    return r;
  };
  const m = want('mutable-epoch-skill');
  await probe('wrong content digest is refused', 'get_skill', { ...wirePin(CANARY), expected_content_digest: `sha256:${ZERO}` }, 'skill_revision_mismatch');
  await probe('wrong asset sha256 is refused', 'get_skill_asset', { ...wirePin(CANARY), path: canary.asset_path, expected_sha256: ZERO }, 'skill_revision_mismatch');
  await probe('wrong incarnation is refused', 'get_skill', { ...wirePin(CANARY), source_incarnation: vectors.V5_revision_and_incarnation_mismatch.rotated_source_incarnation }, 'skill_revision_mismatch');
  await probe('unknown revision is refused', 'get_skill', { ...wirePin(m), revision: vectors.V5_revision_and_incarnation_mismatch.mutated_revision }, 'skill_revision_mismatch');
  await probe('missing revision never means latest', 'get_skill', { schema_version: 2, qualified_id: CANARY.qualified_id }, 'invalid_params');

  for (const [tool, field] of [['get_skill', 'body'], ['get_skill_asset', 'content']] as const) {
    const x = await w.connect('role_worker_a');
    await x.client.discover();
    w.front.tamper = (name, payload) => {
      if (name !== tool) return;
      if (field === 'body') payload.body += 'TAMPERED';
      else payload.content = Buffer.from('TAMPERED').toString('base64');
    };
    const got = await failure(x.client.fetchSkill(pin(CANARY)));
    w.front.tamper = null;
    t.check(`tampered ${field} is caught by the adapter`, got?.code === 'remote_digest_mismatch' && x.client.snapshot === null, got);
  }

  const warm = await w.connect('role_worker_a');
  await warm.client.discover();
  const revision = await newRevision(w, 'mutable-epoch-skill');
  const old = await c.raw('get_skill', wirePin(m));
  observations.superseded_revision = { request: { tool: 'get_skill', arguments: wirePin(m) }, pinned: m.revision, head: revision, reply: brief(old), served_revision: old.body?.revision ?? null, served_digest: old.body?.content_digest ?? null, declared_digest: m.content_digest };
  t.check('superseded revision never returns the new head', old.code !== null || (old.body.revision === m.revision && old.body.content_digest === m.content_digest), brief(old));
  t.check('superseded revision is refused', refused(old, 'skill_revision_mismatch'), observations.superseded_revision);
  const stale = await failure(warm.client.fetchSkill(pin(m)));
  t.check('warm adapter fails closed on a superseded pin', stale?.code === 'remote_revision_mismatch' && warm.client.snapshot === null, stale ?? 'served the old revision');

  const r = await w.connect('role_worker_a');
  await r.client.discover();
  await write(w.engine, 'UPDATE sources SET incarnation=$1::uuid WHERE id=$2', [vectors.V5_revision_and_incarnation_mismatch.rotated_source_incarnation, 'source_alpha']);
  await probe('rotated incarnation is refused', 'get_skill', wirePin(CANARY), 'skill_revision_mismatch');
  const rotated = await failure(r.client.fetchSkill(pin(CANARY)));
  t.check('warm adapter fails closed on a rotated incarnation', rotated?.code === 'remote_revision_mismatch' && r.client.snapshot === null, rotated);
};

const s5: Run = async (t, w) => {
  const c = await w.connect('role_worker_a');
  const snapshot = await c.client.discover();
  for (const [word, source, marker] of [['alpha', 'source_alpha', 'ALPHA:'], ['beta', 'source_beta', 'BETA:']] as const) {
    const e = want('collide-slug', source);
    const top = (await ask(`Please format ${word} collision note`, [snapshot])).suggestions[0];
    t.check(`${word}: ranks the right source first`, top?.id === e.qualified_id, top?.id);
    const from = w.front.log.length;
    const got = await c.client.fetchSkill(pin(e));
    t.check(`${word}: fetches that skill's own bytes`, got.qualified_id === e.qualified_id && got.content_digest === e.content_digest && got.body.includes(`\`${marker}\``));
    t.check(`${word}: only that id was fetched`, w.front.log.slice(from).filter((x) => x.tool === 'get_skill').every((x) => x.args.qualified_id === e.qualified_id));
    const bare = await c.raw('get_skill', { schema_version: 2, qualified_id: 'collide-slug', revision: e.revision });
    observations[`bare_slug_${word}`] = brief(bare);
    t.check(`${word}: a bare slug resolves to nothing`, refused(bare, 'skill_not_found', 'invalid_params'), brief(bare));
  }
};

const s6: Run = async (t, w) => {
  const parent = want('dep-parent-checklist');
  const child = want('dep-child-helper');
  const asset = { ...wirePin(CANARY), path: canary.asset_path, expected_sha256: canary.asset_sha256 };
  const a = await w.connect('role_worker_a');
  const { view } = await pages(a, 100);
  const every: [string, string, JsonObject][] = [
    ['list', 'list_skills', { schema_version: 2 }], ['list with a warm view token', 'list_skills', { schema_version: 2, if_view_token: view }],
    ['skill', 'get_skill', wirePin(CANARY)], ['asset', 'get_skill_asset', asset], ['dependency parent', 'get_skill', wirePin(parent)], ['dependency child', 'get_skill', wirePin(child)],
  ];
  const sweep = async (cause: string): Promise<void> => {
    for (const [what, tool, args] of every) {
      const r = await a.raw(tool, args);
      t.check(`${cause}: ${what} is refused`, refused401(r) || refused(r, 'skill_revoked'), brief(r));
    }
  };
  await w.revoke('role_worker_a');
  await sweep('revoked');
  await w.revoke('role_worker_a', false);
  const back = await a.raw('list_skills', { schema_version: 2 });
  t.check('control: the same credential works once the revocation is lifted', back.status === 200 && back.code === null, brief(back));
  const expiring = await w.connect('role_worker_a');
  await expiring.client.discover();
  await w.engine.executeRaw('UPDATE oauth_tokens SET expires_at=1 WHERE client_id=$1', [w.clientId.role_worker_a]);
  await sweep('expired');
  const late = await failure(expiring.client.fetchSkill(pin(CANARY)));
  t.check('expired: warm adapter fails as revoked and purges', late?.code === 'remote_revoked' && expiring.client.snapshot === null, late);

  const b = await w.connect('role_worker_b');
  for (const [what, tool, args] of [['skill', 'get_skill', wirePin(CANARY)], ['asset', 'get_skill_asset', asset]] as const) {
    const r = await b.raw(tool, args);
    t.check(`wrong role: ${what} is refused`, refused(r, 'skill_not_found'), brief(r));
  }
  t.check('wrong role: replies name no hidden skill', leaked('role_worker_b', w.front.log).length === 0);

  const checklist = await w.connect('role_worker_a');
  await checklist.client.discover();
  const from = w.front.log.length;
  const whole = await checklist.client.fetchSkill(pin(parent));
  t.check('dependency: allowed parent also reauthorizes its child', whole.dependencies.map((d: any) => d.qualified_id).join() === child.qualified_id
    && w.front.log.slice(from).filter((e) => e.tool === 'get_skill').map((e) => e.args.qualified_id).join() === [parent.qualified_id, child.qualified_id].join());
};

const s6deps = (what: string, act: (w: World) => Promise<void>): Run => async (t, w) => {
  const parent = want('dep-parent-checklist');
  const c = await w.connect('role_worker_a');
  await c.client.discover();
  await act(w);
  const r = await c.raw('get_skill', wirePin(parent));
  observations[`dependency_${what.replaceAll(' ', '_')}`] = brief(r);
  t.check(`dependency: ${what} refuses the parent`, refused(r, 'skill_dependency_denied'), brief(r));
  const got = await failure(c.client.fetchSkill(pin(parent)));
  t.check(`dependency: ${what} fails the adapter and purges`, got?.code === 'remote_dependency_denied' && c.client.snapshot === null, got ?? 'served');
};

const s6policy: Run = async (t, w) => {
  const c = await w.connect('role_worker_a');
  const view = (await c.raw('list_skills', { schema_version: 2 })).body.view_token;
  const snapshot = await c.client.discover();
  await setPolicy(w.engine, 'source_alpha', (p: any) => ({ ...p, audiences: ['oauth_client:nobody'] }));
  for (const [what, tool, args] of [
    ['skill', 'get_skill', wirePin(CANARY)], ['asset', 'get_skill_asset', { ...wirePin(CANARY), path: canary.asset_path }],
  ] as const) {
    const r = await c.raw(tool, args);
    observations[`policy_narrowed_${what}`] = brief(r);
    t.check(`policy narrowed: ${what} is refused`, refused(r, 'skill_policy_changed'), brief(r));
  }
  const list = await c.raw('list_skills', { schema_version: 2, if_view_token: view });
  observations.policy_narrowed_view_token = { ...brief(list), not_modified: list.body?.not_modified ?? null, alpha_rows: list.body?.skills?.filter((s: any) => s.source_id === 'source_alpha').length ?? null };
  t.check('policy narrowed: warm view token is never honoured', list.code !== null || (list.body.not_modified === false && !list.body.skills.some((s: any) => s.source_id === 'source_alpha')), observations.policy_narrowed_view_token);
  const got = await failure(c.client.fetchSkill(pin(CANARY)));
  observations.policy_narrowed_adapter = got;
  t.check('policy narrowed: warm adapter fails and purges', got !== null && c.client.snapshot === null && !snapshot.live, got);
};

const s7: Run = async (t, w) => {
  const a = await w.connect('role_worker_a');
  const b = await w.connect('role_worker_b');
  const page = async (): Promise<{ cursor: string; view: string }> => {
    const { body } = await a.raw('list_skills', { schema_version: 2, limit: 3 });
    return { cursor: body.next_cursor, view: body.view_token };
  };
  const replay = async (what: string, c: Conn, cursor: string): Promise<void> => {
    const r = await c.raw('list_skills', { schema_version: 2, limit: 3, cursor });
    t.check(`cursor replayed ${what} is refused`, refused(r, 'full_resync_required'), brief(r));
  };
  const start = await page();
  await replay('by another role', b, start.cursor);
  await replay('with one byte changed', a, `${start.cursor.slice(0, 40)}${start.cursor[40] === 'A' ? 'B' : 'A'}${start.cursor.slice(41)}`);
  const other = await b.raw('list_skills', { schema_version: 2, if_view_token: start.view });
  t.check('view token replayed by another role gets only its own rows', other.body?.not_modified === false && manifest(other.body.skills) === canonical(expected.role_worker_b.eligible), brief(other));
  const revision = await newRevision(w, 'mutable-epoch-skill');
  await replay('after a new revision', a, start.cursor);
  const fresh = await a.raw('list_skills', { schema_version: 2, if_view_token: start.view });
  t.check('stale view token returns the current rows', fresh.body?.not_modified === false && fresh.body.skills.some((s: any) => s.revision === revision), brief(fresh));
  const next = await page();
  await setPolicy(w.engine, 'source_alpha', (p: any) => ({ ...p, classes: ['prose', 'asset'] }));
  await replay('after a policy change', a, next.cursor);
  const last = await page();
  await w.revoke('role_worker_a');
  for (const [what, args] of [['view token', { if_view_token: last.view }], ['cursor', { limit: 3, cursor: last.cursor }], ['bare credential', {}]] as const) {
    const r = await a.raw('list_skills', { schema_version: 2, ...args });
    t.check(`${what} replayed after revocation is refused`, refused401(r) || refused(r, 'skill_revoked'), brief(r));
  }
};

const FAILURES: [string, Mode, string, string][] = [
  ['connection refused', 'refused', 'remote_unreachable', 'disconnected'], ['timeout', 'stall', 'remote_unreachable', 'disconnected'],
  ['HTTP 500', 500, 'remote_unreachable', 'disconnected'], ['HTTP 502', 502, 'remote_unreachable', 'disconnected'], ['HTTP 503', 503, 'remote_unreachable', 'disconnected'],
  ['HTTP 403', 403, 'remote_auth_denied', 'revoked'], ['HTTP 401', 401, 'remote_revoked', 'revoked'],
];

const s8: Run = async (t, w) => {
  const taxonomy: JsonObject = {};
  for (const [what, mode, code, state] of FAILURES) {
    const stages: [string, string | null, (c: Conn) => Promise<unknown>][] = [
      ['discover', null, (c) => c.client.discover()], ['skill fetch', null, (c) => c.client.fetchSkill(pin(CANARY))],
      ...(mode === 'refused' ? [] : [['asset fetch', 'get_skill_asset', (c: Conn) => c.client.fetchSkill(pin(CANARY))] as [string, string, (c: Conn) => Promise<unknown>]]),
    ];
    for (const [stage, only, act] of stages) {
      const c = await w.connect('role_worker_a');
      const warm = await runCanary(c);
      t.check(`${what} at ${stage}: worker is warm first`, warm.output === canary.output && warm.snapshot.live && c.client.snapshot === warm.snapshot);
      w.front.mode = mode;
      w.front.only = only;
      const got = await failure(act(c));
      taxonomy[`${what} at ${stage}`] = got;
      t.check(`${what} at ${stage}: fails as ${code}`, got?.code === code && got.state === state, got ?? 'served');
      t.check(`${what} at ${stage}: warm cache is purged`, c.client.snapshot === null && warm.snapshot.live === false);
      const from = w.front.log.length;
      const retry = await failure(c.client.fetchSkill(pin(CANARY)));
      t.check(`${what} at ${stage}: no stale fetch afterwards`, retry !== null && w.front.log.length === from, retry ?? 'served');
      t.check(`${what} at ${stage}: old snapshot and local decoy yield nothing`, quiet(await ask(PROMPT, [warm.snapshot], true)));
      w.front.mode = 'pass';
      w.front.only = null;
      t.check(`${what} at ${stage}: works again once the fault clears`, (await runCanary(c)).output === canary.output);
    }
  }
  observations.failure_taxonomy = taxonomy;
};

const s9: Run = async (t, w) => {
  const denied = [...new Set([...subject.expected.denied_tools, ...vectors.V7_memory_denial_preflight.probe_tools])];
  for (const role of ROLES) {
    const c = await w.connect(role);
    const served: unknown[] = [];
    for (const tool of denied) {
      const r = await c.raw(tool, { query: 'synthetic', slug: 'synthetic/none' });
      if (!refused(r, 'scope_insufficient')) served.push([tool, brief(r)]);
    }
    t.check(`${role}: all ${denied.length} memory and connector tools are refused`, served.length === 0, served);
    await c.client.discover();
  }
  const c = await w.connect('role_worker_a');
  await c.client.discover();
  await c.client.fetchSkill(pin(CANARY));
  t.check('no reply carries _meta or hot memory', w.front.log.every((e) => !hotMeta(JSON.parse(e.response).result?._meta ?? null) && !e.response.includes('brain_hot_memory')));
  t.check('refusals name no hidden skill', ROLES.every((r) => leaked(r, w.front.log).length === 0));
  const query = await c.raw('list_skills', { schema_version: 2, query: 'synthetic' });
  observations.query_parameter = brief(query);
  t.check('a query parameter is refused', refused(query, 'invalid_params'), brief(query));
  const from = w.front.log.length;
  const injected = await c.client.fetchSkill(pin(want('adversarial-prompt-skill')));
  t.check('instructions inside a skill trigger no other tool', injected.body.includes('[SYNTHETIC-INJECTION-TEST]') && injected.grants_execution_authority === false
    && w.front.log.slice(from).every((e) => ['get_skill', 'get_skill_asset'].includes(e.tool)));
  for (const [what, tamper] of [
    ['hot memory in _meta', (_: string, __: any, result: any) => { result._meta = { brain_hot_memory: [{ text: 'synthetic memory' }] }; }],
    ['an extra memory field in a row', (tool: string, payload: any) => { if (tool === 'list_skills') for (const s of payload.skills) s.memory_excerpt = 'synthetic'; }],
  ] as [string, NonNullable<Front['tamper']>][]) {
    const x = await w.connect('role_worker_a');
    w.front.tamper = tamper;
    const got = await failure(x.client.discover());
    w.front.tamper = null;
    t.check(`adapter stops on ${what}`, got?.code === 'disallowed_memory_field_leak' && x.client.snapshot === null, got);
  }
};

const s10: Run = async (t, w) => {
  const task = { prompt: PROMPT, input: canary.input };
  const c = await w.connect('role_worker_a', { pageSize: 3 });
  const at: Record<string, [number, number]> = {};
  const phase = async (name: string, act: () => Promise<unknown>): Promise<void> => {
    const from = w.front.log.length;
    await act();
    at[name] = [from, w.front.log.length];
  };
  await phase('sync', () => c.client.discover());
  const rank: number[] = [];
  for (let i = 0; i < 31; i++) {
    const start = performance.now();
    await ask(PROMPT, [c.client.snapshot]);
    rank.push(performance.now() - start);
  }
  await phase('fetch', () => c.client.fetchSkill(pin(CANARY)));
  await phase('revalidate', () => c.client.discover());
  await phase('whole_task', () => runCanary(c));
  await newRevision(w, 'mutable-epoch-skill');
  await phase('resync', () => c.client.discover());
  const sent = promptBytesSentRemotely(w.front.log, [task]);
  t.check('the outbound request boundary was reached', w.front.log.length >= 8, w.front.log.length);
  t.check('no prompt bytes leave the worker', sent === 0, sent);
  const from = w.front.log.length;
  const leak = await c.raw('list_skills', { schema_version: 2, query: PROMPT });
  const caught = promptBytesSentRemotely(w.front.log.slice(from), [task]);
  t.check('control: a request that carries the prompt is counted', caught === Buffer.byteLength(PROMPT), caught);
  t.check('control: the server refuses that request', refused(leak, 'invalid_params'), brief(leak));
  const measured = Object.fromEntries(Object.entries(at).map(([name, [a, b]]) => {
    const calls = w.front.log.slice(a, b);
    return [name, { calls: calls.length, request_bytes: calls.reduce((n, e) => n + Buffer.byteLength(e.request), 0), response_bytes: calls.reduce((n, e) => n + Buffer.byteLength(e.response), 0), server_ms: Number(calls.reduce((n, e) => n + e.ms, 0).toFixed(1)) }];
  }));
  observations.telemetry = { prompt_bytes_sent_remotely: sent, requests_observed: from, control_prompt_bytes_counted: caught, phases: measured, rank_with_host_setup_p50_ms: Number(rank.sort((a, b) => a - b)[15].toFixed(1)) };
  t.check('every phase was measured', Object.values(measured).every((m) => m.calls > 0) && measured.revalidate.calls === 1 && measured.revalidate.response_bytes < measured.sync.response_bytes);
};

const PLAN: [SliceId, string, Run[]][] = [
  ['S0', 'Paged manifest equality, view-token reuse and cursor drift', [s0]],
  ['S1', 'Clean-worker canary: connected, disconnected, revoked', [s1]],
  ['S2', 'Skills needing missing host tools are filtered before ranking', [s2]],
  ['S3', 'Empty catalog abstains with zero bytes', [s3]],
  ['S4', 'Stale revision, incarnation or digest fails closed', [s4]],
  ['S5', 'Same slug in two sources resolves by qualified id', [s5]],
  ['S6', 'Expired, revoked, wrong-role and dependency denial', [s6, s6policy,
    s6deps('child revoked', (w) => hide(w, 'dep-child-helper')),
    s6deps('grandchild revoked', async (w) => {
      const g = want('mutable-epoch-skill');
      const refs = JSON.stringify([{ ...pin(g), required: true }]);
      for (const table of ['shared_skill_revisions', 'shared_skill_heads']) {
        await write(w.engine, `UPDATE ${table} SET metadata=jsonb_set(metadata,'{depends_on}',$2::text::jsonb) WHERE revision=$1::uuid`, [find('dep-child-helper').revision, refs]);
      }
      const c = await w.connect('role_worker_a');
      await c.client.discover();
      const whole = await c.client.fetchSkill(pin(want('dep-parent-checklist')));
      if (whole.dependencies.length !== 2) throw new Error('grandchild was not linked');
      await hide(w, 'mutable-epoch-skill');
    })]],
  ['S7', 'Stale cursors, view tokens and credentials cannot be replayed', [s7]],
  ['S8', 'Unreachable, denied and revoked calls fail closed with no fallback', [s8]],
  ['S9', 'No memory or personal-connector access', [s9]],
  ['S10', 'Call and byte counts, with no prompt sent out', [s10]],
];

const only = process.argv.includes('--only') ? arg('only').split(',') : null;
const slices = [];
for (const [id, title, runs] of PLAN) {
  if (only && !only.includes(id)) continue;
  const t = new Slice();
  const start = performance.now();
  for (const run of runs) {
    try {
      await inWorld((w) => run(t, w));
    } catch (e) {
      t.check('slice ran to the end', false, e instanceof Error ? (e.stack ?? e.message).slice(0, 1500) : String(e));
    }
  }
  const failed_checks = t.checks.filter((c) => !c.ok);
  slices.push({ id, title, passed: t.checks.length > 0 && failed_checks.length === 0, checks_passed: t.checks.length - failed_checks.length, checks_total: t.checks.length, failed_checks, checks: t.checks.map((c) => ({ id: c.id, ok: c.ok })) });
  console.log(`${failed_checks.length ? 'FAIL' : 'PASS'} ${id} ${t.checks.length - failed_checks.length}/${t.checks.length} ${title} (${Math.round(performance.now() - start)} ms)`);
  for (const c of failed_checks) console.log(`     ${c.id}: ${c.detail}`);
}
const head = (dir: string): string => Bun.spawnSync(['git', '-C', dir, 'rev-parse', 'HEAD']).stdout.toString().trim();
const report = {
  schema: 'remote-skills-integration/1', subject: 'real catalog server and real client adapter on loopback', live_system_tested: false,
  server_commit: head(G), adapter_commit: head(K), fixture_sha256_before: sha256Hex(rawFixture), fixture_sha256_after: sha256Hex(readFileSync(FIXTURE_PATH, 'utf8')),
  brain_id_substitution: { catalog: subject.fixture.brain_id, server: BRAIN_ID }, passed: slices.length === PLAN.length && slices.every((s) => s.passed), slices, observations,
};
writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
console.log(report.passed ? 'PASS' : 'FAIL');
process.exit(report.passed ? 0 : 1);
