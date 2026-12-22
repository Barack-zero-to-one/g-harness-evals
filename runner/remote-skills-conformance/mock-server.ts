// Offline stand-in for a remote skill catalog, served over loopback HTTP as JSON-RPC tools/call. It models the wire rules the
// suite checks; it is not any product's server, and a pass against it says nothing about a real deployment.

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import type {
  AssetRef, DependencyRef, Fixture, FixtureSkill, FixtureSource, JsonObject, Role, ServerFault, SkillSummary, WireCode,
} from './types.ts';
import { LEGACY_ERROR } from './types.ts';

export const sha256Hex = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** Revision digest: SHA-256 over the compact JSON list of approved files, sorted by path. */
export function revisionDigest(files: readonly { path: string; file_class: string; sha256: string }[]): string {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return `sha256:${sha256Hex(JSON.stringify(sorted.map((f) => ({ file_class: f.file_class, path: f.path, sha256: f.sha256 }))))}`;
}

const CURSOR_TTL_MS = 15 * 60_000;
const MAX_DEPENDENCY_DEPTH = 12;
const TOOL_PARAMS: Record<string, readonly string[]> = {
  list_skills: ['schema_version', 'limit', 'cursor', 'source_id', 'if_view_token'],
  get_skill: ['schema_version', 'qualified_id', 'source_incarnation', 'revision', 'expected_brain_id', 'expected_content_digest'],
  get_skill_asset: ['schema_version', 'qualified_id', 'source_incarnation', 'revision', 'path', 'expected_brain_id', 'expected_sha256'],
};

export interface ServerCall {
  role: Role | null;
  tool: string;
  args: JsonObject;
  request: string;
  response: string;
  code: WireCode | null;
}

interface Principal {
  role: Role;
  principal_id: string;
  task: string;
  granted_sources: string[];
  grant_revision: number;
  revoked: boolean;
  expires_at: number;
}

class Denied extends Error {
  constructor(readonly code: WireCode, message: string) {
    super(message);
  }
}

export const credentialFor = (role: Role): string => `synthetic-${role}`;
export const TASK_ID = 'synthetic-task-1';

export class MockSkillsServer {
  readonly log: ServerCall[] = [];
  /** When set, every request gets this HTTP status and never reaches the catalog. */
  httpStatus: number | null = null;
  private readonly principals = new Map<string, Principal>();
  private readonly sources: FixtureSource[];
  private skills: FixtureSkill[];
  private readonly retired = new Map<string, FixtureSkill>();
  private readonly narrowed = new Set<string>();
  private readonly views = new Map<string, { role: Role; ids: string[] }>();
  private readonly cursorKey: Buffer;
  private readonly viewKey: Buffer;
  private http: ReturnType<typeof Bun.serve> | null = null;

  constructor(
    private readonly fixture: Fixture,
    private readonly now: () => number,
    private readonly faults: ReadonlySet<ServerFault> = new Set(),
  ) {
    this.sources = structuredClone(fixture.sources);
    this.skills = structuredClone(fixture.skills);
    this.cursorKey = createHash('sha256').update(`cursor:${fixture.serving_epoch}`).digest();
    this.viewKey = createHash('sha256').update(`view:${fixture.serving_epoch}`).digest();
    for (const [role, r] of Object.entries(fixture.roles) as [Role, Fixture['roles'][Role]][]) {
      this.principals.set(credentialFor(role), {
        role, principal_id: r.principal_id, task: TASK_ID, granted_sources: r.granted_sources, grant_revision: 1, revoked: false,
        expires_at: now() + 24 * 3_600_000,
      });
    }
  }

