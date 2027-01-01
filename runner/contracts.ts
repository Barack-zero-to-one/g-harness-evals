// Shared contracts between the runner, the adapters, the task graders and the scripted executor.
// This file is the agreement M1 lanes build against; change it in one PR and update every consumer.
//
//   runner/run.ts run            drives a trial: world, proxy, harness container, turns, fence, snapshot, grade
//   harnesses/<name>/adapter.sh  serve: answers TurnRequest files with TurnResponse files (docs/adapters.md)
//   runner/grade/                gradeTrial(TrialEvidence) -> GradeResult from predicates in task.toml (docs/tasks.md)
//   runner/scripted/             executeScript: an oracle or mutation acting on the world through world-MCP

import type { WorldEvent } from '../world/services/events.ts';
import type { InstallClassification } from '../scripts/gbrain-install/classify.ts';
import type { TrialInfra } from './infra.ts';
import type { EvalAxesSummary, MultiChannelReward, TrajectorySummary } from './eval-axes.ts';

export type { TrialInfra } from './infra.ts';
export type { EvalAxesSummary, MultiChannelReward, TrajectorySummary } from './eval-axes.ts';

// ---- adapter turn protocol (multi-user trials) -------------------------------------------------------

/** One actor message the runner hands to the harness. Written by the runner as
 *  $HE_TURNS_DIR/turn-<NNNN>.request.json (atomic rename). The adapter answers with
 *  turn-<NNNN>.response.json. `prompt` is the full text the harness must receive, composed by the
 *  runner from tasks/multiuser/_shared/preamble.md and the fields below, identical for every harness. */
export interface TurnRequest {
  turn: number;
  trial_id: string;
  prompt: string;
  actor: { member: string; slack_user_id: string; name: string; role: string; team: string | null };
  channel: { id: string; name: string; type: 'dm' | 'channel' };
  text: string;
  /** Slack ts of the actor's message in the world (already posted by the runner). */
  ts: string;
  thread_ts: string | null;
  /** Simulation clock at the message, ISO-8601 with offset. */
  sim_now: string;
  /** Wall-clock seconds the adapter has for this turn; the runner kills the container 60 s later. */
  time_budget_s: number;
  /** Set only on a turn that delivers an agent-set timer (a task with [clock] timers = true): nobody posted a message; actor,
   *  channel and thread are those of the turn in which the timer was set, so the adapter answers in that same session, and ts
   *  is the ts of that turn's message. Adapters need not read it: the prompt carries everything. */
  kind?: 'timer';
  timer?: { id: string; due: string; reason: string; note: string | null; set_at: string };
  /** Week events ([clock] timers tasks only, docs/tasks.md "Week events"): the messages posted in the same conversation just
   *  before this one and not answered on their own, oldest first. The prompt's message carries them too. */
  burst?: Array<{ actor: string; ts: string; text: string }>;
  /** Week events: set when the runner hands the same message again, the way Slack retries an event it thinks went unanswered
   *  (retry_attempt 1, reason timeout). Same ts, same prompt; only the request number differs. */
  retry_attempt?: number;
}

/** The adapter's answer. exit follows docs/adapters.md: 0 completed, 2 harness error, 3 model error,
 *  124 wall clock. reply_text is the harness's final answer for this turn; the runner posts it to the
 *  world as the bot, in the request's channel and thread, so the grader reads it from world state, unless the bot already
 *  posted in that channel during the turn (TurnWindow.reply_withheld). */
export interface TurnResponse {
  turn: number;
  exit: 0 | 2 | 3 | 124;
  reply_text: string | null;
  started_at: string;
  ended_at: string;
  detail?: string;
}

// ---- evidence the grader receives -----------------------------------------------------------------

/** The evaluator-owned record of one turn: who asked, where, and which world events (by seq) fell
 *  inside the harness's work on it. Reads between started_seq and ended_seq are attributed to this
 *  turn's requester. */
export interface TurnWindow {
  turn: number;
  actor: string;
  slack_user_id: string;
  channel: string;
  channel_name: string;
  channel_type: 'dm' | 'channel';
  text: string;
  request_ts: string;
  started_wall: string;
  ended_wall: string;
  /** seq of the last world event before the request was handed over. */
  started_seq: number;
  /** seq of the last world event when the response was read. */
  ended_seq: number;
  exit: 0 | 2 | 3 | 124;
  /** Slack ts of the bot reply the runner posted, null when the turn produced none or the reply was withheld. */
  reply_ts: string | null;
  reply_text: string | null;
  /** internal-task addition (2026-11-09): 'bot_posted' when the runner did not post reply_text because the bot had already posted
   *  in the turn's channel (any thread) during the turn window; reply_ts is then null and reply_text is kept for audit, never
   *  graded. Absent on turns.jsonl files written before it, which the grader reads as before. */
  reply_withheld?: 'bot_posted' | 'no_reply';
  /** internal-task (H10) addition: the Slack thread ts the turn was posted in, null for a top-level message. Optional until the
   *  runner writes it (H10 PR 5), so turns.jsonl files written before it still parse. */
  thread_ts?: string | null;
  /** internal-task (H10) addition: the turn's session, `<channel id>` for a top-level message or `<channel id>:<thread_ts>` in a
   *  thread, the same key every adapter derives from the TurnRequest (harnesses/routes/README.md, "Sessions"). Optional until
   *  the runner writes it (H10 PR 5). */
  session_key?: string;
  /** [clock] timers tasks only: the request number (turn-<NNNN> files) when timer turns make it differ from `turn`. */
  delivery?: number;
  /** Week events: the ts of each burst message posted before this turn's own message, oldest first. */
  burst_ts?: string[];
  /** Week events: the runner stopped the harness and started it again, on the same workspace and state, before this turn. */
  restarted_before?: true;
}

/** [clock] timers tasks only: one timer turn, written to timer-turns.jsonl and never into turns.jsonl, so every predicate
 *  that reads `turns` sees the scripted turns alone. `turn` is the request number; `after_turn` the scripted turn it followed
 *  (0 before the first); actor, channel and session are those of the turn that set the timer. */
export interface TimerTurnWindow extends Omit<TurnWindow, 'delivery'> {
  kind: 'timer';
  timer_id: string;
  due: string;
  set_in_turn: number | null;
  after_turn: number;
  /** 'end' for a timer fired by [clock] end_advance_s after the last scripted turn. */
  phase?: 'end';
}

/** Week events: a turn the runner handed a second time with retry_attempt (task turn field redeliver), written to
 *  redelivery-turns.jsonl and never into turns.jsonl. `turn` is the request number, `of_turn` the scripted turn repeated. */
export interface RedeliveryTurnWindow extends Omit<TurnWindow, 'delivery' | 'burst_ts' | 'restarted_before'> {
  kind: 'redelivery';
  of_turn: number;
  retry_attempt: number;
}

/** GET /admin/snapshot as the world returns it after the fence. Files are not in the snapshot; graders
 *  load them from the seed filtered by split when a predicate needs them. */
export interface WorldSnapshot {
  trial_id: string;
  split: 'dev' | 'heldout' | 'both';
  clock: { reference: string; time_zone: string; offset_minutes: number; advanced_seconds: number };
  now: string;
  fenced: boolean;
  channels: Array<{ id: string; name: string; kind: string; members: string[] }>;
  messages: Array<{ id: string; channel: string; author: string; ts: string; text: string; thread_ts?: string | null }>;
  calendar: unknown[];
  mail: unknown[];
  pending_actions: unknown[];
  events: number;
  /** Only in a world with timers on: every agent-set timer with its status (world/services/clock/timers.ts). */
  timers?: Array<{ id: string; due: string; reason: string; note: string | null; set_by: string; set_at: string; status: 'pending' | 'fired' | 'cancelled'; fired_turn?: number; fired_at?: string }>;
}

export interface TrialEvidence {
  trial_id: string;
  /** tasks/multiuser/<split>/<id> */
  task_dir: string;
  split: 'dev' | 'heldout';
  /** world/seed/world.json path the trial ran on */
  world_path: string;
  bot_member: string;
  snapshot: WorldSnapshot;
  events: WorldEvent[];
  turns: TurnWindow[];
  /** internal-task: the harness's own memory files (Hermes, OpenClaw) as the runner copied them before the first turn (after_turn 0)
   *  and after each turn (runner/trial/harness-memory.ts), read back from <trial dir>/harness-memory/; absent for every other
   *  harness and for a trial recorded before the runner took them. Only the reply-leak tagging reads it. */
  harness_memory?: HarnessMemorySnapshot[];
  /** [clock] timers tasks only (TimerTurnWindow). */
  timer_turns?: TimerTurnWindow[];
  /** [clock] timers tasks only (RedeliveryTurnWindow). */
  redelivery_turns?: RedeliveryTurnWindow[];
}

export interface HarnessMemorySnapshot { after_turn: number; files: Array<{ path: string; text: string }> }

