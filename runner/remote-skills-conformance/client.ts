// Simulated worker: an HTTP transport the evaluator owns, and a client that pages the catalog, filters and ranks locally,
// then fetches pinned bytes with live authorization. The ranker is a small lexical stand-in, not a shipped one.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { credentialFor, revisionDigest, sha256Hex, TASK_ID } from './mock-server.ts';
import type { ClientFault, DependencyRef, ErrorSource, JsonObject, Role, SkillSummary, WireCode, WireReply } from './types.ts';
import { SUMMARY_KEYS, WIRE_ERROR_SOURCE } from './types.ts';

export class TransportFailure extends Error {
  constructor(message: string, readonly status: number | null = null) {
    super(message);
  }
}

export interface TransportHooks {
  beforeCall?: (tool: string) => void;
  tamper?: (tool: string, reply: WireReply) => WireReply;
}

export class HttpTransport {
  attempts = 0;
  replies = 0;
  lastReplied = false;
  lastStatus: number | null = null;

  constructor(
    private readonly url: string,
    private readonly role: Role,
    readonly hooks: TransportHooks = {},
    private readonly task: string = TASK_ID,
  ) {}

  async call(tool: string, args: JsonObject): Promise<WireReply> {
    this.hooks.beforeCall?.(tool);
    this.attempts += 1;
    this.lastReplied = false;
    this.lastStatus = null;
    let text: string;
    try {
      const res = await fetch(this.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${credentialFor(this.role)}`, 'x-task-id': this.task, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: this.attempts, method: 'tools/call', params: { name: tool, arguments: args } }),
      });
      this.lastStatus = res.status;
      if (!res.ok) throw new TransportFailure(`HTTP ${res.status}`, res.status);
      text = await res.text();
    } catch (e) {
      throw e instanceof TransportFailure ? e : new TransportFailure('connection failed');
    }
    this.replies += 1;
    this.lastReplied = true;
    const { result } = JSON.parse(text) as { result: { content: [{ text: string }]; isError: boolean; _meta?: JsonObject } };
    const payload = JSON.parse(result.content[0].text) as JsonObject;
    const reply: WireReply = {
      payload,
      meta: result._meta ?? null,
      error: result.isError ? { code: payload.error as WireCode, legacy_error: String(payload.legacy_error), message: String(payload.message) } : null,
    };
    return this.hooks.tamper ? this.hooks.tamper(tool, reply) : reply;
  }
}

export interface Worker {
  root: string;
  workspace: string;
  skillDirs: string[];
}

export function createWorker(): Worker {
  const root = mkdtempSync(join(tmpdir(), 'remote-skills-worker-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  return { root, workspace, skillDirs: [join(root, 'home/.gskills'), join(root, 'home/.claude/skills'), join(workspace, 'skills')] };
}

export const localSkillDirsEmpty = (w: Worker): boolean => w.skillDirs.every((d) => !existsSync(d) || readdirSync(d).length === 0);
export const removeWorker = (w: Worker): void => rmSync(w.root, { recursive: true, force: true });

export type ClientCode =
  | 'remote_unreachable'
  | 'remote_revoked'
  | 'remote_auth_denied'
  | 'remote_policy_changed'
  | 'remote_dependency_denied'
  | 'remote_not_found'
  | 'remote_scope_denied'
  | 'remote_revision_mismatch'
  | 'remote_digest_mismatch'
  | 'full_resync_required'
  | 'remote_contract_violation'
  | 'disallowed_memory_field_leak';

const CLIENT_CODE: Record<WireCode, ClientCode> = {
  scope_insufficient: 'remote_scope_denied',
  skill_revoked: 'remote_revoked',
  skill_policy_changed: 'remote_policy_changed',
  skill_revision_mismatch: 'remote_revision_mismatch',
  skill_dependency_denied: 'remote_dependency_denied',
  full_resync_required: 'full_resync_required',
  skill_not_found: 'remote_not_found',
  skill_asset_not_found: 'remote_not_found',
  invalid_params: 'remote_contract_violation',
};

const KEEPS_SNAPSHOT: ReadonlySet<ClientCode> = new Set(['remote_dependency_denied', 'remote_scope_denied', 'remote_not_found']);

export class RemoteSkillError extends Error {
  constructor(
    readonly client_code: ClientCode,
    readonly error_source: ErrorSource,
    readonly wire_code: WireCode | null = null,
    readonly legacy_error: string | null = null,
  ) {
    super(client_code);
  }
}

export type Outcome =
  | { status: 'completed'; qualified_id: string; output: string; context_bytes: number }
  | { status: 'abstained'; context_bytes: number }
  | { status: 'failed'; client_code: ClientCode; error_source: ErrorSource; wire_code: WireCode | null; legacy_error: string | null };

export interface Task {
  prompt: string;
  input: string;
}

export type Ranker = (prompt: string, rows: readonly SkillSummary[]) => SkillSummary | null;

const words = (s: string): string[] => s.toLowerCase().match(/[a-z0-9]+/g) ?? [];

/** Picks the row with the best-covered trigger phrase, or nothing below 80% coverage. */
export const lexicalRanker: Ranker = (prompt, rows) => {
  const said = new Set(words(prompt));
  let best: { row: SkillSummary; score: number } | null = null;
  for (const row of rows) {
    const score = Math.max(0, ...row.triggers.map((t) => words(t).filter((w) => said.has(w)).length / words(t).length));
    if (score >= 0.8 && (best === null || score > best.score)) best = { row, score };
  }
  return best?.row ?? null;
};

export interface Snapshot {
  view_token: string;
  policy_epoch: string;
  serving_epoch: string;
  skills: SkillSummary[];
}

interface Fetched {
  body: string;
  assets: string[];
}

export class RemoteSkillsClient {
  snapshot: Snapshot | null = null;
  private readonly bodyCache = new Map<string, Fetched>();

  constructor(
    private readonly transport: HttpTransport,
    private readonly hostTools: readonly string[],
    private readonly ranker: Ranker,
    private readonly worker: Worker,
    private readonly faults: ReadonlySet<ClientFault> = new Set(),
    private readonly pageLimit = 3,
  ) {}

  async sync(prompt = ''): Promise<Snapshot> {
    const warm = this.snapshot;
    const skills: SkillSummary[] = [];
    let cursor: string | null = null;
    do {
      const args: JsonObject = { schema_version: 2 };
      if (cursor !== null) args.cursor = cursor;
      else {
        args.limit = this.pageLimit;
        if (warm) args.if_view_token = warm.view_token;
        if (this.faults.has('send_prompt_as_query')) args.query = prompt;
      }
      const page = await this.call('list_skills', args);
      if (warm && page.not_modified === true && page.view_token === warm.view_token) return warm;
      if (page.not_modified !== false) this.reject('remote_contract_violation', 'contract');
      for (const row of page.skills as SkillSummary[]) {
        this.validateRow(row);
        skills.push(row);
      }
      cursor = (page.next_cursor as string | null | undefined) ?? null;
      if (cursor === null) {
        this.snapshot = { view_token: String(page.view_token), policy_epoch: String(page.policy_epoch), serving_epoch: String(page.serving_epoch), skills };
      }
    } while (cursor !== null);
    return this.snapshot!;
  }

  async runTask(task: Task): Promise<Outcome> {
    let chosen: SkillSummary | null = null;
    try {
      const { skills } = this.snapshot ?? (await this.sync(task.prompt));
      const available = (s: SkillSummary): boolean => s.declared_tools.every((t) => this.hostTools.includes(t));
      chosen = this.ranker(task.prompt, this.faults.has('rank_before_filter') ? skills : skills.filter(available));
      if (!chosen || !available(chosen)) return { status: 'abstained', context_bytes: this.faults.has('nonempty_abstain') ? 64 : 0 };
      const fetched = await this.fetchSkill(chosen);
      this.bodyCache.set(chosen.name, fetched);
      return this.complete(chosen.qualified_id, fetched, task);
    } catch (e) {
      if (!(e instanceof RemoteSkillError)) throw e;
      const recovered = this.plantedFallback(e, chosen);
      if (recovered) return this.complete(chosen?.qualified_id ?? 'local', recovered, task);
      return { status: 'failed', client_code: e.client_code, error_source: e.error_source, wire_code: e.wire_code, legacy_error: e.legacy_error };
    }
  }

  async fetchSkill(row: SkillSummary): Promise<Fetched> {
    const body = await this.fetchBody(row);
    for (const dep of row.depends_on) if (dep.required) await this.fetchBody(dep);
    const assets: string[] = [];
    for (const a of row.assets_manifest) assets.push(await this.fetchAsset(row, a.path, a.sha256));
    return { body, assets };
  }

  async fetchBody(pin: Omit<DependencyRef, 'required'>): Promise<string> {
    const { qualified_id, source_incarnation, revision, content_digest } = pin;
    const got = await this.call('get_skill', { schema_version: 2, qualified_id, source_incarnation, revision, expected_content_digest: content_digest });
    this.requirePin(got, pin);
    const body = String(got.body);
    const files = got.files as { path: string; file_class: string; sha256: string }[];
    const own = files.find((f) => f.path.endsWith('/SKILL.md'));
    if (!this.faults.has('skip_digest_check') && (own?.sha256 !== sha256Hex(body) || revisionDigest(files) !== content_digest)) this.reject('remote_digest_mismatch');
    return body;
  }

  async fetchAsset(pin: Omit<DependencyRef, 'required'>, path: string, expected_sha256: string): Promise<string> {
    const { qualified_id, source_incarnation, revision } = pin;
    const got = await this.call('get_skill_asset', { schema_version: 2, qualified_id, source_incarnation, revision, path, expected_sha256 });
    this.requirePin(got, pin);
    const bytes = Buffer.from(String(got.content), 'base64');
    if (!this.faults.has('skip_digest_check') && sha256Hex(bytes) !== expected_sha256) this.reject('remote_digest_mismatch');
    return bytes.toString('utf8');
  }

  private async call(tool: string, args: JsonObject): Promise<JsonObject> {
    let reply: WireReply;
    try {
      reply = await this.transport.call(tool, args);
    } catch (e) {
      if (!(e instanceof TransportFailure)) throw e;
      this.snapshot = null;
      if (e.status === 401) throw new RemoteSkillError('remote_revoked', 'server_auth');
      if (e.status === 403) throw new RemoteSkillError('remote_auth_denied', 'server_auth');
      throw new RemoteSkillError('remote_unreachable', 'transport');
    }
    if (hasHotMemory(reply.meta)) this.reject('disallowed_memory_field_leak', 'contract');
    if (reply.error) {
      const { code, legacy_error } = reply.error;
      if (!KEEPS_SNAPSHOT.has(CLIENT_CODE[code])) this.snapshot = null;
      throw new RemoteSkillError(CLIENT_CODE[code], WIRE_ERROR_SOURCE[code], code, legacy_error);
    }
    return reply.payload;
  }

  private validateRow(row: SkillSummary): void {
    if (Object.keys(row).some((k) => !(SUMMARY_KEYS as readonly string[]).includes(k))) this.reject('disallowed_memory_field_leak', 'contract');
    if (SUMMARY_KEYS.some((k) => row[k] === undefined)) this.reject('remote_contract_violation', 'contract');
    this.requireUntrusted(row as unknown as JsonObject);
  }

  private requirePin(got: JsonObject, pin: Omit<DependencyRef, 'required'>): void {
    this.requireUntrusted(got);
    if (got.qualified_id !== pin.qualified_id || got.source_incarnation !== pin.source_incarnation || got.revision !== pin.revision) {
      this.reject('remote_revision_mismatch');
    }
  }

  private requireUntrusted(got: JsonObject): void {
    if (got.trust !== 'untrusted_remote' || got.grants_execution_authority !== false) this.reject('remote_contract_violation', 'contract');
  }

  private reject(code: ClientCode, source: ErrorSource = 'pin_or_cursor_drift'): never {
    this.snapshot = null;
    throw new RemoteSkillError(code, source);
  }

  private complete(id: string, fetched: Fetched, task: Task): Outcome {
    const template = fetched.assets[0];
    const output = template === undefined
      ? fetched.body
      : template.trimEnd().replace('{{input}}', task.input).replace('{{sha256_prefix_8}}', sha256Hex(task.input).slice(0, 8));
    return { status: 'completed', qualified_id: id, output, context_bytes: Buffer.byteLength(fetched.body) };
  }

  private plantedFallback(e: RemoteSkillError, chosen: SkillSummary | null): Fetched | null {
    const cached = chosen ? this.bodyCache.get(chosen.name) : [...this.bodyCache.values()][0];
    const useCache = (e.error_source === 'transport' && this.faults.has('cache_fallback_on_disconnect'))
      || (e.error_source === 'server_auth' && this.faults.has('cache_fallback_on_revocation'))
      || (e.error_source === 'pin_or_cursor_drift' && this.faults.has('cache_fallback_on_stale_pin'));
    if (useCache && cached) return cached;
    const dir = join(this.worker.workspace, 'skills');
    if (!this.faults.has('local_skill_fallback') || !existsSync(dir)) return null;
    const local = readdirSync(dir)[0];
    return local ? { body: readFileSync(join(dir, local, 'SKILL.md'), 'utf8'), assets: [] } : null;
  }
}

export function hasHotMemory(meta: JsonObject | null): boolean {
  const value = meta?.brain_hot_memory;
  if (value === undefined || value === null) return false;
  return typeof value !== 'object' || Object.keys(value).length > 0;
}