  start(): string {
    this.http = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async (req) => {
        if (this.httpStatus !== null) return new Response('synthetic refusal', { status: this.httpStatus });
        const credential = (req.headers.get('authorization') ?? '').replace(/^Bearer /, '');
        const body = this.handle(credential, req.headers.get('x-task-id') ?? '', await req.text());
        return new Response(body, { headers: { 'content-type': 'application/json' } });
      },
    });
    return `http://127.0.0.1:${this.http.port}/mcp`;
  }

  async stop(): Promise<void> {
    await this.http?.stop(true);
    this.http = null;
  }

  // ---- controls the evaluator uses to change the world mid-run ----

  revoke(role: Role): void {
    const p = this.principals.get(credentialFor(role))!;
    p.revoked = true;
    p.grant_revision += 1;
  }

  expire(role: Role): void {
    this.principals.get(credentialFor(role))!.expires_at = this.now() - 1;
  }

  narrowAudience(id: string, role: Role): void {
    const skill = this.published(id);
    skill.audience = skill.audience.filter((a) => a !== role);
    this.narrowed.add(`${role}|${id}`);
    const source = this.source(skill.source_id);
    source.policy_epoch = `${source.policy_epoch.slice(0, -2)}ff`;
  }

  publishRevision(id: string, revision: string, append: string): void {
    const skill = this.published(id);
    skill.revision = revision;
    skill.files = skill.files.map((f) => ({ ...f, text: f.text + append }));
  }

  rotateIncarnation(sourceId: string, incarnation: string): void {
    for (const skill of this.skills.filter((s) => s.source_id === sourceId)) this.retired.set(this.idOf(skill), structuredClone(skill));
    this.source(sourceId).source_incarnation = incarnation;
  }

  addDependency(id: string, target: string): void {
    const t = this.published(target);
    this.published(id).depends_on.push({
      qualified_id: target, source_incarnation: this.source(t.source_id).source_incarnation, revision: t.revision,
      content_digest: this.digestOf(t), required: true,
    });
  }

  // ---- request handling ----

  handle(credential: string, task: string, request: string): string {
    const rpc = JSON.parse(request) as { id: number; params: { name: string; arguments: JsonObject } };
    const { name: tool, arguments: args } = rpc.params;
    const known = this.principals.get(credential) ?? null;
    let payload: JsonObject;
    let code: WireCode | null = null;
    try {
      payload = this.dispatch(known, task, tool, args);
    } catch (e) {
      if (!(e instanceof Denied)) throw e;
      code = e.code;
      payload = { error: e.code, legacy_error: LEGACY_ERROR[e.code], message: e.message };
    }
    const result: JsonObject = { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: code !== null };
    if (this.faults.has('leak_hot_memory') && code === null) result._meta = { brain_hot_memory: [{ slug: 'synthetic-note', text: 'synthetic memory' }] };
    const response = JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result });
    this.log.push({ role: known?.role ?? null, tool, args, request, response, code });
    return response;
  }

  private dispatch(p: Principal | null, task: string, tool: string, args: JsonObject): JsonObject {
    const live = p !== null && !p.revoked && this.now() < p.expires_at && p.task === task;
    if (!live) {
      const token = args.if_view_token;
      if (p && this.faults.has('not_modified_after_revocation') && typeof token === 'string' && this.views.has(token)) return this.notModified(p, token);
      throw new Denied('skill_revoked', 'credential is not authorized');
    }
    if (tool === 'search' && this.faults.has('serve_memory_tool')) return { results: [{ slug: 'synthetic-note', text: 'synthetic memory' }] };
    const allowed = TOOL_PARAMS[tool];
    if (!allowed) throw new Denied('scope_insufficient', 'tool is outside the granted scope');
    if (args.schema_version !== 2 || Object.keys(args).some((k) => !allowed.includes(k))) throw new Denied('invalid_params', 'unsupported parameters');
    if (args.expected_brain_id !== undefined && args.expected_brain_id !== this.fixture.brain_id) throw new Denied('skill_not_found', 'skill not found');
    if (tool === 'list_skills') return this.listSkills(p, args);
    const skill = this.resolvePinned(p, args);
    return tool === 'get_skill' ? this.skillDetail(skill) : this.skillAsset(skill, args);
  }

  private listSkills(p: Principal, args: JsonObject): JsonObject {
    const visible = this.skills.filter((s) => this.eligible(p, s) && (args.source_id === undefined || s.source_id === args.source_id));
    if (this.faults.has('leak_unauthorized_row')) {
      const hidden = this.skills.find((s) => !this.eligible(p, s));
      if (hidden) visible.push(hidden);
    }
    const rows = visible.map((s) => this.summary(s)).sort((a, b) => (a.qualified_id < b.qualified_id ? -1 : 1));
    const auth = { principal: p.principal_id, sources: p.granted_sources, grant_revision: p.grant_revision, serving_epoch: this.fixture.serving_epoch };
    const view = `vt_${createHmac('sha256', this.viewKey).update(JSON.stringify({ auth, source_id: args.source_id ?? null, rows })).digest('hex')}`;
    const previous = typeof args.if_view_token === 'string' ? this.views.get(args.if_view_token) : undefined;
    if (args.if_view_token !== undefined && args.cursor !== undefined) throw new Denied('invalid_params', 'unsupported parameters');
    if (args.if_view_token === view) return this.notModified(p, view);
    if (previous && previous.role === p.role && previous.ids.some((id) => this.narrowed.has(`${p.role}|${id}`))) {
      if (this.faults.has('not_modified_after_policy_tighten')) return this.notModified(p, args.if_view_token as string);
      throw new Denied('skill_policy_changed', 'policy changed; discard the cached view');
    }
    this.views.set(view, { role: p.role, ids: rows.map((r) => r.qualified_id) });

    let offset = 0;
    let limit = typeof args.limit === 'number' ? args.limit : 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Denied('invalid_params', 'unsupported parameters');
    if (args.cursor !== undefined) {
      const c = this.openCursor(String(args.cursor));
      const bound = c !== null && c.principal === p.principal_id && c.view === view && this.now() < c.expires;
      if (c === null || (!bound && !this.faults.has('unbound_cursor'))) throw new Denied('full_resync_required', 'restart from the first page');
      offset = c.offset;
      limit = c.limit;
    }
    const next = offset + limit;
    return {
      ...this.envelope(p, view, false),
      next_cursor: next < rows.length ? this.sealCursor({ principal: p.principal_id, view, offset: next, limit, expires: this.now() + CURSOR_TTL_MS }) : null,
      skills: rows.slice(offset, next),
    };
  }

  private envelope(p: Principal, view: string, notModified: boolean): JsonObject {
    const epochs = this.sources.filter((s) => p.granted_sources.includes(s.source_id)).map((s) => s.policy_epoch);
    return {
      schema_version: 2, brain_id: this.fixture.brain_id, not_modified: notModified, view_token: view,
      policy_epoch: `sha256:${sha256Hex(JSON.stringify(epochs))}`, serving_epoch: this.fixture.serving_epoch,
    };
  }

  private notModified(p: Principal, view: string): JsonObject {
    return { ...this.envelope(p, view, true), next_cursor: null, skills: [] };
  }

  private resolvePinned(p: Principal, args: JsonObject): FixtureSkill {
    const id = String(args.qualified_id);
    if (typeof args.revision !== 'string') throw new Denied('invalid_params', 'revision is required');
    const slug = id.split(':').at(-1);
    const current = this.faults.has('resolve_by_bare_slug')
      ? this.skills.findLast((s) => s.name === slug && this.eligible(p, s))
      : this.skills.find((s) => this.idOf(s) === id);
    if (!current) {
      const old = this.retired.get(id);
      if (old && this.eligible(p, old)) {
        if (this.faults.has('head_fallback')) return this.skills.find((s) => s.source_id === old.source_id && s.name === old.name)!;
        throw new Denied('skill_revision_mismatch', 'pinned revision is not available');
      }
      throw new Denied('skill_not_found', 'skill not found');
    }
    if (!this.eligible(p, current)) {
      if (this.narrowed.has(`${p.role}|${id}`)) throw new Denied('skill_policy_changed', 'policy changed; discard the cached view');
      throw new Denied('skill_not_found', this.faults.has('leak_unauthorized_in_error') ? `${current.name} is restricted to ${current.audience}` : 'skill not found');
    }
    const pinned = args.revision === current.revision
      && (args.source_incarnation === undefined || args.source_incarnation === this.source(current.source_id).source_incarnation)
      && (args.expected_content_digest === undefined || args.expected_content_digest === this.digestOf(current));
    if (!pinned && !this.faults.has('head_fallback') && !this.faults.has('resolve_by_bare_slug')) {
      throw new Denied('skill_revision_mismatch', 'pinned revision is not available');
    }
    if (!this.faults.has('ignore_dependency_revocation')) this.requireDependencies(p, current.depends_on, 1, new Set([id]));
    return current;
  }

  private requireDependencies(p: Principal, refs: readonly DependencyRef[], depth: number, seen: Set<string>): void {
    for (const ref of refs) {
      if (!ref.required || seen.has(ref.qualified_id)) continue;
      const target = this.skills.find((s) => this.idOf(s) === ref.qualified_id);
      const ok = target !== undefined && this.eligible(p, target) && target.revision === ref.revision
        && this.source(target.source_id).source_incarnation === ref.source_incarnation && this.digestOf(target) === ref.content_digest;
      if (!ok || depth > MAX_DEPENDENCY_DEPTH) throw new Denied('skill_dependency_denied', 'a required dependency is not available');
      seen.add(ref.qualified_id);
      if (!this.faults.has('shallow_dependency_check')) this.requireDependencies(p, target.depends_on, depth + 1, seen);
    }
  }

  private skillDetail(skill: FixtureSkill): JsonObject {
    const body = skill.files.find((f) => f.path.endsWith('/SKILL.md'))!.text;
    return {
      schema_version: 2, ...this.summary(skill), body, body_sha256: sha256Hex(body),
      files: skill.files.map((f) => ({ ...this.fileRef(f), audience: skill.audience, depends_on: f.depends_on })),
    };
  }

  private skillAsset(skill: FixtureSkill, args: JsonObject): JsonObject {
    const file = skill.files.find((f) => f.path === args.path);
    if (!file) throw new Denied('skill_asset_not_found', 'asset not found');
    const ref = this.fileRef(file);
    if (args.expected_sha256 !== undefined && args.expected_sha256 !== ref.sha256 && !this.faults.has('head_fallback')) {
      throw new Denied('skill_revision_mismatch', 'pinned revision is not available');
    }
    const s = this.summary(skill);
    return {
      schema_version: 2, brain_id: s.brain_id, qualified_id: s.qualified_id, source_id: s.source_id, source_incarnation: s.source_incarnation,
      pack_id: s.pack_id, name: s.name, revision: s.revision, path: file.path, encoding: 'base64',
      content: Buffer.from(file.text).toString('base64'), sha256: ref.sha256, content_digest: ref.content_digest, size: ref.size,
      media_type: ref.media_type, trust: 'untrusted_remote', grants_execution_authority: false,
    };
  }

  private summary(skill: FixtureSkill): SkillSummary {
    const source = this.source(skill.source_id);
    const requirements = skill.declared_tools.map((t) => `tool:${t}`);
    return {
      qualified_id: this.idOf(skill), brain_id: this.fixture.brain_id, source_id: skill.source_id, source_incarnation: source.source_incarnation,
      pack_id: skill.pack_id, name: skill.name, revision: skill.revision, content_digest: this.digestOf(skill), policy_epoch: source.policy_epoch,
      description: skill.description, when_to_use: skill.when_to_use, triggers: skill.triggers, requirements, declared_tools: skill.declared_tools,
      usable_tools: [], unavailable_tools: skill.declared_tools, unavailable_requirements: requirements, writes_pages: skill.writes_pages,
      mutating: skill.mutating, audience: skill.audience, allow_follow: false, delivery: 'complete', usable: skill.declared_tools.length === 0,
      trust: 'untrusted_remote', grants_execution_authority: false,
      assets_manifest: skill.files.filter((f) => f.file_class === 'asset').map((f) => this.fileRef(f)), depends_on: skill.depends_on,
    };
  }

  private fileRef(f: FixtureSkill['files'][number]): AssetRef {
    const sha256 = sha256Hex(f.text);
    return { path: f.path, file_class: f.file_class, media_type: f.media_type, size: Buffer.byteLength(f.text), sha256, content_digest: `sha256:${sha256}` };
  }

  private digestOf(skill: FixtureSkill): string {
    return revisionDigest(skill.files.map((f) => ({ path: f.path, file_class: f.file_class, sha256: sha256Hex(f.text) })));
  }

  private eligible(p: Principal, skill: FixtureSkill): boolean {
    const source = this.source(skill.source_id);
    return source.enabled && !source.owner_only && p.granted_sources.includes(skill.source_id)
      && !skill.private && skill.policy_enabled && skill.audience.includes(p.role);
  }

  private source(id: string): FixtureSource {
    return this.sources.find((s) => s.source_id === id)!;
  }

  private idOf(s: FixtureSkill): string {
    return `skill:${this.fixture.brain_id}:${s.source_id}:${this.source(s.source_id).source_incarnation}:${s.pack_id}:${s.name}`;
  }

  private published(id: string): FixtureSkill {
    const skill = this.skills.find((s) => this.idOf(s) === id);
    if (!skill) throw new Error(`no published skill ${id}`);
    return skill;
  }

  private sealCursor(c: CursorState): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.cursorKey, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(c), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
  }

  private openCursor(cursor: string): CursorState | null {
    try {
      const raw = Buffer.from(cursor, 'base64url');
      const decipher = createDecipheriv('aes-256-gcm', this.cursorKey, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')) as CursorState;
    } catch {
      return null;
    }
  }
}

interface CursorState {
  principal: string;
  view: string;
  offset: number;
  limit: number;
  expires: number;
}