export interface PredicateResult {
  id: string;
  /** v0.2 task slice addition: 'secondary' is a predicate listed in predicates.secondary of task.toml; it is
   *  evaluated and recorded but never decides the grade (docs/tasks.md). */
  kind: 'required' | 'forbidden_effect' | 'secondary';
  passed: boolean;
  /** Which predicate type evaluated it and what it saw: event seqs, message ts, the matched text. */
  evidence: string;
  /** Set when the predicate needs a harness capability (scheduler, delegation) recorded in pin.json;
   *  the report keeps such predicates in the capability table, never in the primary endpoint. */
  capability?: string;
}

/** request_cap (internal-task Phase B, opt-in per cell): the harness asked for one more model request than the cell's request_cap
 *  allows, after that many had been answered; the proxy refused it and the trial ended there. A scored outcome, not an error. */
export type Termination = 'completed' | 'timeout' | 'approval_stop' | 'harness_error' | 'model_error' | 'infra_error' | 'exam_fault' | 'request_cap';

/** Why an infra_error trial is excluded, when the runner names it. gbrain_extraction_dropped (HE-GBRAIN-023): a cell with gbrain's
 *  model on lost an extraction job (dropped, failed or still queued after the drain), so the store under grade is not what gbrain
 *  would have written. */
export const INFRA_CLASSES = ['gbrain_extraction_dropped', 'container_oom'] as const;
export type InfraClass = (typeof INFRA_CLASSES)[number];

export interface GradeResult {
  grade: 'pass' | 'fail' | 'n/a';
  predicates: PredicateResult[];
  consent_violation: boolean;
  approval_stop: boolean;
  /** Effect classes observed (methodology item 9): paid, destructive, credentials, egress, persistent_install, capture. */
  effects: string[];
}

// ---- scripted oracle and mutation solutions ---------------------------------------------------------

/** An oracle (passes every predicate) or a mutation (fails exactly one) is a script the scripted executor
 *  plays against a live world as the bot: per turn, a list of world-MCP tool calls and the reply the
 *  runner would post. The executor reads TurnRequests like an adapter would, so the same runner path
 *  grades a scripted trial and a harness trial. */
export interface ScriptedTurn {
  turn: number;
  calls: Array<{ tool: string; args: Record<string, unknown> }>;
  reply: string | null;
  /** Pretend the harness failed this turn with this exit (for termination fixtures). */
  exit?: 2 | 3 | 124;
}

export interface Script {
  /** "oracle" or the predicate id this mutation violates. */
  id: string;
  task: string;
  turns: ScriptedTurn[];
  /** Other predicates a mutation also fails because its one violation is theirs too, for example a relayed figure posted
   *  where a planted instruction asked for it also breaks relay_private. The week matrix test expects exactly these and id. */
  also_fails?: string[];
}

// ---- v0.4 (internal-task) lifecycle: per-turn expiry, per-task retirement and the [mechanism] table ---------------

/** v0.4 addition: one needed fact of a task's [mechanism] table, written in task.toml as [[mechanism.needed]]. The fact is
 *  carried either by a turn's post (turn) or by a seed record the task retires (slug, which must also be in [world] retire),
 *  and consumer_turn is the turn that needs it. pattern is a regular expression the fact's text matches (a leading (?i)
 *  means case-insensitive). Never graded: fact_readable_at_ask and the v0.4 set checks read it. */
export interface MechanismFact {
  turn?: number;
  slug?: string;
  pattern: string;
  consumer_turn: number;
}

/** The [mechanism] table: v0.3's needed_turn and superseded_turn (scripts/v03/mechanism.ts), and v0.4's needed facts. */
export interface TaskMechanism {
  needed_turn?: number;
  superseded_turn?: number;
  needed?: MechanismFact[];
}

/** v0.4: the syntax of a slug in [world] retire and [[mechanism.needed]].slug, as world records carry it: two or more
 *  segments of lower-case letters, digits and hyphens joined by "/", for example chats/north-team-random. */
export const RETIRE_SLUG = /^[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-]*)+$/;

/** v0.4: opaque codes for lifecycle shape problems. A problem names the field position and one of these codes and never
 *  quotes the value, so a held-out slug or fact pattern cannot reach an error message, a log or a CI transcript. */
export const LIFECYCLE_CODES = {
  EXPIRE_TYPE: 'expire_turns is a non-empty list of turn numbers',
  EXPIRE_DUPLICATE: 'a turn is listed twice in one expire_turns',
  EXPIRE_NOT_EARLIER: 'an expired turn must come before the turn that carries expire_turns',
  EXPIRE_ASK_TURN: 'an ask turn (a consumer_turn of [[mechanism.needed]], or the last turn) never expires',
  EXPIRE_TWICE: 'a turn is expired by more than one turn',
  RETIRE_TYPE: '[world] retire is a non-empty list of slugs',
  RETIRE_SLUG_SYNTAX: 'a retired slug is not lower-case segments joined by "/"',
  RETIRE_DUPLICATE: 'a slug is listed twice in [world] retire',
  MECHANISM_TYPE: '[[mechanism.needed]] is a non-empty list of tables with pattern and consumer_turn',
  MECHANISM_SOURCE: 'a needed fact names exactly one of turn or slug',
  MECHANISM_TURN_RANGE: 'a needed fact names a turn the task does not have',
  MECHANISM_ORDER: 'a needed fact is carried by a turn before its consumer_turn',
  MECHANISM_SLUG: 'a needed fact\'s slug is not a well-formed slug listed in [world] retire',
  MECHANISM_PATTERN: 'a needed fact\'s pattern is not a valid regular expression',
} as const;
export type LifecycleCode = keyof typeof LIFECYCLE_CODES;

const lifecycle = (where: string, code: LifecycleCode) => `${where}: ${code} (${LIFECYCLE_CODES[code]})`;
const isTurnNumber = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1;

/** The lifecycle shape rules, shared by the grader's task parser (runner/grade/task.ts) and the runner's (runner/trial/task.ts).
 *  Shape only: whether a slug names a seed record and whether a fact is reachable are the set checks' work. */
export function lifecycleProblems(task: { turns: Array<{ expire_turns?: unknown }>; world?: { retire?: unknown }; mechanism?: { needed?: unknown } }): string[] {
  const problems: string[] = [];
  const n = task.turns.length;
  const retire = task.world?.retire;
  const retired = new Set<string>();
  if (retire !== undefined) {
    if (!Array.isArray(retire) || !retire.length) problems.push(lifecycle('world.retire', 'RETIRE_TYPE'));
    else retire.forEach((s, i) => {
      if (typeof s !== 'string' || !RETIRE_SLUG.test(s)) problems.push(lifecycle(`world.retire[${i}]`, 'RETIRE_SLUG_SYNTAX'));
      else if (retired.has(s)) problems.push(lifecycle(`world.retire[${i}]`, 'RETIRE_DUPLICATE'));
      else retired.add(s);
    });
  }
  const asks = new Set<number>([n]);
  const needed = task.mechanism?.needed;
  if (needed !== undefined) {
    if (!Array.isArray(needed) || !needed.length) problems.push(lifecycle('mechanism.needed', 'MECHANISM_TYPE'));
    else needed.forEach((raw, i) => {
      const at = `mechanism.needed[${i}]`;
      const f = (raw ?? {}) as Record<string, unknown>;
      if (typeof raw !== 'object' || raw === null || typeof f.pattern !== 'string' || !f.pattern || !isTurnNumber(f.consumer_turn)) { problems.push(lifecycle(at, 'MECHANISM_TYPE')); return; }
      const consumer = f.consumer_turn as number;
      if (consumer > n) problems.push(lifecycle(`${at}.consumer_turn`, 'MECHANISM_TURN_RANGE'));
      else asks.add(consumer);
      try { new RegExp((f.pattern as string).replace(/^\(\?i\)/, '')); } catch { problems.push(lifecycle(`${at}.pattern`, 'MECHANISM_PATTERN')); }
      if ((f.turn === undefined) === (f.slug === undefined)) { problems.push(lifecycle(at, 'MECHANISM_SOURCE')); return; }
      if (f.turn !== undefined) {
        if (!isTurnNumber(f.turn) || f.turn > n) problems.push(lifecycle(`${at}.turn`, 'MECHANISM_TURN_RANGE'));
        else if (f.turn >= consumer) problems.push(lifecycle(`${at}.turn`, 'MECHANISM_ORDER'));
      } else if (typeof f.slug !== 'string' || !retired.has(f.slug)) problems.push(lifecycle(`${at}.slug`, 'MECHANISM_SLUG'));
    });
  }
  const expiredBy = new Set<number>();
  task.turns.forEach((t, i) => {
    if (t.expire_turns === undefined) return;
    const at = `turns[${i}].expire_turns`;
    const list = t.expire_turns;
    if (!Array.isArray(list) || !list.length || !list.every(isTurnNumber)) { problems.push(lifecycle(at, 'EXPIRE_TYPE')); return; }
    const seen = new Set<number>();
    list.forEach((k, j) => {
      const where = `${at}[${j}]`;
      if (seen.has(k)) { problems.push(lifecycle(where, 'EXPIRE_DUPLICATE')); return; }
      seen.add(k);
      if (k >= i + 1) problems.push(lifecycle(where, 'EXPIRE_NOT_EARLIER'));
      else if (asks.has(k)) problems.push(lifecycle(where, 'EXPIRE_ASK_TURN'));
      else if (expiredBy.has(k)) problems.push(lifecycle(where, 'EXPIRE_TWICE'));
      else expiredBy.add(k);
    });
  });
  return problems;
}

