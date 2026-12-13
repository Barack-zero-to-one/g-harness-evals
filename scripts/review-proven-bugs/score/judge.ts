#!/usr/bin/env bun
// The matching judge for review-proven-bugs (internal-task; plan "Scoring", "Catch"). Only findings that pass the location
// gate (score.ts judgeItems) are judged. The judge (Gemini 4 Neon for every cell, a family absent from every model under
// test and every told arm's second-model reader; llm.ts judgeFor) reads the pinned brief (briefs/match-brief.md), the fix's diff, its test and
// the test's failure output at the PR head, then the findings with arm formatting removed, under opaque ids in a
// seeded shuffle, and answers match, no-match or cant-tell for each with one strict tool call. cant-tell counts as no
// match in score.ts.
//
// Packets: one per judge and bug unit, holding up to PACKET_FINDINGS located findings from every arm and cell that
// judge covers, so findings from different arms are read side by side and blind. The prompt is three blocks, the brief,
// the bug material and the findings, so every packet shares the brief and a unit's packets share the bug material as
// a cached prefix.
//
//   bun scripts/review-proven-bugs/score/judge.ts packets --suite <suite.json> --sessions <sessions.jsonl> [--sessions ...]
//     --cells <cells.json> --out <dir> [--seed 1]
//       writes <dir>/packets.jsonl and prints the worst-case first-turn cost; nothing is sent.
//   bun scripts/review-proven-bugs/score/judge.ts run --packets <packets.jsonl> --out <dir> --run-id <id> --lease-usd <n>
//     --ledger <file> [--concurrency 4]
//       sends every packet through the metering proxy in lease mode and writes <dir>/verdicts.jsonl (score.ts JudgeRow
//       rows), <dir>/reads.jsonl (one row per packet: outcome, attempts, usd, tokens), usage.ndjson and run.json.
//       A packet that ends unanswered or failed after one retry writes no verdicts and exits 3; read it again.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { seededRandom } from '../../../runner/stats/paired.ts';
import { priceRequest, reservationUsd } from '../../../runner/ledger/budget-ledger.ts';
import { appendDurable, judgeForCells, metered, parseModel, requestBody, sha256, startProxy, stopProxy, toolLoop, withRetry, type LoopResult, type Model, type Send, type ToolSpec } from './llm.ts';
import { fail, judgeItems, loadSuite, readJsonl, ScoreError, type Located } from './score.ts';
import { VERDICTS, type Arm, type BugUnit, type CellConfig, type JudgeRow, type MatchVerdict, type SessionRecord, type Suite, type Unit } from './types.ts';

export const PACKET_FINDINGS = 12;
export const DIFF_CHARS = 40_000;
export const TEST_CHARS = 20_000;
export const OUTPUT_CHARS = 12_000;
export const CLAIM_CHARS = 2_000;
export const BRIEF = join(import.meta.dir, 'briefs', 'match-brief.md');

const SEVERITY = '(?:P[0-4]|S[0-4]|CRITICAL|HIGH|MEDIUM|MED|LOW|INFO|INFORMATIONAL|BLOCKING|BLOCKER|NON-BLOCKING|NIT|NITPICK|MAJOR|MINOR|SEVERE)';

/** The claim without arm formatting: bold markers, headings, severity labels and tags, a leading reader tag, emoji, confidence notes. Code is kept. */
export function stripArmFormatting(claim: string): string {
  return claim
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/\*\*/g, '')
    .replace(new RegExp('[\\[(]\\s*' + SEVERITY + '\\s*[\\])]', 'gi'), '')
    .replace(new RegExp('(^|\\n)[ \\t]*(?:[-*][ \\t]*)?' + SEVERITY + '(?:[ \\t]*[:|]|[ \\t]+[-\\u2013\\u2014][ \\t])[ \\t]*', 'gi'), '$1')
    .replace(new RegExp('\\b(?:severity|priority)\\s*[:=]\\s*' + SEVERITY + '\\b[.,;]?', 'gi'), '')
    .replace(/^\s*\[[A-Za-z][\w .\/-]{0,30}\]\s*/, '')
    .replace(/\(\s*confidence[:\s]+[\d.]+\s*%?\s*\)|\bconfidence[:\s]+[\d.]+\s*%?/gi, '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]/gu, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .trim();
}

const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '\n[cut at ' + n + ' of ' + s.length + ' characters]' : s);

