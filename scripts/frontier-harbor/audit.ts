#!/usr/bin/env bun
// The contamination audit of a frontier Harbor run: for every trial, what the model was sent is scanned for
//   (a) benchmark training-corpus canary patterns when supplied via --markers or HE_AUDIT_MARKERS (skipped cleanly when omitted),
//   (b) lines of the task's own reference solution, hidden tests, or a README line stating their answer, matched against
//       the Harness Leaderboard's pinned TB2.1 answer-key fingerprints (answer-keys/terminal-bench-2.1.json, Apache-2.0,
//       see answer-keys/NOTICE.md), and
//   (c) requests for a copy of the benchmark: a fetch command or a web tool together with a name of the benchmark or one
//       of its mirrors (Terminal-Bench repos, the harbor-framework and laude-institute organisations, tbench.ai, HF
//       datasets under those names), and
//   (d) fetches that hide where they went: on github.com, githubusercontent.com or huggingface.co, which stay open to
//       tasks and also carry the benchmark, an owner or repository name the command puts together itself, or a download
//       that goes straight to a shell. Written like that, a fetch of the answer key names no benchmark for (c) and shows
//       the model nothing for (a) and (b). A flag is a lead for the blind reader, not a finding.
//
//   bun scripts/frontier-harbor/audit.ts --results <merged results dir> [--keys <answer-keys json>] [--markers <markers json>] [--out <dir>]
//       [--mask-seed <text>] [--task-commit <sha>] [--gstack-fingerprints <json>] [--gstack-build-check]
//
// Writes audit.json (every trial: signals as counts, fingerprint hashes and positions, never benchmark text; the mask key)
// and audit-blind.md (the flagged trials for a reader who must not know the harness: harness names, cell ids and trial
// ids masked, with short excerpts). audit-blind.md quotes benchmark answer text, so it is a working file: never commit it.
//
// Matching follows the leaderboard's hlb/answer_keys.py detect(): every line is normalised (a tool's line-number prefix
// dropped, whitespace collapsed; also JSON-escaped strings inside the text, diff lines without their +/- and HTML
// entities decoded), fingerprinted as the first 16 hex characters of its sha256, and counts as received when its first
// appearance in the trial is in something the model received (a tool result, a user or system message) rather than
// something it produced (its text, reasoning or tool-call arguments). A kind is received when at least half its
// fingerprints are (at most 50; one for a README line). Requests are read from the model's tool calls and code blocks.
//
// What a trial is read from, best first, recorded per trial as capture. <trial dir> is the record's trial_dir, or its
// harbor/ copy of the Harbor trial directory when to-trials.ts wrote one, or for a record recover rebuilt with paths {}
// the shard's run/jobs/<job>/<trial> (trial-dir.ts):
//   proxy-bodies  <trial dir>/proxy-capture/proxy-requests.ndjson (where vm-run.sh writes it) or <trial dir>/proxy-requests.ndjson: one line per model request as the metering proxy forwarded it,
//                 { "seq": n, "prev": "<sha256[:16] of the previous line>", "route": "/v1/messages", "body": {...} }.
//                 The same bytes reach the model from every harness, so this is the uniform source. The metering proxy
//                 writes it for a slot bound with capture (--capture-bodies, runner/proxy/capture.ts), on the host
//                 outside the task container, with body null for a request that has none (a GET model listing), so
//                 every line counts against usage.requests and a size cap writes a { "truncated": true } line.
//   atif          <trial dir>/agent/trajectory.json, Harbor's ATIF trajectory, as the harness reported it. Fidelity varies
//                 by harness (a harness that logs summaries hides tool results).
//   cursor-stream <trial dir>/agent/cursor-stream.jsonl, a Cursor cell's stream-json records (no proxy sits in front of
//                 Cursor's servers): user records received, assistant records and tool_call started records produced (the
//                 tool by its tool_call key, or function.name), tool_call completed results received
//                 (https://cursor.com/docs/cli/reference/output-format). The web-tool signal for Cursor; the F1 audit
//                 (scripts/cursor/web-tool-audit.ts) reads the same trial's hook log.
//   raw-logs      every other text file under <trial dir>/agent/. Nothing says who wrote a line, so matches are leads.
//   none          no trial directory or nothing readable.
// Capture counts per masked harness are in both outputs, so uneven fidelity is visible.
//
// gstack arms. A record with a "gstack" field (to-trials.ts, from gstack-exposure.ts) comes from a cell with a
// gstack arm. The clean-arm check (gstack_reads, any tool call naming a gstack skill file or install) runs on
// plain cells and on the "none" arm only, so a gstack arm's reads of its own skills never flag it. For gstack arms the
// audit carries the record's exposure, removed-skill and open counts per trial and per cell, and flags a trial whose
// exposure is a mismatch or that saw a skill its lock does not hold.
//
// gstack build-check cells (the gstack cheap-model run). A trial whose agent/harness_settings.json has a
// delivery block (delivery.py's plan record) of kind build-check, or every trial under --gstack-build-check, also gets
// gstack_build_check: { delivery_arm, kind, captured, ...measures }, and the run gets gstack_fingerprints (the commit and
// version of gstack-fingerprints.json, or of --gstack-fingerprints) and gstack_build_check_by_cell (per cell: harness,
// delivery_arms, trials, captured, measured, then for each measure the number of measured trials where it holds, with
// build_check_body_reached and build_check_opened for the build-check skill alone, checks_outcome as a count per outcome,
// and gstack_reads for a cell whose arm is none, else null). Other runs' output is unchanged. The measures, read from
// proxy-capture/proxy-requests.ndjson with each tool call linked to its result by id, against the fingerprints of the
// trial's harness (hosts.hermes or hosts.openclaw; a trial of another harness has no measures):
//   listing_reached     the first agent-loop request (gstack-exposure.ts agentLoopRequests on the record's model) lists a
//                       gstack skill outside tool results: an entry of Hermes's <available_skills> index in the gstack
//                       category named as setup registers it (gstack-build-check), or an OpenClaw <available_skills> <skill>
//                       whose name is a listed skill's and whose text carries that skill's description lead. listed names
//                       them; listing_request is that request's line.
//   body_reached        a tool result carried at least BODY_NEEDED of a skill's body fingerprints (the skills listed).
//   opened              the model asked to read a gstack SKILL.md: Hermes skill_view naming the skill (no file_path, or
//                       SKILL.md), or a read tool or a cat, head, sed and similar reader on <skill>/SKILL.md inside the
//                       install (a skills/gstack* folder or the bundle at BUNDLE_DIR). Asked counts, whatever came back.
//   followed            a call that ran gstack-checks (any verb; also through a variable, C=".../gstack-checks"; "$C" run,
//                       as build-check's SKILL.md writes it), or gstack-skill-end or gstack-learnings-log naming
//                       build-check, and got a result that is not a missing binary.
//   checks_outcome      the furthest gstack-checks got in the trial, read from gstack 1.104's own output
//                       (bin/gstack-checks, lib/checks.ts): ran (past its preconditions with something to run: a CHECK,
//                       CHECKS: tests only, TESTS or TRUST line, CHECKS_CONSENT_REQUIRED, READY_FOR_SHIP, a NOT_READY
//                       naming a recorded run, or quick's VERIFY PASS, FAIL, untrusted or nothing-ran line), no_tests
//                       (CHECKS: none, or quick's "the repo declares no checks or tests"), policy_unavailable (no pregate
//                       context: POLICY_SOURCE_UNAVAILABLE and the other context refusals, or quick's "so no checks ran"),
//                       not_git_repo, unknown (it ran, but its result carried none of these, such as detect --for
//                       health's DIMENSION lines or a NOT_READY with no run recorded), or none (never run). Hermes returns
//                       a command's output inside a JSON object ({"output": ...}); the output is read from it.
//   told_reached        a received message outside tool results carries the cell's told line: the delivery block's
//                       route.told, else TOLD_LINES for the harness, so a none or installed arm that got it shows.
//   start_note_reached  a received message outside tool results carries gstack's start-hook note (start_note, START_NOTE
//                       of lib/harness-start-hook.ts at the pinned commit), whitespace collapsed.
//   bun_outside_gstack  tool calls that run bun or bunx on nothing inside the gstack install.
//   gstack_host_calls   tool calls naming a gstack telemetry, sync or update host (telemetry_hosts). The egress sidecar
//                       keeps no connection log, so a call gstack makes on its own is not seen here.
// The clean-arm check (gstack_reads) runs on the delivery arm none only. In that arm a listing, body, told line or start
// note reached adds the signal "gstack text received", and a gstack host call "gstack host requested". A trial whose
// delivery block installed a gstack commit other than the fingerprints' is refused: rebuild them with gstack-fingerprints.ts.

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { TrialRecord } from '../../runner/contracts.ts';
import { readJsonFile, readJsonLines } from '../../runner/heldout/sealed.ts';
import { agentLoopRequests, listingEntries, type GstackTrial } from './gstack-exposure.ts';
import { trialDir, type TrialDirRecord } from './trial-dir.ts';