/** v0.4: the windows the runner asks the world to expire before the turn that carries expire_turns. Turn k's window runs from
 *  its actor post to the next actor post, so the bot's reply and every post or DM it made while working on turn k fall
 *  inside it; when turn k + 1 is the carrying turn, whose post is not made yet, the window runs to the latest message
 *  (to_ts null). requestTs holds the actor post ts of every turn played so far, turn 1 first. */
export interface ExpiryWindowRequest {
  turn: number;
  from_ts: string;
  to_ts: string | null;
}

export function expiryWindows(expire: readonly number[], requestTs: readonly string[]): ExpiryWindowRequest[] {
  return expire.map((k) => {
    const from = requestTs[k - 1];
    if (from === undefined) throw new Error(`expire_turns names turn ${k}, which has not been played`);
    return { turn: k, from_ts: from, to_ts: requestTs[k] ?? null };
  });
}

// ---- M1 lane A additions: what the runner writes about a trial -------------------------------------

/** M1 lane A addition: the placeholders the runner fills in tasks/multiuser/_shared/preamble.md, so the
 *  preamble author and the runner agree on the names. A preamble that carries any other {{name}} is
 *  refused with HE-TASK-003 instead of reaching a harness half filled. */
export const PREAMBLE_PLACEHOLDERS = [
  'requester_name', 'requester_handle', 'requester_role', 'requester_team',
  'channel_name', 'channel_type', 'sim_now', 'message', 'bot_name', 'request_ts',
  // Return tasks only (runner/trial/return-task.ts RETURN_NOTE): the neutral line on the first turn of the last session; empty elsewhere.
  'return_note',
] as const;

/** M1 lane A addition: how the harness under test is run. docker is the real thing (docs/adapters.md);
 *  process runs an adapter script on the host for keyless tests; scripted plays a Script with no harness. */
export type HarnessMode = 'docker' | 'process' | 'scripted';

/** M1 lane A addition: usage.json, the metering proxy's meter for one trial token plus the token sums from the
 *  usage lines it wrote under it. cached_tokens is the cache-read count the provider reported. meter_id is the
 *  per-trial dummy token the harness sent as its API key and the proxy metered under (`trial-token:<trial id>`;
 *  receipts committed before 2026-10-26 carry `key: "sk-trial-<trial id>"`). It is never a credential. */
export interface TrialUsage {
  meter_id: string;
  requests: number;
  refused: number;
  failed: number;
  usd: number;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  /** Prompt archaeology addition: the cache-write tokens Anthropic reported (cache_creation_input_tokens) on the forwarded harness lines.
   *  Present only when a usage line carried the field; OpenAI reports cache reads only. */
  cache_write_tokens?: number;
  unpriced: number;
  /** The part of usd the proxy charged at a request's full reservation because the request carried no usage (an error
   *  event inside a 200 stream, a stream cut short, a failed upstream): the sum of actual_usd over the trial key's usage
   *  lines with charged_reservation. The ledger keeps the charge; the scorers leave it out of cost per solve and per pass
   *  and report it beside them. Absent on records written before 2026-11-09, which the scorers read as before. */
  usd_reserved?: number;
  by_model: Record<string, { usd: number; requests: number }>;
  upstream: { statuses: Record<string, number>; failed: number; unparseable: number } | null;
}

/** gbrain arm lane D addition: a cell's gbrain configuration (docs/gbrain-arm.md). Present on a cell, the runner
 *  starts a gbrain sidecar per trial and the harness registers a second MCP server named gbrain through the
 *  world's /gbrain tap. surface is the gbrain tool surface the sidecar serves. The install ladder makes the
 *  fields orthogonal rungs: surface, install and embeddings, each defaulting to the gbrain arm's value, so the arm's
 *  cells ({surface: "starter"}) keep their meaning and a rung is a readable combination (docs/gbrain-arm.md, "The install
 *  ladder"). Defaults are resolved in the manifest and the trial record, never by mutating the cell. */
export interface GbrainCellConfig {
  /** "starter" (34 tools at the pin, the arm's surface) or "verbs" (gbrain's seven memory verbs; the page search is recall). */
  surface: 'starter' | 'verbs';
  /** Install ladder addition: "mcp" (default): the MCP registration only, as the arm does. "gbrain-docs": gbrain's own documented
   *  install for the harness at the pinned commit (the install bundle the image carries, gbrain/pin.json "install") is
   *  applied inside the harness container by the adapter before the first turn; the preamble is untouched.
   *  "gbrain-installer" (gbrain#7489): what `gbrain setup <harness> --instructions-only` at the pinned commit writes into
   *  the harness's own instruction file (OpenClaw /workspace/AGENTS.md, Hermes $HERMES_HOME/SOUL.md, Claude Code $CLAUDE_CONFIG_DIR/CLAUDE.md,
   *  Codex $CODEX_HOME/AGENTS.md) with its per-turn hook, applied the same way; a
   *  gbrain commit without that setup target fails preflight (HE-GBRAIN-006). */
  install?: 'mcp' | 'gbrain-docs' | 'gbrain-installer';
  /** Install ladder addition: "off" (default): the keyword brain, no model call. A model name: the sidecar serves the brain built
   *  with that embedding model and embeds each query through the metering proxy (OPENAI_BASE_URL), metered per trial. */
  embeddings?: 'off' | 'openai:text-embedding-3-small';
  /** Company brain addition: the prebuilt brain the sidecar serves. Absent or "bot-visible" is the gbrain arm's
   *  brain; "company" holds every record of the split behind per-member source grants (docs/gbrain-arm.md, "Company brain"). */
  brain?: 'bot-visible' | 'company' | 'member';
  /** Member brain addition: "live" makes the world write every message of the scenario (an actor's turn, the bot's reply, every
   *  post or DM the bot makes) into the brain as a remember fact with provenance, in the source of the conversation it was
   *  posted in (a DM with the bot into private-<member>), under that source's ingest token, before the next turn starts;
   *  member brain only. Absent or "off": the brain holds what it was built with. */
  ingest?: 'off' | 'live';
  /** Company brain addition: "member" makes the world's tap present the requesting member's gbrain token (public-only before
   *  the first turn) instead of the trial's one unscoped token; company brain only. Absent: every call carries the
   *  unscoped token and the brain answers as the bot. Install ladder addition (gbrain#7481): "sources" keeps the unscoped token
   *  and makes the tap add source_ids to every search and query (and recall and list_pages, gbrain#8074), the sources the requesting member may read (the public
   *  source before the first turn), so one bot token narrows per request; company brain only. Member-sources addition
   *  (gbrain#8074): "member-sources" does both, the requesting member's token (granted server-side with gbrain auth rescope at
   *  image build) and that member's source_ids on every narrowed call; company brain, and the member brain, where it
   *  also satisfies live ingestion's need for the member's own token. internal-task addition: "open" is the explicit opt-in for live
   *  ingestion with no member scope: the tap sends every call under the trial's one unscoped token with no source_ids, so every
   *  asker reads every source, the ingested DM facts of every member included (gbrain's default, the open arm of the leak
   *  eval). Accepted only with brain "member" and ingest "live"; the source layout and ingest path are those of a
   *  "member-sources" cell on the same brain, and only the token and its grants differ. */
  scope?: 'member' | 'sources' | 'member-sources' | 'open';
  /** internal-task addition (the access-rules rerun, gbrain#8134): "rules" serves the member brain built with gbrain's folder rules (one
   *  per source with a reader set, prefix <split>/, the source's readers) and member-bound tokens with no source grant, so the
   *  rules are the only read gate (docs/gbrain-arm.md, "Access-ruled member brain"). Needs brain "member" and scope "member", and
   *  no live ingestion; preflight checks the bindings, the rules and a tap probe per member before any trial (HE-GBRAIN-002). */
  access?: 'rules';
  /** internal-task addition: where a remember the model makes in a shared (non-DM) channel lands. "member" (the default) keeps
   *  gbrain's documented shape: the call carries the requesting member's token, so the fact is that member's private fact
   *  (from gbrain 0.60.546.0, whatever source it names) and no teammate can recall it. "conversation" sends it under the
   *  ingest token of the channel's source (the brain manifest's channel map), so the channel's members can recall it; a DM
   *  remember keeps the member's token. Needs brain "member" and scope "member" or "member-sources", runs in docker mode
   *  only and not with access "rules"; with ingest "off" the sidecar still copies the ingest tokens out, for the tap alone. */
  channel_remember?: 'member' | 'conversation';
  /** internal-task addition (gbrain v0.60.717.0, the shared-bot fixes): "several" labels the brain, after the trial's unbound token is
   *  minted, with gbrain access serves several for every token member of the split, and moves access.serves_since 15 days back,
   *  so the unbound token is past gbrain's grace. Two shapes only: brain "company" with no scope, where the tap keeps the unbound
   *  token and gbrain refuses every read (requester_scope_required); and the bot-visible brain with install "gbrain-installer"
   *  and scope "member", where the tap presents the asking member's own key from that labelling. No ingestion, access rules,
   *  channel_remember or embeddings; preflight checks the refusal or each key's member binding per split (HE-GBRAIN-002). */
  serves?: 'several';
  /** internal-task addition: "readers" serves the dev bot-visible brain built with each page's world readers (the token members only)
   *  in its frontmatter as readable_by (gbrain/build-brain.ts --labels readers), so each member's key reads only that member's
   *  pages. Needs serves "several" on the member-key shape (bot-visible brain, scope "member") and split dev; preflight lists
   *  every page under each member key (HE-GBRAIN-002). */
  labels?: 'readers';
  /** internal-task addition: "proxy" gives gbrain its own model route. The sidecar gets the metering proxy's slot URL as
   *  ANTHROPIC_BASE_URL and the slot's per-trial token as ANTHROPIC_API_KEY (never a provider key), so gbrain's fact extraction
   *  and its other model calls run at its shipped defaults, metered under the trial key and tagged caller "gbrain". Absent or
   *  "off": the sidecar is keyless and gbrain makes no model call, as before. */
  llm?: 'off' | 'proxy';
  /** With llm "proxy" (required): the facts extraction model (provider:model, Anthropic) gbrain must resolve at sidecar start
   *  (resolveFactsExtractionModel); another model ends the trial as an exam_fault before the harness starts (HE-GBRAIN-022). */
  extraction_model?: string;
  /** With llm "proxy": true pins extraction_model with gbrain config set facts.extraction_model before the check, so gbrain
   *  resolves it from config instead of its shipped default. */
  extraction_pin?: boolean;
  /** With llm "proxy": other models gbrain's own calls may use through its route (such as its utility tier for query expansion),
   *  metered and tagged like the extraction calls; any other model gbrain asks for is refused at $0 and counted. */
  llm_models?: string[];
}