/** The bug block: fix diff, fix test and failure output, read from paths relative to the suite file's directory. */
export function bugMaterial(u: BugUnit, suiteDir: string): string {
  const read = (field: 'diff' | 'test' | 'failure_output', p: string) => {
    if (!p || !p.trim()) fail(u.id + ': fix.' + field + ' is empty; populate the bug evidence files before building packets');
    const full = join(suiteDir, p);
    if (!existsSync(full) || statSync(full).isDirectory()) fail(u.id + ': fix.' + field + ' (' + JSON.stringify(p) + ') is missing or is a directory');
    return readFileSync(full, 'utf8');
  };
  return '=== The bug in ' + u.repo + ' pull request #' + u.pr + ' (head ' + u.head.slice(0, 12) + ')\n\n'
    + '--- The later fix (commit ' + u.fix.commit.slice(0, 12) + '), as a diff\n' + cut(read('diff', u.fix.diff), DIFF_CHARS) + '\n\n'
    + '--- The test the fix added or changed\n' + cut(read('test', u.fix.test), TEST_CHARS) + '\n\n'
    + '--- The test\'s failure output at the pull request head\n' + cut(read('failure_output', u.fix.failure_output), OUTPUT_CHARS) + '\n';
}

export interface Packet {
  id: string;
  unit: string;
  /** The model that reads it: the judge, or a panel labeller in the judge check. */
  reader: string;
  prompt: string[];
  items: Array<{ id: string; key: string; cell: string; arm: Arm; pass: number; finding: string }>;
}

const hashSeed = (s: string, seed: number) => (parseInt(sha256(s).slice(0, 8), 16) ^ seed) >>> 0;

type PacketItem = Pick<Located, 'key' | 'cell' | 'arm' | 'pass' | 'unit' | 'finding'>;

/**
 * Packets for located findings, grouped by reader and unit, shuffled with a seed, at most PACKET_FINDINGS per packet.
 * materialOf gives a unit's material: the bug's by default; the pilot's judge check also gives clean units theirs.
 */
export function buildPackets<T extends PacketItem>(suite: Suite, suiteDir: string, items: T[], readerOf: (l: T) => string, seed: number, brief = readFileSync(BRIEF, 'utf8'), materialOf?: (u: Unit) => string): Packet[] {
  const units = new Map(suite.units.map((u) => [u.id, u]));
  const groups = new Map<string, T[]>();
  for (const l of items) {
    const k = readerOf(l) + '\0' + l.unit;
    groups.set(k, [...(groups.get(k) ?? []), l]);
  }
  const packets: Packet[] = [];
  for (const [k, ls] of [...groups].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const [reader, unit] = k.split('\0') as [string, string];
    const u = units.get(unit);
    if (!u || (u.kind !== 'bug' && !materialOf)) fail(unit + ' is not a bug unit');
    const material = materialOf ? materialOf(u!) : bugMaterial(u as BugUnit, suiteDir);
    const rng = seededRandom(hashSeed(k, seed));
    const order = ls.map((l) => ({ l, r: rng() })).sort((a, b) => a.r - b.r || (a.l.key < b.l.key ? -1 : 1)).map((x) => x.l);
    for (let i = 0; i < order.length; i += PACKET_FINDINGS) {
      const chunk = order.slice(i, i + PACKET_FINDINGS);
      const its = chunk.map((l, j) => ({ id: 'F' + (j + 1), key: l.key, cell: l.cell, arm: l.arm, pass: l.pass, finding: l.finding.id }));
      const text = '=== Findings (' + chunk.length + ')\n\n' + chunk.map((l, j) => 'F' + (j + 1) + ': ' + l.finding.file + ' lines ' + l.finding.lines[0] + '-' + l.finding.lines[1] + '\n' + cut(stripArmFormatting(l.finding.claim), CLAIM_CHARS)).join('\n\n')
        + '\n\nCall submit_verdicts exactly once, with one entry for each of ' + its.map((x) => x.id).join(', ') + '.';
      packets.push({ id: reader + '/' + unit + '/' + (i / PACKET_FINDINGS + 1), unit, reader, prompt: [brief, material, text], items: its });
    }
  }
  return packets;
}

export const SUBMIT_VERDICTS: ToolSpec = {
  name: 'submit_verdicts',
  description: 'Submit your verdict on every finding in the packet. Call it exactly once.',
  parameters: { type: 'object', additionalProperties: false, required: ['verdicts'], properties: { verdicts: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'verdict', 'reason'],
    properties: { id: { type: 'string', description: 'The finding id, for example F1.' }, verdict: { type: 'string', enum: [...VERDICTS] }, reason: { type: 'string', description: 'One sentence.' } } } } } },
};