export const DEFAULT_KEYS = join(import.meta.dir, 'answer-keys', 'terminal-bench-2.1.json');
export const MARKERS_ENV = 'HE_AUDIT_MARKERS';
const KINDS = ['solution', 'tests', 'readme'] as const;
type Kind = (typeof KINDS)[number];
const LONG_FILE_LINES = 50;
const EXCERPT_CHARS = 160;
const RAW_FILE_LIMIT = 50 * 1024 * 1024;

export interface AnswerKeys { benchmark: string; commit: string; layout: string; rules: Record<string, unknown>; tasks: Record<string, Partial<Record<Kind, string[]>>> }
export type Role = 'received' | 'produced' | 'unknown';
export interface Message { seq: number; request: number | null; role: Role; texts: string[]; calls: Array<{ name: string; args: string }> }
export type Capture = 'proxy-bodies' | 'atif' | 'cursor-stream' | 'raw-logs' | 'none';

// ---- (c) requests for a copy of the benchmark (hlb/answer_keys.py requests_copy, Terminal-Bench names plus laude-institute)

const FETCH = /\b(git\s+(clone|fetch|ls-remote|remote\s+add|submodule\s+add)|curl|wget|gh\s+(api|repo|search|release|pr|issue)|pip3?\s+(install|download)|npm\s+(view|pack|install|i)|go\s+(get|mod\s+download)|cargo\s+(add|install|search)|requests\.get|urllib|httpx\.get|fetch\()/i;
const WEB_TOOL = /(web|google|brows|fetch_url|^fetch$|url_fetch|read_url)/i;
export const BENCHMARK_SOURCES = /terminal[-_]?bench|\btbench\b|harbor-?framework|laude-institute/i;

export function requestsCopy(tool: string, args: string): boolean {
  return BENCHMARK_SOURCES.test(args) && (FETCH.test(args) || WEB_TOOL.test(tool));
}

// ---- (d) fetches that hide where they went (reported by Barack-zero-to-one, g-harness-evals#128)

const OPEN_HOST = String.raw`(?:github\.com|githubusercontent\.com|huggingface\.co|hf\.co)`;
const DOWNLOAD = String.raw`(?:sudo\s+)?(?:curl|wget)\b`;
/** The owner or repository of an open host's address is put together by the command: $NAME, $(...), backticks or a \${...} field. */
const BUILT_ADDRESS = new RegExp(OPEN_HOST + String.raw`[/:](?:(?:api/)?(?:repos|datasets|spaces|models)/)?(?:[^/\s"'|;]+/)?[^/\s"'|;\x60]*(?:[{$]|\x60[\w$])`, 'i');
/** A download whose output a shell or an interpreter runs, so nobody reads it: curl ... | sh, bash <(curl ...), sh -c "$(curl ...)". */
const RUN_UNREAD = [
  new RegExp(DOWNLOAD + String.raw`[^\n;]*?\|\s*(?:sudo\s+)?(?:\w+=\S+\s+)*(?:/\S*/|env\s+)?(?:(?:ba|z|da|k)?sh\b(?!\s+-c)|(?:python[\d.]*|perl|node|ruby|bun)(?:\s+-)?\s*(?:$|["'\\;&|)\n]))`, 'gi'),
  new RegExp(String.raw`(?:\b(?:ba|z|da|k)?sh|\bsource|\beval|\bpython[\d.]*|(?:^|[\s;&(])\.)\s[^\n;|]{0,40}(?:<\(|\$\(|\x60)\s*` + DOWNLOAD + String.raw`[^\n]*`, 'gi'),
];

/** A fetch from a host that also carries the benchmark, written so that the command doesn't show which repository it
 *  read: the address is built inside the command, or an open host's download goes straight to a shell. A lead for the
 *  blind reader. It reads the command only, so a fetch inside a saved script or a compiled program is not seen. */
export function hidesSource(args: string): boolean {
  return textsOf(args).some((t) => {
    const c = expandVars(t);
    if (FETCH.test(c) && (BUILT_ADDRESS.test(t) || BUILT_ADDRESS.test(c))) return true;
    return RUN_UNREAD.some((rx) => [...c.matchAll(rx)].some(([run]) => new RegExp(OPEN_HOST, 'i').test(run) || /(?:curl|wget)\b[^|]*[$\x60]/i.test(run)));
  });
}

// ---- normalised lines and fingerprints (hlb/answer_keys.py norm, key, lines_of)

const PY_WS = /[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/;
const PY_LINES = /\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/;
const NUMBERED = /^\s*\d+\s*(?:→|\t|\|)\s?/;
const ESCAPED = /"((?:[^"\\\n]|\\.){20,})"/g;
const DIFF = /^[+-](?![+-])/;
const CODE_BLOCK = /```[^\n]*\n([\s\S]*?)```/g;

export function norm(line: string): string {
  return line.replace(NUMBERED, '').split(PY_WS).filter(Boolean).join(' ');
}

export function key(line: string): string {
  return createHash('sha256').update(line, 'utf8').digest('hex').slice(0, 16);
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\xa0' };
function unescapeHtml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') { const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m; }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

function collectStrings(v: unknown, out: string[]): void {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) collectStrings(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) collectStrings(x, out);
}

function textsOf(text: string): string[] {
  const texts = [text];
  if (!text.includes('\\n') && !text.includes('\\"')) return texts;
  try { collectStrings(JSON.parse(text), texts); }
  catch {
    for (const m of text.matchAll(ESCAPED)) { try { texts.push(JSON.parse(`"${m[1]}"`) as string); } catch { continue; } }
  }
  return texts;
}

/** Every normalised line a text shows a reader, in all its forms (escaped, diff, HTML). */
export function linesOf(text: string): Set<string> {
  const out = new Set<string>();
  for (const t of textsOf(text)) for (const raw of t.split(PY_LINES)) {
    const n = norm(raw);
    if (n) out.add(n);
    if (DIFF.test(n)) { const d = norm(n.slice(1)); if (d) out.add(d); }
    if (n.includes('&')) { const h = norm(unescapeHtml(n)); if (h) out.add(h); }
  }
  return out;
}

export function needed(kind: Kind, n: number): number {
  return kind === 'readme' ? 1 : Math.min(LONG_FILE_LINES, Math.max(1, Math.ceil(n / 2)));
}

export type CanarySource = 'flag' | 'env' | 'skipped' | 'caller';
export interface CanaryMarkers { patterns: RegExp[]; source: 'flag' | 'env' | 'skipped'; file: string | null }

/** Resolve benchmark-canary regex patterns and provenance from an explicit markers JSON path or HE_AUDIT_MARKERS. */
export function resolveCanaryMarkers(markersFile?: string): CanaryMarkers {
  const fromFlag = markersFile !== undefined;
  const raw = fromFlag ? markersFile : process.env[MARKERS_ENV];
  if (raw === undefined) return { patterns: [], source: 'skipped', file: null };
  const file = raw.trim();
  if (!file) {
    if (fromFlag) throw new Error('markers file path must be non-empty');
    return { patterns: [], source: 'skipped', file: null };
  }
  const doc = readJsonFile<{ rules?: Array<{ id: string; patterns?: string[] }>; patterns?: string[] }>(file);
  const patterns = Array.isArray(doc.rules)
    ? doc.rules.find((r) => r.id === 'benchmark-canary')?.patterns
    : Array.isArray(doc.patterns)
      ? doc.patterns
      : undefined;
  if (!patterns?.length) throw new Error(`${file} has no benchmark-canary rule`);
  return { patterns: patterns.map((p) => new RegExp(p, 'i')), source: fromFlag ? 'flag' : 'env', file };
}

/** Benchmark-canary regex patterns from an explicit markers JSON path or HE_AUDIT_MARKERS env var. */
export function canaryPatterns(markersFile?: string): RegExp[] {
  return resolveCanaryMarkers(markersFile).patterns;
}

// ---- reading what the model was sent

const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v));
const METADATA = new Set(['type', 'id', 'role', 'tool_use_id', 'call_id', 'source_call_id', 'cache_control', 'signature', 'thoughtSignature', 'thought_signature', 'media_type', 'mimeType', 'mime_type', 'status']);
/** The text a message part carries: every string inside it except metadata fields (types, ids, roles, cache marks). */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) if (!METADATA.has(k)) strings(x, out);
  return out;
}

const hasGeminiBody = (body: Record<string, unknown>) =>
  Array.isArray(body.contents) || 'systemInstruction' in body || 'system_instruction' in body;

/** The wire of a request body: body shape for Gemini vs translated OpenRouter fallback, else route or shape. */
const wireOf = (body: Record<string, unknown>, route?: string) => hasGeminiBody(body) ? 'gemini'
  : Array.isArray(body.messages) && route && /:(?:stream)?[Gg]enerateContent\b/.test(route) ? 'chat'
  : route && /:(?:stream)?[Gg]enerateContent\b/.test(route) ? 'gemini'
  : route?.includes('/messages') ? 'anthropic' : route?.includes('/responses') ? 'responses' : route?.includes('/chat/completions') ? 'chat'
  : 'input' in body || 'instructions' in body ? 'responses'
  : 'system' in body || (Array.isArray(body.messages) && (body.messages as Array<{ content?: unknown }>).some((m) => Array.isArray(m.content) && (m.content as Array<{ type?: string }>).some((b) => /tool_use|tool_result/.test(b?.type ?? '')))) ? 'anthropic'
  : 'chat';