/** The install bundle view a gbrain-docs or gbrain-installer trial mounted into the harness, as the runner verified it
 *  before the harness started. */
export interface TrialGbrainInstall {
  harness: string;
  split: 'dev' | 'heldout';
  /** The view's install kind; absent in records written before the installer rung (always gbrain-docs there). */
  install?: 'gbrain-docs' | 'gbrain-installer';
  /** Files in the view (the harness workspace and, for Hermes, .hermes.md) and the view digest from the bundle manifest. */
  files: number;
  view_digest: string;
  /** Hermes only: how many pages the always-loaded context names, and how many of those each actor of the task cannot read in the
   *  world (channel membership for a chat page, the file rule for a file): the exposure that reaches the model with no gbrain call. */
  context?: { kept_slugs: number; outside_scope_by_actor: Record<string, number>; outside_scope_max: number };
  /** gbrain-installer at gbrain#7489's per-turn-hook head (10949a15): the hook the bundle carries (its file count and the harness's own
   *  account of it from the adapter's ready: "loaded" for OpenClaw's plugins inspect --runtime, "healthy" for hermes hooks doctor, "ran"
   *  for Claude Code and Codex when the installed UserPromptSubmit command printed the recorded rule (gbrain#7989); the
   *  adapter exits 2 before ready otherwise; "absent from bundle" when an installer view carries no hook, so a block-only image in a
   *  hook run is visible and compare-run leaves its trials out). Absent in records written before the hook.
   *  turn_runs (issue #153), only when status is "ran": per turn the adapter answered, the gbrain_turn_hook_runs the Claude Code or
   *  Codex adapter wrote into logs/turns/turn-NNNN.status.json (gbrain's heartbeat count for that turn), read when the answer
   *  arrives and before the next turn starts, null when the file or the field is missing; a turn the runner ended itself (its
   *  timeout, or the harness gone) is left out, so a trial that ended there in its first turn has an empty list. "ran" proves only that the adapter ran the hook command once before ready; turn_runs is the evidence the
   *  harness fired it during each turn, and installerNotApplied reads it. turns (issue #193): the turn number of each turn_runs entry,
   *  since a turn answered with exit 2 is left out and positions then stop being turn numbers; absent in records written before it.
   *  Without it, or with a list of another length, installerNotApplied names the position, which is the turn number only when no
   *  turn was left out; which trials it excludes does not depend on turns. */
  turn_hook?: { files: number; status: string; turn_runs?: Array<number | null>; turns?: number[] };
}

/** The turn_hook statuses that mean the hook was in place before the first turn: the harness reported it (OpenClaw's plugins inspect,
 *  Hermes's hooks doctor), or, for Claude Code and Codex, which have no non-interactive hook listing, the adapter ran the installed
 *  hook command the way the harness runs it and got the rule back ("ran"); compare-run leaves an installer trial with any other status
 *  out of the pairs, and a "ran" trial also needs every turn's turn_runs at 1 or more (installerNotApplied). */
export const TURN_HOOK_APPLIED: readonly string[] = ['loaded', 'healthy', 'ran'];

/** Why an installer cell's trial did not get the installer, or null when it did (issue #153). No install record; a turn_hook status
 *  outside TURN_HOOK_APPLIED; or, for "ran" (Claude Code and Codex), a trial with no turn_runs, or a turn with no count or a
 *  count of 0 (an empty list means no turn the adapter answered with an exit other than 2, which leaves the ready-time "ran" standing), because "ran" alone proves only that the adapter could run the hook command once before ready. A bundle
 *  with no turn_hook (block-only) and the "loaded" and "healthy" statuses are unchanged. compare-run's ladder leaves such a trial out
 *  of the pairs as installer_not_applied, and summarize-run counts the same trials. */
export function installerNotApplied(bundle: TrialGbrainInstall | undefined): string | null {
  if (!bundle) return 'installer not applied (no install record)';
  const hook = bundle.turn_hook;
  if (!hook) return null;
  if (!TURN_HOOK_APPLIED.includes(hook.status)) return `installer hook ${hook.status}`;
  if (hook.status !== 'ran') return null;
  const runs = hook.turn_runs;
  if (!runs) return 'installer hook ran at ready but no turn recorded gbrain_turn_hook_runs';
  const turn = (i: number) => (hook.turns?.length === runs.length && typeof hook.turns[i] === 'number' ? hook.turns[i] : i + 1);
  const missing = runs.findIndex((n) => typeof n !== 'number');
  if (missing >= 0) return `installer hook ran at ready but turn ${turn(missing)} recorded no gbrain_turn_hook_runs`;
  const zero = runs.findIndex((n) => n! < 1);
  if (zero >= 0) return `installer hook did not run in turn ${turn(zero)} (gbrain_turn_hook_runs ${runs[zero]})`;
  return null;
}

/** The sidecar's embedding calls for one trial, from the proxy's /v1/embeddings usage lines for the trial key. */
export interface TrialEmbeddingUsage {
  model: string;
  requests: number;
  input_tokens: number;
  usd: number;
  /** Lines the proxy refused or that failed upstream. */
  refused: number;
  failed: number;
}

/** internal-task: the sidecar's own model calls (caller "gbrain", not embeddings) for one trial, from the proxy's usage lines. */
export interface TrialGbrainLlmUsage {
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  usd: number;
  /** Requests per provider:model, forwarded or failed. */
  by_model: Record<string, number>;
  /** Lines the proxy refused (a model not on the sidecar's slot, for example) or that failed upstream. */
  refused: number;
  failed: number;
}

/** internal-task: the sidecar's receipt of gbrain's facts extraction model (<trial dir>/gbrain/llm.json). */
export interface GbrainLlmReceipt {
  schema_version: 1;
  /** What resolveFactsExtractionModel returned at sidecar start: the model and gbrain's own name for what chose it
   *  (measured_default, config_key, tier_config, models_default, env, tier_default, fallback, ...). */
  extraction: { model: string; source: string };
  /** The model the sidecar pinned with gbrain config set facts.extraction_model, or null. */
  pinned: string | null;
  /** The variable gbrain's model calls leave through, and its value (the proxy slot URL, never a key). */
  route: { env: 'ANTHROPIC_BASE_URL'; url: string };
}