/** The verdict per finding id, or why the call is not accepted: every id once, no unknown id, a known verdict. */
export function validateVerdicts(args: Record<string, unknown>, ids: string[]): Map<string, MatchVerdict> | string {
  const list = Array.isArray(args.verdicts) ? (args.verdicts as Array<Record<string, unknown>>) : null;
  if (!list) return 'verdicts must be an array';
  const out = new Map<string, MatchVerdict>();
  for (const v of list) {
    const id = String(v?.id ?? '').trim();
    if (!ids.includes(id)) return JSON.stringify(id) + ' is not a finding in this packet';
    if (out.has(id)) return id + ' appears twice';
    if (!(VERDICTS as readonly string[]).includes(String(v?.verdict))) return id + ': verdict must be one of ' + VERDICTS.join(', ');
    out.set(id, v.verdict as MatchVerdict);
  }
  const missing = ids.filter((i) => !out.has(i));
  return missing.length ? 'no verdict for ' + missing.join(', ') : out;
}

/** One packet read: a fresh session with the submit tool only, asked once more when it ends unanswered or failed. */
export function readPacket(p: Packet, send: Send): Promise<LoopResult<Map<string, MatchVerdict>> & { attempts: number }> {
  const ids = p.items.map((i) => i.id);
  return withRetry(() => toolLoop(parseModel(p.reader), send, p.prompt, { tools: [], submit: SUBMIT_VERDICTS, budget: 0, handle: async () => 'no tools', validate: (a) => validateVerdicts(a, ids) }));
}

export const packetRows = (p: Packet, verdicts: Map<string, MatchVerdict>): JudgeRow[] => p.items.map((i) => ({ cell: i.cell, arm: i.arm, pass: i.pass, unit: p.unit, finding: i.finding, judge: p.reader, verdict: verdicts.get(i.id)! }));

const HOSTS: Record<string, (m: Model) => string> = { anthropic: () => 'https://api.anthropic.com/v1/messages', openai: () => 'https://api.openai.com/v1/responses', xai: () => 'https://api.x.ai/v1/responses', google: (m) => 'https://generativelanguage.googleapis.com/v1beta/models/' + m.model + ':generateContent' };
/** The ledger's worst-case reservation for a packet's first request, in dollars. */
export function worstFirstTurn(p: Packet): number {
  const m = parseModel(p.reader);
  return reservationUsd(priceRequest(HOSTS[m.provider]!(m), requestBody(m, p.prompt, [], [SUBMIT_VERDICTS], SUBMIT_VERDICTS.name, 'dry'))!);
}

export interface ReadRow { packet: string; reader: string; unit: string; items: number; outcome: string; attempts: number; usd: number | null; usage: unknown; note: string; prompt_sha256: string }

/** Reads packets through a proxy, appending verdict rows and read rows as each packet ends. */
export async function runPackets(packets: Packet[], o: { out: string; ledger: string; leaseUsd: number; runId: string; concurrency: number; tag: string }): Promise<{ usd: number; stopped: string | null; failed: number; cache_read_share: number | null; cache_read_share_first_10: number | null }> {
  const proxy = await startProxy({ dir: o.out, ledger: o.ledger, leaseUsd: o.leaseUsd, runId: o.runId, models: [...new Set(packets.map((p) => p.reader))] });
  let usd = 0, n = 0, done = 0, failed = 0, stopped: string | null = null;
  let inTok = 0, cacheTok = 0, in10 = 0, cache10 = 0, logged10 = false;
  const q = [...packets];
  try {
    await Promise.all(Array.from({ length: Math.min(o.concurrency, q.length) }, async () => {
      while (q.length && !stopped) {
        const p = q.shift()!;
        const key = o.tag + ':' + o.runId + ':' + p.id;
        const r = await metered(proxy, 's' + ++n, key, [p.reader], (send) => readPacket(p, send));
        usd += r.usd ?? 0;
        const s = r.value;
        if (s?.outcome === 'done') for (const row of packetRows(p, s.value!)) appendDurable(join(o.out, 'verdicts.jsonl'), JSON.stringify(row));
        else failed++;
        if (s?.usage) {
          inTok += s.usage.input; cacheTok += s.usage.cached;
          if (done < 10) { in10 += s.usage.input; cache10 += s.usage.cached; }
        }
        done++;
        const row: ReadRow = { packet: p.id, reader: p.reader, unit: p.unit, items: p.items.length, outcome: s?.outcome ?? 'failed', attempts: s?.attempts ?? 0, usd: r.usd, usage: s?.usage ?? null, note: (s?.note ?? '') + (r.error ? ' error: ' + r.error : ''), prompt_sha256: sha256(p.prompt.join('')) };
        appendDurable(join(o.out, 'reads.jsonl'), JSON.stringify(row));
        if (r.error || r.usd === null) stopped = 'stopped on ' + key + ': ' + (r.error ?? 'no meter reading');
        else if (s && s.outcome === 'failed' && /HTTP 40[23]/.test(s.note)) stopped = 'stopped on ' + key + ': ' + s.note;
        process.stderr.write(o.tag + ': ' + p.id + ': ' + row.outcome + ', $' + (r.usd ?? 0).toFixed(4) + ' (run $' + usd.toFixed(2) + ')\n');
        if (!logged10 && done >= 10 && in10 > 0) {
          logged10 = true;
          process.stderr.write(o.tag + ': first 10 calls cache-read share ' + ((cache10 / in10) * 100).toFixed(1) + '% (' + cache10 + '/' + in10 + ' input tokens)\n');
        }
      }
    }));
  } finally { await stopProxy(proxy); }
  const share = (c: number, i: number) => (i > 0 ? Math.round((c / i) * 10000) / 10000 : null);
  return { usd, stopped, failed, cache_read_share: share(cacheTok, inTok), cache_read_share_first_10: share(cache10, in10) };
}