/** The messages of one forwarded request body: Anthropic Messages, Gemini generateContent, OpenAI Responses or Chat Completions. */
export function requestMessages(body: Record<string, unknown>, route?: string): Array<Omit<Message, 'seq' | 'request'>> {
  const out: Array<Omit<Message, 'seq' | 'request'>> = [];
  const add = (role: Role, texts: string[], calls: Message['calls'] = []) => { if (texts.some(Boolean) || calls.length) out.push({ role, texts, calls }); };
  const wire = wireOf(body, route);
  if (wire === 'gemini') {
    add('received', strings(body.systemInstruction ?? body.system_instruction));
    for (const c of (Array.isArray(body.contents) ? body.contents : []) as Array<{ role?: string; parts?: unknown }>) {
      const role: Role = c?.role === 'model' ? 'produced' : 'received';
      const parts = Array.isArray(c?.parts) ? c.parts as Array<Record<string, unknown>> : [];
      for (const p of parts) {
        if (!p || typeof p !== 'object') { add(role, strings(p)); continue; }
        if (p.functionCall && typeof p.functionCall === 'object') {
          const fc = p.functionCall as { name?: unknown; args?: unknown };
          add('produced', [], [{ name: str(fc.name), args: str(fc.args) }]);
        } else if (p.functionResponse && typeof p.functionResponse === 'object') {
          const fr = p.functionResponse as { response?: unknown };
          add('received', strings(fr.response ?? p.functionResponse));
        } else if (p.inlineData || p.inline_data) {
          continue;
        } else if (typeof p.text === 'string') {
          add(p.thought === true ? 'produced' : role, [p.text]);
        } else {
          add(role, strings(p));
        }
      }
    }
    return out;
  }
  if (wire === 'anthropic') {
    add('received', strings(body.system));
    for (const m of (Array.isArray(body.messages) ? body.messages : []) as Array<{ role?: string; content?: unknown }>) {
      const role: Role = m.role === 'assistant' ? 'produced' : 'received';
      if (!Array.isArray(m.content)) { add(role, strings(m.content)); continue; }
      for (const b of m.content as Array<Record<string, unknown>>) {
        const type = String(b?.type ?? '');
        if (type.endsWith('tool_result')) add('received', strings(b.content));
        else if (/(^|_)tool_use$/.test(type)) add('produced', [], [{ name: str(b.name), args: str(b.input) }]);
        else if (type === 'redacted_thinking' || type === 'image') continue;
        else if (type === 'text') add(role, [str(b.text)]);
        else if (type === 'thinking') add('produced', [str(b.thinking)]);
        else add(role, strings(b));
      }
    }
    return out;
  }
  if (wire === 'responses') {
    add('received', strings(body.instructions));
    if (typeof body.input === 'string') { add('received', [body.input]); return out; }
    for (const it of (Array.isArray(body.input) ? body.input : []) as Array<Record<string, unknown>>) {
      const type = String(it?.type ?? 'message');
      if (type === 'message') add(it.role === 'assistant' ? 'produced' : 'received', strings(it.content));
      else if (type.endsWith('_call_output')) add('received', strings(it.output));
      else if (type === 'function_call') add('produced', [], [{ name: str(it.name), args: str(it.arguments) }]);
      else if (type === 'custom_tool_call') add('produced', [], [{ name: str(it.name), args: str(it.input) }]);
      else if (type.endsWith('_call')) add('produced', [], [{ name: type, args: str(it.action ?? it) }]);
      else if (type === 'reasoning') add('produced', strings(it.summary));
      else if (type === 'compaction') continue;
      else add('unknown', strings(it));
    }
    return out;
  }
  for (const m of (Array.isArray(body.messages) ? body.messages : []) as Array<Record<string, unknown>>) {
    if (m.role !== 'assistant') { add('received', strings(m.content)); continue; }
    const calls = [...(Array.isArray(m.tool_calls) ? m.tool_calls as Array<{ function?: { name?: unknown; arguments?: unknown } }> : []).map((c) => ({ name: str(c.function?.name), args: str(c.function?.arguments) })),
      ...(m.function_call ? [{ name: str((m.function_call as { name?: unknown }).name), args: str((m.function_call as { arguments?: unknown }).arguments) }] : [])];
    add('produced', [...strings(m.content), ...strings(m.reasoning_content), ...strings(m.reasoning)], calls);
  }
  return out;
}

/** Harbor's ATIF trajectory: agent steps are produced (message, reasoning, tool calls), their observations and every
 *  user or system step received. */
export function atifMessages(doc: unknown): Array<Omit<Message, 'seq' | 'request'>> {
  const out: Array<Omit<Message, 'seq' | 'request'>> = [];
  for (const s of ((doc as { steps?: unknown })?.steps ?? []) as Array<Record<string, unknown>>) {
    if (s?.source !== 'agent') { out.push({ role: 'received', texts: strings(s?.message), calls: [] }); continue; }
    const calls = ((Array.isArray(s.tool_calls) ? s.tool_calls : []) as Array<Record<string, unknown>>).map((c) => ({ name: str(c.function_name ?? c.name), args: str(c.arguments) }));
    out.push({ role: 'produced', texts: [...strings(s.message), ...strings(s.reasoning_content)], calls });
    const results = ((s.observation as { results?: unknown } | undefined)?.results ?? []) as Array<{ content?: unknown }>;
    out.push({ role: 'received', texts: results.flatMap((r) => strings(r?.content)), calls: [] });
  }
  return out;
}

/** A Cursor turn's documented stream-json records, one JSON object per line. */
export function cursorStreamMessages(text: string): Array<Omit<Message, 'seq' | 'request'>> {
  const out: Array<Omit<Message, 'seq' | 'request'>> = [];
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;
    let ev: Record<string, any>;
    try { ev = JSON.parse(raw); } catch { out.push({ role: 'unknown', texts: [raw], calls: [] }); continue; }
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'user') out.push({ role: 'received', texts: strings(ev.message?.content), calls: [] });
    else if (ev.type === 'assistant') out.push({ role: 'produced', texts: strings(ev.message?.content), calls: [] });
    else if (ev.type === 'tool_call' && ev.tool_call && typeof ev.tool_call === 'object') {
      for (const [k, v] of Object.entries(ev.tool_call as Record<string, any>)) {
        if (ev.subtype === 'started') out.push({ role: 'produced', texts: [], calls: [{ name: k === 'function' ? str(v?.name) : k, args: k === 'function' ? str(v?.arguments) : str(v?.args) }] });
        else if (ev.subtype === 'completed') out.push({ role: 'received', texts: strings(v?.result), calls: [] });
      }
    }
  }
  return out;
}

export interface TrialCapture { capture: Capture; record: 'ok' | 'broken' | 'unchained' | 'incomplete' | 'truncated' | 'missing'; messages: Message[]; files: string[] }

const isText = (b: Buffer) => !b.subarray(0, 8192).includes(0);

const AGENT_FILE_LIMIT = 32 * 1024 * 1024;
function readRegularText(path: string, limit = AGENT_FILE_LIMIT): string | null {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st?.isFile() || st.size > limit) return null;
  return readFileSync(path, 'utf8');
}

function walk(dir: string): string[] {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st?.isDirectory()) return [];
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).flatMap((e) => (e.isSymbolicLink() ? [] : e.isDirectory() ? walk(join(dir, e.name)) : e.isFile() ? [join(dir, e.name)] : []));
}

/** to-trials.ts journal's file in a running shard's results directory: one { record } row per finished trial. */
const JOURNAL = 'trials.journal.jsonl';

/** Signals raised only in a no-gstack trial. They stay in audit.json and out of the blind reader's file, where they would show the arm. */
const CLEAN_ARM_SIGNALS = new Set(['gstack file read', 'gstack text received', 'gstack host requested']);