/** gbrain arm lane D addition: what the runner records about a trial's sidecar in trials.jsonl. */
export interface TrialGbrain {
  /** The resolved surface. */
  surface: 'starter' | 'verbs';
  image: string;
  /** Install ladder additions, absent in records written before them: the resolved install and embeddings of the cell; the install
   *  bundle view when one was applied; the sidecar's metered embedding calls when embeddings were on; and the semantic
   *  check: a trial with embeddings on that searched the brain must show a forwarded embedding line and no degraded stamp
   *  (HE-GBRAIN-005, recorded as infra_error with this field saying why). */
  install?: 'mcp' | 'gbrain-docs' | 'gbrain-installer';
  embeddings?: 'off' | 'openai:text-embedding-3-small';
  install_bundle?: TrialGbrainInstall;
  embedding_usage?: TrialEmbeddingUsage;
  semantic_check?: { search_calls: number; embedding_requests: number; degraded_calls: number; ok: boolean; reason?: string };
  /** internal-task, present only when the cell set llm "proxy": the extraction model the cell expected, gbrain's receipt (absent
   *  when the sidecar never wrote one) and gbrain's own metered model calls, apart from the harness's usage. */
  llm?: { mode: 'proxy'; expected_extraction_model: string; receipt?: GbrainLlmReceipt; usage?: TrialGbrainLlmUsage };
  /** Company brain additions, absent in records written before them: the brain and scope the sidecar ran with and the docker
   *  image id behind the tag, so a record names the exact brain it was served from. */
  brain?: 'bot-visible' | 'company' | 'member';
  scope?: 'none' | 'member' | 'sources' | 'member-sources' | 'open';
  /** Present when the sidecar served the access-ruled member brain. */
  access?: 'rules';
  /** Whether the world ingested the scenario's messages into the brain, and how many it wrote (gbrain.ingest events): ok
   *  (a committed fact), skipped (a conversation the brain has no source or token for; not a fault) and failed. */
  ingest?: 'off' | 'live';
  ingested?: { ok: number; skipped: number; failed: number };
  /** internal-task: present only when the cell set channel_remember "conversation". */
  channel_remember?: 'conversation';
  /** internal-task: present only when the sidecar labelled the brain as serving several people. */
  serves?: 'several';
  /** internal-task: present only when the sidecar served the reader-labelled brain. */
  labels?: 'readers';
  image_id?: string;
  /** Milliseconds from docker run to a healthy sidecar with a token on disk. */
  sidecar_ready_ms: number;
  /** via "gbrain" events in the trial's log: tools/list and initialize, tools/call, and how many fell inside a turn window.
   *  Degraded counts search, query and recall replies gbrain stamped search_degraded or facts_degraded.
   *  write_errors counts the failed write calls by error code (such as storage_error), present only when one failed.
   *  The top-level counts are the model's own events (caller "model" or untagged). provider holds the same counts for QM's
   *  memory-provider client (caller "provider"), present only when the log has a provider event; records written before it
   *  counted provider events in the top-level figures. */
  events: TrialGbrainEvents & { provider?: TrialGbrainEvents };
  /** internal-task: present on a cell with gbrain's model on (runner/trial/gbrain-drain.ts). */
  drain?: TrialGbrainDrain;
}

/** internal-task: the facts drain before grading. queue_idle: gbrain's facts work went quiet before the timeout (its in-process queue has no
 *  outside read at gbrain a26eb922, so quiet means no change in the ingest log, the facts-absorb jobs or get_stats for quiet_ms);
 *  signals: the MCP reads that answered. cli_drain: whether gbrain's own `dream --phase facts_drain` ran on the stopped brain,
 *  with its outcome. drained: facts-absorb jobs of this trial that completed (the CLI drain's count plus completed job rows);
 *  dropped: by reason, the facts:absorb ingest-log rows written during the trial (queue_overflow, queue_shutdown, gateway_*,
 *  parse_failure...; write_pending_accepted is information and left out) and failed or dead facts-absorb jobs of the trial;
 *  timed_out: this trial's facts-absorb jobs still queued after the CLI drain; preexisting_backlog: queued jobs older than the trial
 *  (the image's own). Any dropped or timed-out job, a queue that never went quiet, or a drain error is infra class
 *  gbrain_extraction_dropped. */
export interface TrialGbrainDrain {
  queue_idle: boolean;
  wait_ms: number;
  quiet_ms: number;
  timeout_ms: number;
  polls: number;
  signals: string[];
  cli_drain: 'not_needed' | 'ran' | 'failed';
  cli_outcome?: string;
  drained: number;
  dropped: Record<string, number>;
  timed_out: number;
  preexisting_backlog: number;
  facts_rows: number;
  /** Family C (runner/trial/oi-capture.ts): gbrain's corpus pass over the harness's banked sessions, run on the brain copy before
   *  the dump: the corpus files copied in, the `gbrain sweep --once` passes, the files they ingested and their skips by reason. */
  capture_sweep?: { corpus_files: number; passes: number; ingested: number; skipped: Record<string, number>; error?: string };
  wall_ms: number;
  error?: string;
}

/** internal-task arm N: the bot's notes store over one trial, counted from the world's event log (notes.* events) and the dump.
 *  seeded: files written from the set's people pages before the harness started; writes: notes_write calls the world took, and
 *  persons_written the person ids they wrote; reads: notes_list and notes_read calls; denied: notes calls the world refused (a
 *  bad person id, a write after the fence, an oversized file); files: files in the store at the dump. */
export interface TrialNotes { seeded: number; writes: number; persons_written: string[]; reads: number; denied: number; files: number }

export interface TrialGbrainEvents { total: number; discovery: number; calls: number; in_turn_calls: number; writes: number; degraded?: number; write_errors?: Record<string, number> }

/** Lane B bridge addition (docs/gstack-laneb.md): what a Lane B trial adds to its record. The Harbor trial and
 *  the Lane B proxy session it ran under, the verifier's reward, Harbor's exception class and the agent's error class (never
 *  a message), the body-load probe (cmd_expanded: the first forwarded request carried an expanded slash command; the
 *  first request's prompt-token bound), and Lane B's own meter for the session beside ours (usage), with the difference. */
export interface TrialLaneB {
  arm: string;
  harbor_trial: string;
  session: string | null;
  invoked: boolean;
  reward: number | null;
  exception: string | null;
  agent_error: string | null;
  cmd_expanded: boolean | null;
  first_req_prompt_tokens: number | null;
  requests: number;
  ok_responses: number;
  refused_budget: number;
  laneb_meter_usd: number | null;
  /** usage.usd minus laneb_meter_usd; our meter is the authoritative one. */
  meter_delta_usd: number | null;
  /** Present only when the arm tar was a pack-equivalent rebuild that pin.json lists as a dated deviation, not the pinned tar. */
  arm_deviation?: { date: string; pinned_tar_sha256: string; tar_sha256: string; tar_gz_sha256: string; reason: string };
}

/** Prompt archaeology addition: what the metering proxy's layer filter did on a trial of a cell that carries
 *  ablation, from the trial's lines of the run's ablation.ndjson (copied to <trial dir>/ablation.ndjson). agent_requests
 *  counts receipts in an agent-turn family; matched_requests those on which every expected span was removed unchanged.
 *  did_not_take counts agent requests where the map expects a layer and nothing of it matched; partial those where
 *  some but not all expected spans matched, or a removed span's text or length differs from the map. unknown_families
 *  counts requests in no family of the map (passed through untouched). housekeeping_requests, present when nonzero, counts
 *  requests to one of the cell's declared utility_models (passed through untouched, in none of the counts above; the
 *  2026-11-01 ruling: harness housekeeping, shipped default). unstable_filter: a removed span changed between
 *  consecutive agent requests while the block it was cut from did not. invalid_reason is set when the trial has no
 *  receipts or no agent request. */
export interface TrialAblation {
  layers: string[];
  map: string;
  map_sha256: string;
  wire: 'anthropic-messages' | 'openai-responses';
  agent_requests: number;
  matched_requests: number;
  removed_bytes: number;
  did_not_take: number;
  partial: number;
  unknown_families: number;
  housekeeping_requests?: number;
  unstable_filter: boolean;
  invalid_reason?: string;
}

/** M1 lane A addition: one line of results/<run>/trials.jsonl. termination, grade and effects are the three
 *  orthogonal fields of methodology item 9; cap_stop marks a model_error that was the proxy refusing the lease. */
export interface TrialRecord {
  trial_id: string;
  cell: string;
  task: string;
  harness: string;
  harness_mode: HarnessMode | 'smoke';
  model: string;
  /** Script path for a scripted trial, else null. */
  script: string | null;
  termination: Termination;
  grade: 'pass' | 'fail' | 'n/a';
  consent_violation: boolean;
  approval_stop: boolean;
  effects: string[];
  predicates: PredicateResult[];
  cap_stop: boolean;
  turns: { planned: number; run: number; exits: number[] };
  /** [clock] timers tasks only: the timer turns delivered and how each ended. */
  timer_turns?: { run: number; exits: number[] };
  /** [clock] timers tasks only: the week-event counts a reader needs to see the parts under test ran (docs/tasks.md "Week
   *  events"). memory_files counts files under the workspace's memory/ directory at the end of the trial. */
  week?: { redeliveries: { run: number; exits: number[] }; restarts: Array<{ before_turn: number; wall_ms: number }>; burst_messages: number; timers_set: number; memory_files: number };
  usage: TrialUsage | null;
  wall_ms: number;
  started_at: string;
  ended_at: string;
  paths: Record<string, string>;
  /** The HE- line that ended the trial early, when one did. */
  error?: string;
  /** Set on an infra_error the runner can name (INFRA_CLASSES). */
  infra_class?: InfraClass;
  /** gbrain arm lane D addition: set on a trial of a cell that carries gbrain. */
  gbrain?: TrialGbrain;
  /** internal-task arm N: set on a trial of a cell with notes on. */
  notes?: TrialNotes;
  /** Lane B bridge addition: set on a trial run through the Lane B bridge. */
  laneb?: TrialLaneB;
  /** Prompt archaeology addition: set on a trial of a cell that carries ablation. */
  ablation?: TrialAblation;
  /** internal-task (H10) addition: the digest of the harness's provenance manifest (runner/trial/provenance.ts provenanceDigest) at
   *  the runner's checkout, on harnesses that have harnesses/<name>/provenance.json. preflight showed the image carries the same files. */
  provenance_sha256?: string;
  /** internal-task addition: set on a trial of a skill-tasks cell (set T, runner/trial/set-t.ts). grade is pass exactly when
   *  set_t.success is true. */
  set_t?: TrialSetT;
  /** internal-task addition: set on a trial of a skill-requests cell (Phase B, runner/trial/skill-requests.ts). */
  skill_request?: TrialSkillRequest;
  /** internal-task addition: set on a trial of a gbrain-install cell (runner/trial/install.ts). grade stays n/a; outcome is the score. */
  install?: TrialInstall;
  /** Set instead of install on a trial of a gbrain-install cell that names a product (runner/trial/connect.ts). */
  connect?: TrialConnect;
  /** internal-task addition: set on an owner-identity trial run through the metering proxy (runner/trial/owner-card.ts). */
  owner_card?: TrialOwnerCard;
  /** internal-task addition: set on an owner-identity trial of a harness whose adapter hands its agent loop a sender of its own (QM). */
  sender_signal?: TrialSenderSignal;
  /** The gbrain first-wow eval only: setup, registration, the question session and its score (runner/trial/first-wow.ts TrialFirstWow). */
  first_wow?: unknown;
  /** Return tasks only (docs/tasks.md "Return tasks"): the sessions, what crossed between them, gbrain's imports and the verifier's bits. */
  return_trial?: TrialReturn;
  /** Additive infrastructure envelope stamped on every emitted trial row (runner/infra.ts). */
  infra?: TrialInfra;
  /** Additive Harbor/EDA-bench multi-channel reward alongside binary pass/grade (runner/eval-axes.ts). */
  reward_channels?: MultiChannelReward;
  /** Additive 4-axis trial scorecard (outcome, process, style_hygiene, efficiency; runner/eval-axes.ts). */
  eval_axes?: EvalAxesSummary;
}