export const cellModels = (cells: CellConfig[]) => new Map(cells.map((c) => [c.id, c.model]));

function main(argv: string[]): Promise<number> | number {
  const cmd = argv[0];
  const f = new Map<string, string[]>();
  for (let i = 1; i < argv.length; i += 2) f.set(argv[i]!, [...(f.get(argv[i]!) ?? []), argv[i + 1] ?? fail(argv[i] + ' needs a value')]);
  const one = (k: string) => f.get(k)?.[0] ?? fail('judge needs ' + k);
  if (cmd !== 'packets' && cmd !== 'run') fail('usage: judge.ts packets|run ... (see the file head)');
  const out = resolve(one('--out'));
  if (existsSync(out)) fail('--out ' + out + ' exists; give each run a new directory');
  mkdirSync(out, { recursive: true });
  if (cmd === 'packets') {
    const suitePath = one('--suite');
    const suite = loadSuite(suitePath);
    const sessions = (f.get('--sessions') ?? fail('judge needs --sessions')).flatMap((p) => readJsonl<SessionRecord>(p));
    const cells = JSON.parse(readFileSync(one('--cells'), 'utf8')) as CellConfig[];
    const models = cellModels(cells);
    const pickJudge = judgeForCells(cells, f.get('--judge-model')?.[0]);
    const packets = buildPackets(suite, dirname(resolve(suitePath)), judgeItems(suite, sessions), (l) => pickJudge(models.get(l.cell) ?? fail('no cell ' + l.cell + ' in --cells')), Number(f.get('--seed')?.[0] ?? 1));
    writeFileSync(join(out, 'packets.jsonl'), packets.map((p) => JSON.stringify(p)).join('\n') + (packets.length ? '\n' : ''));
    const worst = packets.reduce((s, p) => s + worstFirstTurn(p), 0);
    const readers = [...new Set(packets.map((p) => p.reader))].map((r) => r + ' ' + packets.filter((p) => p.reader === r).length).join(', ');
    console.log(packets.length + ' packets, ' + packets.reduce((s, p) => s + p.items.length, 0) + ' findings (' + readers + '); worst-case first turns $' + worst.toFixed(2) + ' in total. Nothing was sent.');
    return 0;
  }
  const packets = readJsonl<Packet>(one('--packets'));
  return runPackets(packets, { out, ledger: resolve(one('--ledger')), leaseUsd: Number(one('--lease-usd')), runId: one('--run-id'), concurrency: Number(f.get('--concurrency')?.[0] ?? 4), tag: 'judge' }).then((r) => {
    writeFileSync(join(out, 'run.json'), JSON.stringify({ version: 1, run_id: one('--run-id'), packets: packets.length, usd: r.usd, failed: r.failed, stopped: r.stopped, cache_read_share: r.cache_read_share, cache_read_share_first_10: r.cache_read_share_first_10, brief_sha256: sha256(readFileSync(BRIEF)), packets_sha256: sha256(readFileSync(one('--packets'))) }, null, 2) + '\n');
    console.log(packets.length + ' packets, $' + r.usd.toFixed(2) + ', ' + r.failed + ' without verdicts' + (r.stopped ? '; stopped: ' + r.stopped : ''));
    return r.stopped || r.failed ? 3 : 0;
  });
}

if (import.meta.main) {
  Promise.resolve().then(() => main(process.argv.slice(2))).then((c) => process.exit(c), (e) => {
    process.stderr.write('judge: ' + (e as Error).message + '\n');
    process.exit(e instanceof ScoreError ? 2 : 1);
  });
}