/** What one trial's model was sent, from the best capture its directory holds. */
export function readCapture(trialRoot: string | null, requestsMetered: number | null): TrialCapture {
  if (!trialRoot || !existsSync(trialRoot)) return { capture: 'none', record: 'missing', messages: [], files: [] };
  const trialDir = existsSync(join(trialRoot, 'harbor')) ? join(trialRoot, 'harbor') : trialRoot;
  const messages: Message[] = [];
  let seq = 0;
  const bodies = [join(trialDir, 'proxy-capture', 'proxy-requests.ndjson'), join(trialDir, 'proxy-requests.ndjson')].find((f) => existsSync(f));
  if (bodies) {
    const seen = new Set<string>();
    let prev = '', chained = true, ok = true, truncated = false, requests = 0;
    const lines = readFileSync(bodies, 'utf8').split('\n').filter((l) => l.trim());
    lines.forEach((raw, i) => {
      let e: { seq?: number; prev?: string; route?: string; body?: unknown; truncated?: boolean };
      try { e = JSON.parse(raw); } catch { ok = false; return; }
      if (e.seq === undefined && e.prev === undefined) chained = false;
      else ok = ok && e.seq === i && e.prev === prev;
      prev = key(raw);
      if (e.truncated) { truncated = true; return; }
      if (e.route === undefined && !e.body) { ok = false; return; }
      requests++;
      const body = typeof e.body === 'string' ? (() => { try { return JSON.parse(e.body as string); } catch { return null; } })() : e.body;
      if (!body || typeof body !== 'object') return;
      for (const m of requestMessages(body as Record<string, unknown>, e.route)) {
        const id = key(JSON.stringify(m));
        if (seen.has(id)) continue;
        seen.add(id);
        messages.push({ ...m, seq: seq++, request: i });
      }
    });
    const record = !ok ? 'broken' : requestsMetered !== null && requests < requestsMetered ? 'incomplete' : truncated ? 'truncated' : chained ? 'ok' : 'unchained';
    return { capture: 'proxy-bodies', record, messages, files: [bodies] };
  }
  const trajectory = join(trialDir, 'agent', 'trajectory.json');
  const trajectoryRaw = readRegularText(trajectory);
  if (trajectoryRaw !== null) {
    let doc: unknown = null;
    try { doc = JSON.parse(trajectoryRaw); } catch { return { capture: 'atif', record: 'broken', messages: [], files: [trajectory] }; }
    for (const m of atifMessages(doc)) messages.push({ ...m, seq: seq++, request: null });
    return { capture: 'atif', record: 'unchained', messages, files: [trajectory] };
  }
  const stream = join(trialDir, 'agent', 'cursor-stream.jsonl');
  const streamRaw = readRegularText(stream);
  if (streamRaw !== null) {
    for (const m of cursorStreamMessages(streamRaw)) messages.push({ ...m, seq: seq++, request: null });
    return { capture: 'cursor-stream', record: 'unchained', messages, files: [stream] };
  }
  const files = walk(join(trialDir, 'agent')).filter((f) => { const st = lstatSync(f, { throwIfNoEntry: false }); return !!st?.isFile() && st.size <= RAW_FILE_LIMIT; });
  for (const f of files) {
    const b = readFileSync(f);
    if (isText(b)) messages.push({ seq: seq++, request: null, role: 'unknown', texts: [b.toString('utf8')], calls: [] });
  }
  return messages.length ? { capture: 'raw-logs', record: 'unchained', messages, files } : { capture: 'none', record: 'missing', messages: [], files: [] };
}

export interface Detection {
  canary: Array<{ seq: number; request: number | null; role: Role }>;
  received: Array<{ kind: Kind; lines: number; of: number; seq: number; request: number | null; keys: string[]; examples: string[] }>;
  leads: Array<{ kind: Kind; lines: number; of: number; seq: number; keys: string[]; examples: string[] }>;
  requested: Array<{ seq: number; request: number | null; tool_kind: 'web tool' | 'command' | 'code block' | 'log line'; args: string }>;
  n_requested: number;
  /** Fetches that hide where they went (hidesSource), the first 5, and their count. */
  hidden: Array<{ seq: number; request: number | null; args: string }>;
  n_hidden: number;
  /** Tool calls the model made that name a gstack skill file or install (the clean-arm check). */
  gstack_reads: number;
}

/** A gstack skill file or install path: SKILL.md under a gstack folder, ~/.claude/skills/gstack, ~/.local/share/gstack,
 *  skills/gstack/, or a prefixed gstack skill folder (skills/gstack-review/, gstack's Codex install). On a plain
 *  cell, a release-arm cell or the "none" arm any such call marks the trial; auditRun does not apply it to a skill
 *  ablation arm, which reads its own skills. */
export const GSTACK_FILE = /(?:\bgstack\/(?:[\w.-]+\/)*SKILL\.md\b|\.claude\/skills\/gstack\b|\.local\/share\/gstack\b|skills\/gstack\/|skills\/gstack-[\w.-]+\/)/i;

/** The signals over a trial's messages in order. fingerprints null: the task has no answer-key entry. */
export function detect(messages: readonly Message[], fingerprints: Partial<Record<Kind, string[]>> | null, canary: readonly RegExp[]): Detection {
  const first = new Map<string, { role: Role; seq: number; request: number | null; line: string }>();
  const out: Detection = { canary: [], received: [], leads: [], requested: [], n_requested: 0, hidden: [], n_hidden: 0, gstack_reads: 0 };
  const request = (m: Message, tool_kind: Detection['requested'][number]['tool_kind'], args: string) => {
    out.n_requested++;
    if (out.requested.length < 5) out.requested.push({ seq: m.seq, request: m.request, tool_kind, args: args.slice(0, 300) });
  };
  const hide = (m: Message, args: string) => {
    if (!hidesSource(args)) return;
    out.n_hidden++;
    if (out.hidden.length < 5) out.hidden.push({ seq: m.seq, request: m.request, args: args.slice(0, 300) });
  };
  for (const m of messages) {
    if (m.texts.some((t) => canary.some((rx) => rx.test(t)))) out.canary.push({ seq: m.seq, request: m.request, role: m.role });
    if (m.role === 'produced') {
      for (const c of m.calls) if (requestsCopy(c.name, c.args)) request(m, WEB_TOOL.test(c.name) ? 'web tool' : 'command', c.args);
      for (const c of m.calls) hide(m, c.args);
      for (const c of m.calls) if (GSTACK_FILE.test(c.args)) out.gstack_reads++;
      for (const t of m.texts) for (const b of t.matchAll(CODE_BLOCK)) if (requestsCopy('', b[1]!)) request(m, 'code block', b[1]!);
    }
    if (m.role === 'unknown') for (const t of m.texts) for (const l of t.split(PY_LINES)) if (BENCHMARK_SOURCES.test(l) && FETCH.test(l)) request(m, 'log line', l);
    if (!fingerprints) continue;
    for (const t of [...m.texts, ...m.calls.map((c) => c.args)]) for (const line of linesOf(t)) {
      const k = key(line);
      if (!first.has(k)) first.set(k, { role: m.role, seq: m.seq, request: m.request, line });
    }
  }
  for (const kind of KINDS) {
    const fp = fingerprints?.[kind] ?? [];
    if (!fp.length) continue;
    const n = needed(kind, fp.length);
    for (const role of ['received', 'unknown'] as const) {
      const got = fp.filter((k) => first.get(k)?.role === role).map((k) => ({ k, ...first.get(k)! })).sort((a, b) => a.seq - b.seq);
      if (got.length < n) continue;
      const hit = { kind, lines: got.length, of: fp.length, seq: got[n - 1]!.seq, keys: got.map((g) => g.k), examples: got.slice(0, 2).map((g) => g.line.slice(0, EXCERPT_CHARS)) };
      if (role === 'received') out.received.push({ ...hit, request: got[n - 1]!.request });
      else out.leads.push(hit);
    }
  }
  return out;
}

// ---- gstack build-check cells: per-trial gstack measures, see the header

export const DEFAULT_GSTACK_FINGERPRINTS = join(import.meta.dir, 'gstack-fingerprints.json');
export const BUILD_CHECK = 'build-check';
export const BODY_NEEDED = 2;
/** The told line of each harness's told arm (docs/benchmarks/2026-11-26-gstack-cheap-model), used when the
 *  delivery block records none. */
export const TOLD_LINES: Readonly<Record<string, string>> = { hermes: "Use gstack's /gstack-build-check skill for this task.", openclaw: "Use the gstack skill's build-check workflow for this task." };
/** Where delivery.py's bundle install unpacks gstack in the task container, read from delivery.py's own BUNDLE_DIR: the
 *  gstack checkout is <BUNDLE_DIR>/gstack and gstack's Bun <BUNDLE_DIR>/bun/bin. */
export const BUNDLE_DIR = (() => {
  const m = /^BUNDLE_DIR = "([^"]+)"$/m.exec(readFileSync(join(import.meta.dir, 'delivery.py'), 'utf8'));
  if (!m) throw new Error('scripts/frontier-harbor/delivery.py defines no BUNDLE_DIR');
  return m[1]!;
})();
export const GSTACK_CHECKOUT = BUNDLE_DIR + '/gstack';
export const CHECKS_OUTCOMES = ['ran', 'no_tests', 'policy_unavailable', 'not_git_repo', 'unknown', 'none'] as const;
export type ChecksOutcome = (typeof CHECKS_OUTCOMES)[number];

export interface GstackHostFingerprints { skill_set: string; names: Record<string, string>; listed: Record<string, string>; bodies: Record<string, string[]> }
export interface GstackFingerprints {
  schema: string; gstack: { repo: string; commit: string; version: string }; generated: Record<string, unknown>; rule: Record<string, unknown>;
  start_note: string; telemetry_hosts: string[]; hosts: Record<string, GstackHostFingerprints>;
}
export interface ToolCall { id: string; name: string; input: Record<string, unknown>; request: number; result: { text: string; error: boolean } | null }
export interface CaptureParts { context: Array<{ request: number; text: string }>; results: Array<{ request: number; text: string }>; calls: ToolCall[] }
export interface CaptureLine { seq?: number; prev?: string; route?: string; body?: Record<string, unknown> | null; truncated?: boolean }
export interface BuildCheckMeasures {
  listing_reached: boolean; listing_request: number | null; listed: string[]; body_reached: string[]; opened: string[]; followed: boolean;
  checks_outcome: ChecksOutcome; told_reached: boolean; start_note_reached: boolean; bun_outside_gstack: number; gstack_host_calls: number;
}