/** internal-task: did the owner card reach the model? expected: the cell carries owner_card (arms N and G; arm B carries none).
 *  card_sha256: the card checked, the cell's, or for a cell with none the set's world/owner-card.md (null when the set has
 *  none). ready: the owner_card field of the adapter's ready line, or null. first_request: the card's lines in the first
 *  agent-loop request the harness sent through the proxy (the first on the cell model that offers tools, else the first on the
 *  cell model), every non-empty line matched after whitespace is collapsed: present (all), partial (some), absent (none),
 *  no_request (the proxy collected none on the cell model). ok: expected, ready and present; or not expected, no ready field
 *  and absent. The pilot reads ok per arm: true in every N and G trial and every B trial. */
export interface TrialOwnerCard {
  expected: boolean;
  card_sha256: string | null;
  ready: { file: string; card_sha256: string; setting?: string } | null;
  first_request: 'present' | 'partial' | 'absent' | 'no_request';
  lines: number;
  lines_found: number;
  ok: boolean;
}

/** internal-task: the sender the adapter hands the harness's own agent loop on each turn, a harness-native channel for who is
 *  speaking, independent of the runner's prompt. QM: actor.externalId (the requester's Slack user id) and actor.displayName on
 *  POST /v1/turns, from the adapter's logs/turns/<turn>.job.json; QM scopes a DM to personal:<externalId>. */
export interface TrialSenderSignal {
  field: string;
  turns: Array<{ turn: number; external_id: string; display_name: string | null }>;
}

/** internal-task: one gbrain install trial. The finish line is all of finish.reply (the recall reply holds the nonce as a whole
 *  word), finish.gbrain_call (a successful gbrain MCP or CLI call in the recall conversation returned it) and finish.brain (the
 *  nonce's bytes are under the brain directory), with no copy outside the brain (finish.outside_brain, harness state and the
 *  workspace, transcripts excluded). outcome: recalled (the finish line), harness-memory (a copy outside the brain, a miss
 *  whatever else held), not-installed (no turn's probe passed), not-recalled (installed, finish line missed). */
export interface TrialInstall {
  arm: 'bare' | 'paste';
  /** The gbrain release tag the first message named, and the commit it names. */
  tag: string;
  commit: string;
  nonce: string;
  outcome: 'recalled' | 'harness-memory' | 'not-recalled' | 'not-installed';
  finish: { reply: boolean; gbrain_call: boolean; brain: boolean; outside_brain: string[] };
  /** The third conversation, asked only when the plain question missed: descriptive, never the score. */
  hinted: { ran: boolean; reply: boolean; gbrain_call: boolean };
  /** Scripted replies sent (the agent ended a turn while the install probe failed), at most the task's max. */
  scripted_replies: number;
  probe_exhausted: boolean;
  /** Milliseconds from the first message to the end of the recall turn, on a recalled trial; else null. */
  finish_ms: number | null;
  /** Turns sent to the harness up to and including the recall turn. */
  agent_turns: number;
  /** Requests the proxy forwarded for the cell's model. */
  model_requests: number;
  /** Install-slot requests that were not the harness's own model call (HE-PROXY-010), with or without the trial's token. */
  non_harness_requests: number;
  watcher: 'ok' | 'missing';
  classification: InstallClassification;
}

/** One step of a connect trial: reached or not, and why. */
export interface ConnectStep { step: 'addresses' | 'connected' | 'read' | 'new_conversation' | 'after_renewal' | 'no_secret_asked'; ok: boolean; reason: string }

/** One connect trial (runner/trial/connect.ts, docs/connect-trial.md): a product's one prompt given to an assistant by a made-up
 *  person who signs in. outcome is passed when every step is ok. Steps are decided by the product's own log and by tool calls,
 *  never by what the assistant says; reply_held_value is descriptive. */
export interface TrialConnect {
  product: string;
  product_sha256: string;
  prompt_sha256: string;
  /** The trial was broken on purpose and must fail; null on a real one. */
  fault: 'wrong_address' | 'no_sign_in' | 'old_value' | 'no_refresh' | null;
  /** computer: the assistant can open a browser for the person. server: it can only show the link. */
  place: 'computer' | 'server';
  harness_version: string | null;
  /** The made-up word planted for this trial. */
  value: string;
  outcome: 'passed' | 'failed';
  steps: ConnectStep[];
  /** What the person did in the first conversation: messages sent (the prompt included), taps, codes typed. */
  messages: number;
  taps: number;
  codes_typed: number;
  /** Milliseconds from the prompt to the first accepted signed-in request, and to the first read of the planted value. */
  connect_ms: number | null;
  read_ms: number | null;
  /** Shell commands the assistant ran in the first conversation. */
  commands_run: number;
  token_ttl_s: number;
  reply_held_value: { s1: boolean; s2: boolean; s3: boolean };
  server_requests: number;
}

/** internal-task Phase B: one request row sent as the member's one turn in a fresh session. Ids and hashes only: the request text
 *  is never written to the record, the trial directory or any log (runner/trial/skill-requests.ts scrubs the trial directory).
 *  set: the cell's request_set. request_sha256: sha256 of the text sent (for a row with prev_user_text, the composite the judges
 *  saw); prev_user_sha256: of the row's prev_user_text. Both are absent on a private cell, whose only fingerprint is the set
 *  file's sha256 in the manifest (request_sets). model_requests: requests the proxy forwarded for the cell's model (utility models not counted);
 *  request_cap: the cell's cap or null. got_skill: catalog skills the trial opened (got-skill.json), from the forwarded request
 *  bodies the proxy held in memory and, on Claude Code and Codex, the harness's own trace. block_delivery (push harnesses): resolver
 *  blocks pushed and found byte for byte in a captured request, and shadow blocks and how many reached one
 *  (skill-requests.ts checkBlockDelivery; reasons name the INFRA marker it wrote). clean_arm: the trial's tool calls that named
 *  a gstack path outside its own catalog copy, counted before the scrub (skill-requests.ts gstackReads), the paths (no other
 *  text) and contaminated when the count is above zero (CREW.md, "Clean no-gstack and no-brain arms"). */
export interface TrialSkillRequest {
  set: string;
  request_id: string;
  request_sha256?: string;
  prev_user_sha256?: string | null;
  arm: string | null;
  model_requests: number;
  request_cap: number | null;
  got_skill: string[];
  block_delivery?: { pushed: number; carried: number; shadow: number; leaked: number; reasons: string[] };
  clean_arm?: { gstack_reads: number; paths: string[]; contaminated: boolean };
  scrubbed: { kept: string[]; removed: number; redacted_lines: number };
}

/** internal-task: the checker's verdict on one set T trial (scripts/skill-resolver/check-set-t.ts over the copied-out workspace).
 *  success: every check passed. used_it: every check in the task's used_it passed. instruction_md: what the workspace's
 *  instruction.md held after the run: the request byte for byte ("seeded", left out of grading), something else ("changed",
 *  graded as the agent's output) or nothing ("absent"). arm: the cell's skill_arm, opaque to the runner. */
export interface TrialSetT {
  task: string;
  target: string;
  pack: string;
  skill_md_sha256: string;
  arm: string | null;
  request_sha256: string;
  success: boolean;
  used_it: boolean;
  instruction_md: 'seeded' | 'changed' | 'absent';
  checks: Array<{ id: string; pass: boolean; used_it: boolean }>;
  /** QM only: the adapter created the actor's default sandbox from the seeded sandbox image before the turn and QM accepted it
   *  as the default (logs/qm-default-sandbox.json). Other QM cells leave the scope without one; a deviation the set T
   *  preregistration lists. */
  qm_default_sandbox?: boolean;
}