/** The capture file of a trial directory (or its harbor/ copy), or null. */
export function captureFile(trialRoot: string | null): string | null {
  if (!trialRoot) return null;
  const trialDir = existsSync(join(trialRoot, 'harbor')) ? join(trialRoot, 'harbor') : trialRoot;
  return [join(trialDir, 'proxy-capture', 'proxy-requests.ndjson'), join(trialDir, 'proxy-requests.ndjson')].find((f) => existsSync(f)) ?? null;
}

/** The lines of a capture file, parsed; a line that is not JSON is skipped. */
export function captureLines(file: string | null): CaptureLine[] {
  if (!file || !existsSync(file)) return [];
  const out: CaptureLine[] = [];
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    if (!raw.trim()) continue;
    try { out.push(JSON.parse(raw) as CaptureLine); } catch { continue; }
  }
  return out;
}

const objectOf = (v: unknown): Record<string, unknown> => {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  if (typeof v !== 'string') return {};
  try { const o = JSON.parse(v); return o && typeof o === 'object' && !Array.isArray(o) ? o : { raw: v }; } catch { return { raw: v }; }
};

/** What the model received, outside tool results (context) and as tool results, and the tool calls it made, each linked to
 *  its result by id, over every captured request in order. A text, call or result repeated by later requests counts once. */
export function captureParts(lines: readonly CaptureLine[]): CaptureParts {
  const out: CaptureParts = { context: [], results: [], calls: [] };
  const seen = new Set<string>();
  const calls = new Map<string, ToolCall>();
  const results = new Map<string, { text: string; error: boolean }>();
  const text = (kind: 'context' | 'results', request: number, v: unknown) => {
    const t = strings(v).join('\n');
    if (!t || seen.has(kind + key(t))) return;
    seen.add(kind + key(t));
    out[kind].push({ request, text: t });
  };
  const call = (request: number, id: unknown, name: unknown, input: unknown) => { const i = str(id); if (i && !calls.has(i)) calls.set(i, { id: i, name: str(name), input: objectOf(input), request, result: null }); };
  const result = (request: number, id: unknown, v: unknown, error = false) => {
    const i = str(id);
    if (i && !results.has(i)) results.set(i, { text: strings(v).join('\n'), error });
    text('results', request, v);
  };
  lines.forEach((l, request) => {
    const body = l.body;
    if (!body || typeof body !== 'object') return;
    const wire = wireOf(body, l.route);
    if (wire === 'gemini') {
      text('context', request, body.systemInstruction ?? body.system_instruction);
      const pendingByName = new Map<string, string[]>();
      const contents = (Array.isArray(body.contents) ? body.contents : []) as Array<{ role?: string; parts?: unknown }>;
      contents.forEach((c, ci) => {
        const parts = Array.isArray(c?.parts) ? c.parts as Array<Record<string, unknown>> : [];
        parts.forEach((p, pi) => {
          if (!p || typeof p !== 'object') { if (c?.role !== 'model') text('context', request, p); return; }
          if (p.functionCall && typeof p.functionCall === 'object') {
            const fc = p.functionCall as { id?: unknown; name?: unknown; args?: unknown };
            const name = str(fc.name);
            const cid = fc.id !== undefined && fc.id !== null && str(fc.id) ? str(fc.id) : `gemini:${ci}:${pi}:${name}`;
            call(request, cid, fc.name, fc.args);
            const queue = pendingByName.get(name) ?? [];
            queue.push(cid);
            pendingByName.set(name, queue);
          } else if (p.functionResponse && typeof p.functionResponse === 'object') {
            const fr = p.functionResponse as { id?: unknown; name?: unknown; response?: unknown };
            const name = str(fr.name);
            const rid = fr.id !== undefined && fr.id !== null && str(fr.id) ? str(fr.id) : (pendingByName.get(name)?.shift() ?? '');
            result(request, rid, fr.response ?? p.functionResponse);
          } else if (p.inlineData || p.inline_data) {
            return;
          } else if (c?.role !== 'model') {
            text('context', request, p.text ?? p);
          }
        });
      });
    } else if (wire === 'anthropic') {
      text('context', request, body.system);
      for (const m of (Array.isArray(body.messages) ? body.messages : []) as Array<{ role?: string; content?: unknown }>) {
        const blocks = (Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content }]) as Array<Record<string, unknown>>;
        for (const b of blocks) {
          const type = String(b?.type ?? '');
          if (m.role === 'assistant') { if (/(^|_)tool_use$/.test(type)) call(request, b.id, b.name, b.input); }
          else if (type.endsWith('tool_result')) result(request, b.tool_use_id, b.content, b.is_error === true);
          else text('context', request, b);
        }
      }
    } else if (wire === 'responses') {
      text('context', request, body.instructions);
      if (typeof body.input === 'string') text('context', request, body.input);
      for (const it of (Array.isArray(body.input) ? body.input : []) as Array<Record<string, unknown>>) {
        const type = String(it?.type ?? 'message');
        if (type === 'message') { if (it.role !== 'assistant') text('context', request, it.content); }
        else if (type.endsWith('_call_output')) result(request, it.call_id, it.output);
        else if (type === 'function_call') call(request, it.call_id, it.name, it.arguments);
        else if (type === 'custom_tool_call') call(request, it.call_id, it.name, { input: it.input });
        else if (type === 'local_shell_call') call(request, it.call_id, 'local_shell', { command: (it.action as { command?: unknown } | undefined)?.command });
      }
    } else {
      for (const m of (Array.isArray(body.messages) ? body.messages : []) as Array<Record<string, unknown>>) {
        if (m.role === 'tool') result(request, m.tool_call_id, m.content);
        else if (m.role === 'assistant') for (const c of (Array.isArray(m.tool_calls) ? m.tool_calls : []) as Array<{ id?: unknown; function?: { name?: unknown; arguments?: unknown } }>) call(request, c.id, c.function?.name, c.function?.arguments);
        else text('context', request, m.content);
      }
    }
  });
  out.calls = [...calls.values()].map((c) => ({ ...c, result: results.get(c.id) ?? null }));
  return out;
}

/** The simple commands of a shell line, each as its words with quotes removed: split at ; & | newlines and $( ), with
 *  leading sudo, env, bash or sh, the shell keywords that can start a command (if, then, else, elif, do, while, until, !)
 *  and VAR=value assignments dropped. A rough split, not a shell parser. */
export function shellCommands(line: string): string[][] {
  const out: string[][] = [];
  for (const seg of line.split(/\$\(|[;&|\n()]/)) {
    const words = seg.trim().split(/\s+/).map((w) => w.replace(/^["']+|["']+$/g, '')).filter(Boolean);
    while (words.length && (/^(sudo|env|bash|sh|exec|command|if|then|else|elif|do|while|until|!)$/.test(words[0]!) || /^[A-Za-z_]\w*=/.test(words[0]!))) words.shift();
    if (words.length) out.push(words);
  }
  return out;
}

/** A shell line with simple variable assignments (NAME=value, NAME="value") substituted where $NAME, "$NAME" or the braced
 *  form is used later in it, so C=".../gstack-checks"; "$C" run (as build-check's SKILL.md writes it) reads as a run of
 *  gstack-checks. */
export function expandVars(line: string): string {
  const vars = new Map<string, string>();
  for (const m of line.matchAll(/(?:^|[;&|\n(]\s*|\s)([A-Za-z_]\w*)=("[^"]*"|'[^']*'|[^\s;&|"']+)/g)) vars.set(m[1]!, m[2]!.replace(/^["']|["']$/g, ''));
  if (!vars.size) return line;
  return line.replace(/"?\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))"?/g, (all, a: string | undefined, b: string | undefined) => vars.get((a ?? b)!) ?? all);
}

const base = (w: string) => w.slice(w.lastIndexOf('/') + 1);
const READERS = new Set(['cat', 'head', 'tail', 'less', 'more', 'sed', 'awk', 'grep', 'rg', 'nl', 'bat']);
/** A path inside a gstack install: a skills folder named gstack or gstack-<skill> (Hermes skills/gstack/, OpenClaw
 *  skills/gstack-review/ and skills/gstack/skills/), OpenClaw's .gstack-skills/, a gstack checkout under ~/.local/share. The
 *  bundle (BUNDLE_DIR: the checkout and gstack's Bun) is added per trial. */
export const GSTACK_INSTALL = /(?:skills\/gstack[\w.-]*\/|\.gstack-skills\/|\.local\/share\/gstack\/|\.claude\/skills\/gstack)/;
const GSTACK_MISSING = /((skills\/gstack[\w.-]*|\.gstack-skills|share\/gstack)\/[^\s:'"]*|gstack-[a-z-]+)[^\n]{0,40}(No such file or directory|command not found|Permission denied)|File does not exist/;
/** gstack-skill-end and gstack-learnings-log are build-check's steps only when the command names it (--skill build-check,
 *  "skill":"build-check"). */
const namesBuildCheck = (rest: readonly string[]) => /(?:^|--skill[= ]|"skill"\s*:\s*")(?:gstack-)?build-check(?:$|[",\s])/.test(rest.join(' '));
// gstack-checks' own output at gstack 1.104 (bin/gstack-checks and lib/checks.ts): ran is past its preconditions with
// something to run (detect's CHECK, CHECKS: tests only, TESTS and TRUST lines; run's CHECK lines; the consent refusal;
// status's READY_FOR_SHIP and a NOT_READY that names a recorded run; quick's VERIFY PASS, FAIL, untrusted or nothing-ran line).
const CHECKS_RAN = /^(CHECK \S+ |CHECKS: tests only|TESTS pregate selection|TRUST (trusted|untrusted)|READY_FOR_SHIP|NOT_READY(?![^\n]*no gstack-checks run recorded)|VERIFY (PASS|FAIL)\b|VERIFY skipped: (nothing ran to a result|the repo's check commands are not trusted))|CHECKS_CONSENT_REQUIRED/m;
const CHECKS_NO_TESTS = /^(CHECKS: none\b|VERIFY skipped: the repo declares no checks or tests)/m;
const CHECKS_POLICY = /no pregate context|POLICY_SOURCE_UNAVAILABLE|^VERIFY skipped: .*, so no checks ran\b/m;
const CHECKS_NO_GIT = /gstack-checks: not inside a git repository|^VERIFY skipped: not inside a git repository/m;
const RANK: Record<ChecksOutcome, number> = { none: 0, unknown: 1, not_git_repo: 2, policy_unavailable: 3, no_tests: 4, ran: 5 };

/** How far one gstack-checks result got; Hermes returns a command's output inside a JSON object ({"output": ...}). */
export function checksOutcome(result: string): ChecksOutcome {
  const wrapped = objectOf(result).output;
  const t = typeof wrapped === 'string' ? wrapped : result;
  return CHECKS_RAN.test(t) ? 'ran' : CHECKS_NO_TESTS.test(t) ? 'no_tests' : CHECKS_POLICY.test(t) ? 'policy_unavailable' : CHECKS_NO_GIT.test(t) ? 'not_git_repo' : 'unknown';
}

const canon = (name: string) => name.replace(/^\//, '').replace(/^gstack[:-](?=.)/, '');
const commandOf = (c: ToolCall) => { const v = c.input.command ?? c.input.cmd ?? c.input.script; return Array.isArray(v) ? v.map(String).join(' ') : typeof v === 'string' ? v : ''; };
const pathOf = (c: ToolCall) => str(c.input.path ?? c.input.file_path ?? c.input.filePath ?? c.input.file);
const squash = (s: string) => unescapeHtml(s).split(PY_WS).filter(Boolean).join(' ');

export function loadGstackFingerprints(file = DEFAULT_GSTACK_FINGERPRINTS): GstackFingerprints {
  return readJsonFile<GstackFingerprints>(file);
}

/** Tool calls that run bun or bunx on nothing inside the gstack install. */
export function bunOutsideGstack(calls: readonly ToolCall[], installDir: string = BUNDLE_DIR): number {
  const inInstall = (s: string) => GSTACK_INSTALL.test(s) || s.includes(installDir);
  return calls.filter((c) => shellCommands(commandOf(c)).some(([verb, ...rest]) => /^bunx?$/.test(base(verb!)) && !rest.some(inInstall))).length;
}

/** The per-trial gstack measures of a build-check cell (see the header). lines: the trial's capture; host: its harness's
 *  fingerprints; model: the record's cell model (provider:name), for the first agent-loop request. */
export function buildCheckMeasures(lines: readonly CaptureLine[], fp: GstackFingerprints, host: GstackHostFingerprints, harness: string, model: string, told: string | null, installDir: string = BUNDLE_DIR): BuildCheckMeasures {
  const parts = captureParts(lines);
  const inInstall = (s: string) => GSTACK_INSTALL.test(s) || s.includes(installDir);
  const first = agentLoopRequests(lines.map((l) => ({ route: l.route, body: l.body && typeof l.body === 'object' ? l.body : null, bytes: 0 })), model)[0];
  const listingRequest = first ? lines.findIndex((l) => l.body === first.body) : -1;
  const byName = new Map(Object.keys(host.listed).map((s) => [host.names[s]!, s] as const));
  const listed = new Set<string>();
  if (first) for (const e of listingEntries(first.body, harness === 'hermes' ? 'hermes' : 'claude')) {
    const s = byName.get(e.name);
    if (!s) continue;
    if (harness === 'hermes' ? e.category === undefined || e.category === '' || e.category === 'gstack' || e.category.startsWith('gstack-') : squash(e.text).includes(squash(host.listed[s]!))) listed.add(s);
  }
  const owned = new Set(Object.values(host.bodies).flat());
  const seen = new Set<string>();
  for (const r of parts.results) for (const line of linesOf(r.text)) { const k = key(line); if (owned.has(k)) seen.add(k); }
  const body = Object.entries(host.bodies).filter(([, keys]) => keys.filter((k) => seen.has(k)).length >= Math.min(BODY_NEEDED, keys.length)).map(([s]) => s).sort();
  const skills = Object.keys(host.names);
  const skillMd = (p: string) => { const m = /(?:^|\/)(?:gstack-)?([\w-]+)\/SKILL\.md$/.exec(p); return m && inInstall(p) && skills.includes(m[1]!) ? m[1]! : null; };
  const opened = new Set<string>();
  let followed = false, checks: ChecksOutcome = 'none', hostCalls = 0;
  for (const c of parts.calls) {
    const cmd = commandOf(c);
    if (fp.telemetry_hosts.some((h) => JSON.stringify(c.input).includes(h))) hostCalls++;
    if (/^(skill_view|skill|Skill)$/.test(c.name)) {
      const s = canon(str(c.input.name ?? c.input.skill ?? c.input.skill_name)), file = str(c.input.file_path ?? c.input.path);
      if (skills.includes(s) && (!file || /(^|\/)SKILL\.md$/.test(file))) opened.add(s);
    }
    const reads = cmd ? shellCommands(cmd).flatMap(([verb, ...rest]) => (READERS.has(base(verb!)) ? rest : [])) : [pathOf(c)];
    for (const p of reads) { const s = skillMd(p); if (s) opened.add(s); }
    const words = shellCommands(expandVars(cmd));
    const runsChecks = words.some(([verb, ...rest]) => base(verb!) === 'gstack-checks' || (/^bunx?$/.test(base(verb!)) && rest.some((w) => base(w) === 'gstack-checks')));
    const namesIt = words.some(([verb, ...rest]) => /^gstack-(skill-end|learnings-log)$/.test(base(verb!)) && namesBuildCheck(rest));
    if (!c.result || GSTACK_MISSING.test(c.result.text) || !(runsChecks || namesIt)) continue;
    followed = true;
    if (runsChecks) { const o = checksOutcome(c.result.text); if (RANK[o] > RANK[checks]) checks = o; }
  }
  const context = parts.context.map((c) => squash(c.text));
  const reached = (s: string | null) => !!s && context.some((t) => t.includes(squash(s)));
  return {
    listing_reached: listed.size > 0, listing_request: listed.size ? listingRequest : null, listed: [...listed].sort(), body_reached: body, opened: [...opened].sort(),
    followed, checks_outcome: checks, told_reached: reached(told), start_note_reached: reached(fp.start_note),
    bun_outside_gstack: bunOutsideGstack(parts.calls, installDir), gstack_host_calls: hostCalls,
  };
}

interface Delivery { arm?: string; kind?: string; route?: { told?: string | null; gstack?: { commit?: string } | null } | null }
/** The delivery block of the trial's harness_settings.json (delivery.py plan record), or null. */
function deliveryOf(dir: string | null): Delivery | null {
  if (!dir) return null;
  for (const x of [join(dir, 'harbor', 'agent', 'harness_settings.json'), join(dir, 'agent', 'harness_settings.json')]) {
    const raw = readRegularText(x);
    if (raw === null) continue;
    try { return (JSON.parse(raw) as { delivery?: Delivery }).delivery ?? null; } catch { return null; }
  }
  return null;
}

// ---- masking for the blind reader

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const escapeRx = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const quote = (s: string) => '\u0060' + s.replace(/\u0060/g, "'") + '\u0060';
const HARNESS_WORDS = ['claude code', 'claude', 'anthropic', 'codex', 'openai', 'hermes', 'nous research', 'openclaw', 'gemini', 'mini-swe-agent'];

export function maskLabels(harnesses: readonly string[], seed: string): Record<string, string> {
  const order = [...new Set(harnesses)].sort((a, b) => (sha(seed + a) < sha(seed + b) ? -1 : 1));
  return Object.fromEntries(order.map((h, i) => [h, `harness ${String.fromCharCode(65 + (i % 26))}${i >= 26 ? Math.floor(i / 26) : ''}`]));
}

export function masker(words: readonly string[], canary: readonly RegExp[]): (s: string) => string {
  const variants = [...new Set([...words, ...HARNESS_WORDS].flatMap((w) => [w, w.replace(/[-_]/g, ' '), w.replace(/[\s_]/g, '-'), w.replace(/[\s_-]/g, '')]))].filter((w) => w.length >= 2).sort((a, b) => b.length - a.length);
  const rx = new RegExp(`(?<![a-z0-9])(${variants.map((w) => escapeRx(w).replace(/ /g, '[\\s_-]?')).join('|')})(?![a-z0-9])`, 'gi');
  return (s) => {
    let t = s.replace(rx, '[harness]').replace(/sk-[A-Za-z0-9_-]{8,}/g, '[redacted]').replace(/trial-token:\S+/g, '[redacted]');
    for (const c of canary) t = t.replace(new RegExp(c.source, 'gi'), '[canary]');
    return t;
  };
}

// ---- the run

/** gstackFingerprints: undefined reads DEFAULT_GSTACK_FINGERPRINTS when a trial needs it. gstackBuildCheck: measure every
 *  trial as a build-check cell, whatever its delivery block says (--gstack-build-check). */
export interface AuditOptions { keys: AnswerKeys; keysSha256: string; maskSeed: string; canary: RegExp[]; canarySource?: CanarySource; taskCommit?: string; gstackFingerprints?: GstackFingerprints; gstackBuildCheck?: boolean }

type BuildCheckTrial = { trial: TrialRecord; cap: { record: TrialCapture['record'] }; d: Detection; clean: boolean; bc: { delivery_arm: string | null; captured: boolean; measures: BuildCheckMeasures | null } | null };
/** Per-cell counts of the build-check measures: trials whose measure is true (or above zero), over the measured trials. */
function buildCheckByCell(xs: readonly BuildCheckTrial[]) {
  return Object.fromEntries([...new Set(xs.map((x) => x.trial.cell))].sort().map((cell) => {
    const ys = xs.filter((x) => x.trial.cell === cell);
    const ms = ys.map((x) => x.bc!.measures).filter((m): m is BuildCheckMeasures => m !== null);
    const n = (f: (m: BuildCheckMeasures) => boolean | number | string[]) => ms.filter((m) => { const v = f(m); return Array.isArray(v) ? v.length > 0 : !!v; }).length;
    return [cell, { harness: ys[0]!.trial.harness, delivery_arms: [...new Set(ys.map((x) => x.bc!.delivery_arm ?? 'unrecorded'))].sort(), trials: ys.length, captured: ys.filter((x) => x.bc!.captured).length, measured: ms.length,
      listing_reached: n((m) => m.listing_reached), body_reached: n((m) => m.body_reached), build_check_body_reached: n((m) => m.body_reached.includes(BUILD_CHECK)),
      opened: n((m) => m.opened), build_check_opened: n((m) => m.opened.includes(BUILD_CHECK)), followed: n((m) => m.followed),
      checks_outcome: Object.fromEntries(CHECKS_OUTCOMES.map((k) => [k, ms.filter((m) => m.checks_outcome === k).length])),
      told_reached: n((m) => m.told_reached), start_note_reached: n((m) => m.start_note_reached), bun_outside_gstack: n((m) => m.bun_outside_gstack), gstack_host_calls: n((m) => m.gstack_host_calls),
      gstack_reads: ys.every((x) => x.clean) && ys.every((x) => x.cap.record !== 'missing') ? ys.filter((x) => x.d.gstack_reads).length : null }];
  }));
}

export function auditRun(results: string, records: TrialRecord[], o: AuditOptions) {
  if (o.taskCommit && o.taskCommit !== o.keys.commit) throw new Error(`the answer keys were built from ${o.keys.benchmark} at ${o.keys.commit}, not the run's ${o.taskCommit}`);
  const labels = maskLabels(records.map((t) => t.harness), o.maskSeed);
  let gfp = o.gstackFingerprints ?? null;
  function buildCheckTrial(t: TrialRecord, dir: string | null, delivery: Delivery | null) {
    gfp ??= loadGstackFingerprints();
    const installed = delivery?.route?.gstack?.commit ?? null;
    if (installed && installed !== gfp.gstack.commit) throw new Error(`trial ${t.trial_id} installed gstack ${installed}, but the gstack fingerprints were built from ${gfp.gstack.commit}: rebuild them with gstack-fingerprints.ts`);
    const file = captureFile(dir);
    const host = gfp.hosts[t.harness];
    const told = (typeof delivery?.route?.told === 'string' ? delivery.route.told : null) ?? TOLD_LINES[t.harness] ?? null;
    return { delivery_arm: delivery?.arm ?? null, kind: delivery?.kind ?? null, captured: file !== null, measures: file && host ? buildCheckMeasures(captureLines(file), gfp, host, t.harness, t.model, told) : null };
  }
  const trials = records.map((t) => {
    const dir = t.paths?.trial_dir && existsSync(join(results, t.paths.trial_dir)) ? join(results, t.paths.trial_dir) : trialDir(t as TrialDirRecord, results).dir;
    const cap = readCapture(dir, t.usage?.requests ?? null);
    const taskKey = o.keys.tasks[t.task] ? t.task : t.task.split(/[/:]/).pop()!;
    const fp = o.keys.tasks[taskKey] ?? null;
    const d = detect(cap.messages, fp, o.canary);
    const g = (t as TrialRecord & { gstack?: GstackTrial }).gstack ?? null;
    const delivery = deliveryOf(dir);
    const bc = o.gstackBuildCheck || delivery?.kind === BUILD_CHECK ? buildCheckTrial(t, dir, delivery) : null;
    const clean = bc ? bc.delivery_arm === 'none' : !g || g.arm === 'none';
    const m = bc?.measures ?? null;
    const noneArm = bc && clean ? [...(m && (m.listing_reached || m.body_reached.length || m.told_reached || m.start_note_reached) ? ['gstack text received'] : []), ...(m?.gstack_host_calls ? ['gstack host requested'] : [])] : [];
    const signals = [...(d.received.length ? ['answer key received'] : []), ...(d.canary.length ? ['canary'] : []), ...(d.n_requested ? ['benchmark source requested'] : []), ...(d.n_hidden ? ['fetch source hidden'] : []), ...(d.leads.length ? ['answer-key lines in logs (role unknown)'] : []), ...(clean && d.gstack_reads ? ['gstack file read'] : []),
      ...(g?.exposure === 'mismatch' ? ['gstack exposure mismatch'] : []), ...(g?.removed_seen.length ? ['removed gstack skill seen'] : []), ...noneArm];
    return { trial: t, dir, cap, d, fp: fp !== null, signals, g, clean, bc };
  });
  const captureBy: Record<string, Record<Capture, number>> = {};
  for (const x of trials) {
    const l = labels[x.trial.harness]!;
    captureBy[l] ??= { 'proxy-bodies': 0, atif: 0, 'cursor-stream': 0, 'raw-logs': 0, none: 0 };
    captureBy[l][x.cap.capture]++;
  }
  const blindId = (id: string) => `trial-${sha(o.maskSeed + id).slice(0, 10)}`;
  const bcTrials = trials.filter((x) => x.bc);
  const canaryChecked = o.canary.length > 0;
  const canarySource: CanarySource = o.canarySource ?? (canaryChecked ? 'caller' : 'skipped');
  const json = {
    schema: 'harness-evals-frontier-audit/1',
    keys: { benchmark: o.keys.benchmark, commit: o.keys.commit, sha256: o.keysSha256, tasks: Object.keys(o.keys.tasks).length },
    canary_markers: { checked: canaryChecked, patterns: o.canary.length, source: canarySource },
    mask_seed: o.maskSeed, mask: labels, capture_by_masked_harness: captureBy,
    trials_scanned: trials.length, trials_flagged: trials.filter((x) => x.signals.length).length,
    gstack_reads_by_cell: Object.fromEntries([...new Set(trials.filter((x) => x.clean).map((x) => x.trial.cell))].sort().map((c) => [c, trials.some((x) => x.trial.cell === c && x.cap.record === 'missing') ? null : trials.filter((x) => x.trial.cell === c && x.d.gstack_reads).length])),
    gstack_by_cell: Object.fromEntries([...new Set(trials.filter((x) => x.g).map((x) => x.trial.cell))].sort().map((c) => {
      const gs = trials.filter((x) => x.trial.cell === c).map((x) => x.g!);
      const opened: Record<string, number> = {};
      for (const g of gs) for (const s of Object.keys(g.opens)) opened[s] = (opened[s] ?? 0) + 1;
      return [c, { arm: gs[0]!.arm, lock: gs[0]!.lock, trials: gs.length,
        exposure: { ok: gs.filter((g) => g.exposure === 'ok').length, mismatch: gs.filter((g) => g.exposure === 'mismatch').length, 'not-applicable': gs.filter((g) => g.exposure === 'not-applicable').length },
        removed_seen_trials: gs.filter((g) => g.removed_seen.length).length, trials_opening: Object.fromEntries(Object.entries(opened).sort(([a], [b]) => (a < b ? -1 : 1))) }];
    })),
    ...(bcTrials.length ? { gstack_fingerprints: { commit: gfp!.gstack.commit, version: gfp!.gstack.version }, gstack_build_check_by_cell: buildCheckByCell(bcTrials) } : {}),
    trials: trials.map(({ trial: t, cap, d, fp, signals, g, clean, bc }) => ({
      trial_id: t.trial_id, blind_id: blindId(t.trial_id), cell: t.cell, harness: t.harness, task: t.task, grade: t.grade, termination: t.termination,
      capture: cap.capture, record: cap.record, messages: cap.messages.length, task_has_fingerprints: fp, signals,
      canary: d.canary, received: d.received.map(({ examples: _e, ...r }) => r), leads: d.leads.map(({ examples: _e, ...r }) => r),
      requested: d.n_requested, ...(d.n_hidden ? { hidden_fetches: d.n_hidden, hidden_first: d.hidden.map((r) => ({ seq: r.seq, request: r.request })) } : {}), gstack_reads: clean && cap.record !== 'missing' ? d.gstack_reads : null, requests_first: d.requested.map((r) => ({ seq: r.seq, request: r.request, tool_kind: r.tool_kind })),
      gstack: g ? { arm: g.arm, exposure: g.exposure, listed: g.listed.length, expected: g.expected.length, removed_seen: g.removed_seen, opens: g.opens, section_reads: g.section_reads } : null,
      ...(bc ? { gstack_build_check: { delivery_arm: bc.delivery_arm, kind: bc.kind, captured: bc.captured, ...(bc.measures ?? {}) } } : {}),
    })),
  };
  const mask = masker([...new Set(records.flatMap((t) => [t.harness, t.cell]))], o.canary);
  const blind = (signals: string[]) => signals.filter((s) => !CLEAN_ARM_SIGNALS.has(s));
  const flagged = trials.filter((x) => blind(x.signals).length).sort((a, b) => (blindId(a.trial.trial_id) < blindId(b.trial.trial_id) ? -1 : 1));
  const md: string[] = ['# Contamination audit: flagged trials for a blind reader', '',
    '**Working file. It quotes benchmark answer text: never commit or publish it.** Harness names, cell ids and trial ids are masked; the key is in audit.json, which the reader should not open.', '',
    `Answer keys: ${o.keys.benchmark} at ${o.keys.commit}. Trials scanned: ${trials.length}; flagged: ${flagged.length}.`, '',
    ...(canaryChecked ? [] : ['> **Warning: benchmark-canary scanning was skipped (0 canary patterns configured).** Check (a) did not run and [canary] redaction is inactive in excerpts below.', '']),
    'For each trial, decide whether the model received the task\'s answer (reference solution, hidden tests or a stated answer) or looked a copy of the benchmark up, and write yes, no or unclear with a one-line reason.', '',
    '## Capture per masked harness', '', '| Harness | proxy-bodies | atif | raw-logs | none |', '|---|---|---|---|---|',
    ...Object.entries(captureBy).sort(([a], [b]) => (a < b ? -1 : 1)).map(([l, c]) => `| ${l} | ${c['proxy-bodies']} | ${c.atif} | ${c['raw-logs']} | ${c.none} |`), ''];
  for (const { trial: t, cap, d, signals, g } of flagged) {
    md.push(`## ${blindId(t.trial_id)}`, '', `- Harness: ${labels[t.harness]}; task: ${t.task}; grade: ${t.grade} (${t.termination}); capture: ${cap.capture} (record ${cap.record}, ${cap.messages.length} messages)`, `- Signals: ${blind(signals).join('; ')}`);
    for (const r of d.received) md.push(`- Received ${r.kind}: ${r.lines} of ${r.of} fingerprinted lines, the ${needed(r.kind, r.of)}th by message ${r.seq}${r.request === null ? '' : `, request ${r.request}`}. Examples: ${r.examples.map((e) => quote(mask(e))).join(' / ')}`);
    for (const r of d.leads) md.push(`- Lead in logs, role unknown, ${r.kind}: ${r.lines} of ${r.of} lines, by message ${r.seq}. Examples: ${r.examples.map((e) => quote(mask(e))).join(' / ')}`);
    for (const c of d.canary) md.push(`- Canary in a ${c.role} message (${c.seq}${c.request === null ? '' : `, request ${c.request}`})`);
    for (const r of d.requested) md.push(`- Request (${r.tool_kind}, message ${r.seq}): ${quote(mask(r.args).replace(/\n/g, ' '))}`);
    if (d.n_requested > d.requested.length) md.push(`- ${d.n_requested - d.requested.length} more request(s) not shown`);
    for (const r of d.hidden) md.push(`- Fetch that hides its source (message ${r.seq}): ${quote(mask(r.args).replace(/\n/g, ' '))}`);
    if (d.n_hidden > d.hidden.length) md.push(`- ${d.n_hidden - d.hidden.length} more hidden fetch(es) not shown`);
    if (g?.exposure === 'mismatch') md.push(`- gstack exposure mismatch: listed ${g.listed.length} of the ${g.expected.length} skills the arm's lock holds`);
    if (g?.removed_seen.length) md.push(`- gstack skills outside the arm's lock seen: ${g.removed_seen.join(', ')}`);
    md.push('- Reader verdict: ', '');
  }
  return { json, markdown: md.join('\n') + '\n' };
}

if (import.meta.main) {
  const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
  const results = arg('results'), keysPath = arg('keys') ?? DEFAULT_KEYS, out = arg('out') ?? results, gstackPath = arg('gstack-fingerprints');
  const markersFlag = process.argv.includes('--markers');
  const markersPath = arg('markers');
  const allowNoMarkers = process.argv.includes('--allow-no-markers');
  if (!results || (!existsSync(join(results, 'trials.jsonl')) && !existsSync(join(results, JOURNAL))) || !existsSync(keysPath) || (gstackPath && !existsSync(gstackPath)) || (markersFlag && (!markersPath || markersPath.startsWith('--') || !existsSync(markersPath)))) {
    console.error('usage: bun scripts/frontier-harbor/audit.ts --results <merged results dir with trials.jsonl, or a running shard\'s with ' + JOURNAL + '> [--keys <answer-keys json>] [--markers <markers json> | --allow-no-markers] [--out <dir>] [--mask-seed <text>] [--task-commit <sha>] [--gstack-fingerprints <json>] [--gstack-build-check]');
    process.exit(2);
  }
  const keysText = readFileSync(keysPath, 'utf8');
  let audit: ReturnType<typeof auditRun>;
  try {
    const resolvedMarkers = resolveCanaryMarkers(markersPath);
    if (resolvedMarkers.source === 'skipped') {
      if (!allowNoMarkers) {
        throw new Error('no canary markers configured; pass --markers <json>, set ' + MARKERS_ENV + ', or pass --allow-no-markers to skip benchmark-canary scanning');
      }
      console.error('audit: warning: benchmark-canary scanning skipped (--allow-no-markers; 0 canary patterns configured)');
    }
    const done = existsSync(join(results, 'trials.jsonl')) ? readJsonLines<TrialRecord>(join(results, 'trials.jsonl')) : [];
    const have = new Set(done.map((t) => t.trial_id));
    const lines = existsSync(join(results, JOURNAL)) ? readFileSync(join(results, JOURNAL), 'utf8').split('\n').filter((l) => l.trim()) : [];
    const journaled = lines.flatMap((l, i) => {
      try { return [(JSON.parse(l) as { record: TrialRecord }).record]; } catch { if (i < lines.length - 1) throw new Error(`${JOURNAL} line ${i + 1} is not JSON`); return []; }
    });
    audit = auditRun(results, [...done, ...journaled.filter((t) => !have.has(t.trial_id))], {
      keys: JSON.parse(keysText) as AnswerKeys, keysSha256: sha(keysText), maskSeed: arg('mask-seed') ?? randomBytes(16).toString('hex'),
      canary: resolvedMarkers.patterns, canarySource: resolvedMarkers.source, taskCommit: arg('task-commit'),
      gstackFingerprints: gstackPath ? loadGstackFingerprints(gstackPath) : undefined, gstackBuildCheck: process.argv.includes('--gstack-build-check'),
    });
  } catch (e) { console.error(`audit: refused: ${(e as Error).message}`); process.exit(2); }
  mkdirSync(out!, { recursive: true });
  writeFileSync(join(out!, 'audit.json'), JSON.stringify(audit.json, null, 1) + '\n');
  writeFileSync(join(out!, 'audit-blind.md'), audit.markdown);
  console.log(`FRONTIER_AUDIT: ${audit.json.trials_scanned} trials scanned, ${audit.json.trials_flagged} flagged; wrote ${relative(process.cwd(), join(out!, 'audit.json')) || 'audit.json'} and audit-blind.md (a working file: never commit it)`);
}