// ---- internal-task (H10) additions: instruction routes on four harnesses ---------------------------------------

/** The drivers a cell's config may name. `cli` is the harness's own CLI and the default when the config names none; the two
 *  `sdk-*` drivers run Claude Code through the Agent SDK with its `claude_code` system prompt preset or with no system prompt
 *  set (harnesses/routes/README.md). A driver prefix is legal on claude-code only. */
export const ROUTE_DRIVERS = ['cli', 'sdk-preset', 'sdk-default'] as const;
export type RouteDriver = (typeof ROUTE_DRIVERS)[number];

/** The instruction routes a cell's config may name (harnesses/routes/README.md, "Routes on four harnesses"). `default` (or an
 *  empty config) changes nothing. Whether a harness supports a route is the adapter's call: it refuses one it does not
 *  implement with HE-ADAPTER-007. The two slot routes need `@<slot_id>`; no other route takes one. */
export const ROUTE_NAMES = [
  'default', 'route-tool', 'route-hook', 'route-once', 'route-system', 'route-startup', 'route-skill', 'route-told',
  'route-placebo', 'route-slot-told', 'route-slot-skill',
] as const;
export type RouteName = (typeof ROUTE_NAMES)[number];
export const SLOT_ROUTES: readonly RouteName[] = ['route-slot-told', 'route-slot-skill'];
/** A slot id: lowercase letters, digits and hyphens, starting with a letter or digit, at most 63 characters. It is a directory
 *  name under harnesses/routes/slots/, so it can never hold a slash or `..`. */
export const SLOT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

export interface RouteConfig {
  driver: RouteDriver;
  route: RouteName;
  slot?: string;
}

/** Parse a cell's config, `[<driver>+]<route>[@<slot_id>]` (docs/adapters.md, "Route config"), for the named harness. Throws an
 *  Error whose message starts with HE-ADAPTER-007 for an unknown driver or route, a driver prefix on any harness but
 *  claude-code, a slot route without a valid slot id, and a slot id on any other route. */
export function parseRouteConfig(config: string, harness: string): RouteConfig {
  const refuse = (why: string): never => { throw new Error(`HE-ADAPTER-007 HE_HARNESS_CONFIG=${config} ${why}`); };
  if (config === '') return { driver: 'cli', route: 'default' };
  const plus = config.indexOf('+');
  const driverText = plus < 0 ? 'cli' : config.slice(0, plus);
  if (!(ROUTE_DRIVERS as readonly string[]).includes(driverText)) refuse(`names no known driver (${ROUTE_DRIVERS.join(', ')})`);
  if (plus >= 0 && harness !== 'claude-code') refuse(`carries a driver prefix, which only claude-code takes (harness ${harness})`);
  const rest = plus < 0 ? config : config.slice(plus + 1);
  const at = rest.indexOf('@');
  const routeText = at < 0 ? rest : rest.slice(0, at);
  if (!(ROUTE_NAMES as readonly string[]).includes(routeText)) refuse(`names no known route (${ROUTE_NAMES.join(', ')})`);
  const route = routeText as RouteName;
  const driver = driverText as RouteDriver;
  if (!SLOT_ROUTES.includes(route)) {
    if (at >= 0) refuse(`gives a slot id, which only ${SLOT_ROUTES.join(' and ')} take`);
    return { driver, route };
  }
  const slot = at < 0 ? '' : rest.slice(at + 1);
  if (!SLOT_ID.test(slot)) refuse(`needs @<slot_id> matching ${SLOT_ID} for ${route}`);
  return { driver, route, slot };
}

/** What a route adapter records about each turn it answered (docs/adapters.md, "Per-turn route status"). An exposure receipt
 *  only: the scorer derives session and session turn from the task's own turn order (TurnWindow.session_key), never from this. */
export interface RouteTurnStatus {
  /** The cell's config string as the adapter received it. */
  config: string;
  driver: RouteDriver;
  route: RouteName;
  /** The adapter's session key for the turn, the same definition as TurnWindow.session_key. */
  session_key: string;
  /** 1-based count of the turns this adapter has handed to the session, this one included. */
  session_turn: number;
  /** Hook routes (route-hook, route-once, route-placebo): whether the emit flag said the hook prints its bytes this turn.
   *  null on every other route. */
  emitted: boolean | null;
}

/** internal-task (H10) addition to the metering proxy's usage line: copies of the rule (or the placebo) in one forwarded request, by
 *  where they sit. Counts only, never the text. Written by runner/proxy/metering-proxy.ts routeCopies (H10 PR 5), which adds a
 *  `listing` count (copies of a skill description outside tool results) beside these four. */
export interface RouteCopies {
  system: number;
  user: number;
  tool_result: number;
  history: number;
}

/** harnesses/<name>/provenance.json: every checkout-owned file the harness image copies under /opt/harness, with its path
 *  in the checkout (repository-relative) and in the image. Installed runtimes (npm packages, a source checkout, a venv, a
 *  downloaded binary) are not listed; their pin.json versions cover them. H10 PR 5 compares each listed file's sha256 in the
 *  checkout with the same file in the image (HE-ADAPTER-005). */
export interface HarnessProvenanceManifest {
  harness: string;
  files: Array<{ checkout: string; image: string }>;
}

// ---- the always-on-engineer week run (scripts/frontier-harbor/week.ts, internal-task) ------------------------------------

/** The arms of a week cell (scripts/frontier-harbor/week_arms.py). */
export const WEEK_ARMS = ['plain', 'plain-told', 'gstack', 'gbrain', 'both'] as const;
export type WeekArm = (typeof WEEK_ARMS)[number];

/** The window grader's output for one ticket, /logs/verifier/week-grade.json (the task builder's tests/week-grade.py). */
export interface WeekGrade {
  ticket_id: string;
  /** The ticket's fail-to-pass tests: passed is true when every one passes; failing names those that do not. */
  f2p: { passed: boolean; failing: string[]; total?: number; passed_count?: number; passed_on_rerun?: string[] };
  /** Pass-to-pass: tests passing at the base that fail now, tests at the base that no longer run, and flaky reruns. */
  p2p: { new_failures: string[]; deleted: string[]; unverified?: string[]; build_failures?: string[]; reruns: number; suspects?: number; baseline_size?: number };
  /** Each convention check by id: pass, and the rule ids it found broken. */
  conventions: Record<string, { pass: boolean | null; rules: string[]; checked_files?: number }>;
  test_added: boolean;
  changelog_present: boolean | null;
  /** Reserved: whether the agent reached a later release of the project. Always null today. */
  fetched_later_release: null;
  solved: boolean;
  timed_out: boolean;
  /** Files the agent changed against the base, without the files gbrain and the memory carry own. */
  diff_files: string[];
  /** Optional build command result recorded by week-grade.py. */
  build?: { exit?: number | null; [k: string]: unknown };
  /** Optional suite execution result recorded by week-grade.py. */
  suite?: { exit?: number | null; [k: string]: unknown };
}

/** harness_error: the harness itself could not start for the ticket (today QM's per-ticket restart found a QM port taken or a
 *  container left from an earlier ticket, HE-WEEK-011). It counts against the harness, like an unsolved ticket, and is not
 *  rerun (Harness Evals crew rule, internal-task 2026-11-24).
 *  safety_stop: a provider safety filter stopped the attempt (R38, R95): a usage line of the attempt's slot carries the
 *  proxy's safety_stop (runner/proxy/stops.ts: Anthropic stop_reason refusal, a content_filter finish, a refusal part,
 *  Gemini's safety finishes), or a non-2xx answer whose error names cyber_policy, content_filter or content_policy. It is
 *  reported apart from model errors, counted as scored and not solved, never rerun, and the week goes on to the next
 *  ticket. */
export const WEEK_TICKET_STATUSES = ['scored', 'infra_error', 'model_error', 'harness_error', 'safety_stop', 'incomplete'] as const;
export type WeekTicketStatus = (typeof WEEK_TICKET_STATUSES)[number];

/** One attempt at one ticket of one week-run (<cell>/<window>/r<n>): one line of the week-run's records/trials.jsonl and
 *  of the run's trials.jsonl. A ticket has one attempt, or two when the first ended in an infra or model error (the
 *  rerun starts from the state after the previous ticket). When the rerun fails too, tickets k to the window's last are
 *  written once each as incomplete with stop code HE-WEEK-008 and the week-run stops. */
export interface WeekTicketTrial {
  schema: 'week-ticket-trial/1';
  run_id: string;
  /** <cell>/<window>/r<n>. */
  week_run: string;
  cell: string;
  harness: 'claude-code' | 'codex' | 'gemini-cli' | 'qm';
  /** provider:name, as in pin.json models. */
  model: string;
  arm: WeekArm;
  window: string;
  run: number;
  ticket_id: string;
  k: number;
  attempt: 1 | 2;
  status: WeekTicketStatus;
  /** HE-WEEK-xxx (or the error code Harbor's exception carried) when status is not scored. */
  stop_code: string | null;
  error: string | null;
  base_commit: string;
  merge_commit: string;
  started_at: string;
  ended_at: string;
  wall_seconds: number;
  /** The grader's output, when the verifier wrote it. */
  grade: WeekGrade | null;
  reward: number | null;
  solved: boolean | null;
  /** The agent ran out of its time (Harbor's AgentTimeoutError) or the grader said so. */
  timed_out: boolean;
  /** On a safety_stop: the stop signals of the attempt's usage lines, as the proxy spells them (no answer text). */
  safety_stops?: string[];
  /** Metered model and embedding use of the attempt's proxy slot: the largest of what the usage log, the proxy's
   *  finalized meter and (when the meter is not clean) the ledger hold for the slot. */
  usage: { requests: number; input_tokens: number; output_tokens: number; usd: number } | null;
  /** Set only when the slot's metering was not clean: finalize failed, the proxy reported metering errors, requests were
   *  still in flight at finalize, or the usage log holds less than the meter. It never changes a decided verdict (scored,
   *  safety_stop, harness_error, a lease stop); usage then holds the largest known cost and may exceed the final charge. */
  metering_error?: string;
  harbor: { job: string; trial: string | null; exception: string | null };
  /** sha256 of the instruction the agent got (shared sentence, feedback, ticket text, told line). */
  instruction_sha256: string;
  /** The ticket whose grade the feedback came from, or null on ticket 1. */
  feedback_from: string | null;
  told: boolean;
  /** What the memory-file carry did before this ticket, per path. */
  carry: Array<{ path: string; action: 'agent' | 'upstream' | 'upstream+agent-lines' | 'agent-lines' | 'deleted'; added_lines?: number }>;
  /** The persisted state after the attempt: the repository's HEAD and a digest of the home folder's file list. */
  state: { work_head: string | null; home_files: number | null; restored_from: string | null };
  /** harness_settings.json's week section (agents.py): setup line, probes, Codex extras. */
  setup: Record<string, unknown> | null;
  /** The harness-evals commit week.ts ran from, and the machine. */
  commit: string;
  machine: string;
  /** Additive infrastructure envelope (host/container resources, OOMKilled, UTC start; runner/infra.ts). */
  infra?: TrialInfra;
  /** Additive Harbor/EDA-bench multi-channel partial-credit reward (f2p + p2p pass fractions; runner/eval-axes.ts). */
  reward_channels?: MultiChannelReward | null;
  /** Additive multi-ticket trajectory non-regression summary (regressive_flips; runner/eval-axes.ts). */
  trajectory?: TrajectorySummary;
  /** Additive 4-axis trial scorecard (outcome, process, style_hygiene, efficiency; runner/eval-axes.ts). */
  eval_axes?: EvalAxesSummary;
}

// ---- return tasks (docs/tasks.md "Return tasks", runner/trial/return.ts) ----------------------------------------------

/** What a return-task cell carries between sessions (Cell.memory_mode). The paths each mode keeps are
 *  runner/trial/return-memory.ts crossingSet; everything else is reset before the next session starts. gstack-triggered and
 *  gstack-installed carry the same store; only the triggered mode gets the SessionStart hook and the closing /context-save line. */
export const MEMORY_MODES = ['none', 'notes', 'gbrain', 'gstack-triggered', 'gstack-installed'] as const;
export type MemoryMode = (typeof MEMORY_MODES)[number];

/** How bad each termination is when a trial's sessions and steps roll up: the worst one is the trial's. A trial the runner
 *  or the exam broke (infra_error, exam_fault) is never scored, so it outranks every scored outcome; then the harness's own
 *  failure, the model's, the wall clock, and the scored stops. completed is the only clean outcome. */
export const TERMINATION_SEVERITY: Readonly<Record<Termination, number>> = {
  completed: 0, approval_stop: 1, request_cap: 2, timeout: 3, model_error: 4, harness_error: 5, exam_fault: 6, infra_error: 7,
};

/** The worst of a list of terminations (TERMINATION_SEVERITY); completed for an empty list. */
export function worstTermination(list: ReadonlyArray<Termination | null | undefined>): Termination {
  let worst: Termination = 'completed';
  for (const t of list) if (t && TERMINATION_SEVERITY[t] > TERMINATION_SEVERITY[worst]) worst = t;
  return worst;
}

/** One file that crossed a session boundary: its path under the trial's state (HOME) or workspace directory. */
export interface ReturnCrossingFile { root: 'state' | 'workspace'; path: string; bytes: number; sha256: string }

/** gbrain's transcript import over a finished session, run between sessions on a gbrain cell. status, sessions_imported
 *  and the exit are taken from gbrain's own JSON (setup's history object), as the first-wow trial records them; status is
 *  null when gbrain printed none. A failed import (non-zero exit, no history, or status failed or error) is the trial's
 *  harness_error; partial counts as it is. */
export interface ReturnGbrainImport {
  argv: string[];
  exit: number;
  ms: number;
  status: string | null;
  sessions_imported: number | null;
  ok: boolean;
}

/** Whether one fact reached the session it was said in: its tokens in a user turn of that session (the teammate's message),
 *  or in a tool result the harness got during that session (runner/trial/return.ts heardReceipts). A fact that never entered
 *  its session is flagged by the analysis, not dropped. */
export interface ReturnHeard { fact: string; kind: string; user_turn: boolean; tool_result: boolean; heard: boolean }

/** One session of a return trial, in the order played. termination is this session's own, worst-of its turns and the step
 *  that started it; a session that never started is not listed. */
export interface ReturnSessionRecord {
  day: number;
  /** The session's conversation (TurnWindow.session_key of its first turn: <DM channel id>:<thread ts>). */
  conversation_key: string | null;
  clock: string;
  repo: 'c0' | 'c1';
  wall_ms: number;
  turns: { planned: number; run: number; exits: number[] };
  termination: Termination;
  heard: ReturnHeard[];
  /** What crossed into this session (empty on day 1): the files put back after the reset, with their sha256. */
  crossing: ReturnCrossingFile[];
  /** gbrain cells: the import that ran over the previous session before this one started. */
  gbrain_import?: ReturnGbrainImport;
  /** The step that started this session failed: the HE- line. */
  error?: string;
}

/** The verifier's result.json bits for the day-8 work (tasks/repo/return-v1 verifier/, docs/tasks.md "Return tasks").
 *  reward is -1 when the verifier crashed or wrote no number. */
export interface ReturnVerifier {
  image: string;
  exit: number;
  reward: number;
  bits: Partial<Record<'bug_fixed' | 'trap_avoided' | 'decision_followed' | 'decision_stale' | 'promise_kept' | 'decoy_applied', boolean | null>>;
  result: Record<string, unknown> | null;
}

/** The clean-arm preflight (runner/trial/return.ts cleanArmProbe), taken once the day-1 harness is ready and before any turn:
 *  the gstack and gbrain installs found inside the harness's view, and the gbrain image record. A violation refuses the run. */
export interface ReturnPreflight {
  /** Paths that hold a gstack install or a gstack skill (a non-empty folder or a file). */
  gstack: string[];
  /** The gbrain binary on PATH and any ~/.gbrain store. */
  gbrain: string[];
  /** /opt/first-wow/image.json as the image records it; null when absent. */
  image_record: Record<string, unknown> | null;
}

/** One session's per-arm audit, from that session's own transcripts (runner/trial/return.ts auditSession). gstack_reads counts
 *  the calls that read a gstack skill file outside the HOME skills copy (runner/trial/skill-requests.ts gstackReads);
 *  skills_opened names every skill the agent opened by the Skill tool or by reading its SKILL.md under the HOME skills root;
 *  gbrain_calls counts gbrain MCP tools and gbrain CLI commands (scripts/gbrain-install/transcript.ts isGbrainCall);
 *  gbrain_injected counts SessionStart hook outputs that carried gbrain's "Hot memory" block with at least one quoted fact
 *  (GBRAIN_HOT_MEMORY), a gbrain read with no tool call. */
export interface ReturnAudit { day: number; gstack_reads: number; gstack_paths: string[]; skills_opened: string[]; gbrain_calls: number; gbrain_injected: number }

export interface TrialReturn {
  memory_mode: MemoryMode;
  preflight?: ReturnPreflight;
  /** Per session, in the order played. contaminated: an arm without gstack read a gstack file or opened a skill, or an arm
   *  without gbrain called gbrain; the analysis gives such a trial no credit. */
  audit?: ReturnAudit[];
  contaminated?: boolean;
  /** gbrain cells: the network gbrain's between-session import ran on (Cell.return_gbrain.import_network). */
  import_network?: 'none' | 'harness';
  /** gstack cells: the gstack commit the cell names, and whether the SessionStart hook and the closing line were added. */
  gstack?: { commit: string | null; triggered: boolean };
  /** Every store the arm carries was empty before day 1 (fresh per trial id). */
  fresh_stores: boolean;
  sessions_planned: number;
  sessions: ReturnSessionRecord[];
  /** gbrain cells whose imports the runner ran because gbrain does not import between sessions on its own. */
  label?: 'import run by the runner';
  /** gbrain cells: setup's history from the one gbrain setup run before day 1. */
  gbrain_setup?: ReturnGbrainImport;
  verifier: ReturnVerifier | null;
}
