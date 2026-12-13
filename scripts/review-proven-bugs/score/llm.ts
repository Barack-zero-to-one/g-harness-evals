// The model client the review-proven-bugs judge, judge-check panel and execution adjudicator share: one tool loop over
// Anthropic Messages, OpenAI Responses, xAI Responses and Gemini generateContent, every request through
// runner/proxy/metering-proxy.ts in lease mode. Reused, not forked: the Anthropic, OpenAI and xAI turn parser is
// scripts/review-bugs/tool-judge.ts's parseTurn and the Gemini request and parser are
// scripts/review-bugs/third-model-label.ts's body and parse. The proxy start and transports restate tool-judge.ts's and
// third-model-label.ts's (not exported there).
//
// Request settings (pinned):
// - Claude Opus 5.5: no temperature or thinking field, output_config.effort low, tool_choice auto, the submit tool
//   strict, max_tokens 8000, cache breakpoints on each prompt block (CREW.md "Opus 5.5 judge settings", internal-task).
// - GPT-6.3 Astra: Responses, store false, encrypted reasoning carried, reasoning effort low, strict function tools,
//   tool_choice auto, max_output_tokens 8000, a prompt_cache_key per fixed prefix.
// - Grok 4.7 (xAI, 4th panel family under R131/R138 HA217 B1): Responses, store false, encrypted reasoning carried,
//   reasoning effort low, function tools, tool_choice auto, max_output_tokens 8000, a prompt_cache_key per brief prefix
//   so requests sharing the fixed rubric land on the same cache server.
// - Gemini 4 Neon and Carbon: third-model-label.ts's body (thinking level medium, its output cap), tools as JSON Schema.
// A reply with no tool call is nudged twice, then the read is unanswered; a refusal or safety stop is a result, never
// retried on another model (R95).
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { body as geminiBody, parse as geminiParse, parseModel as geminiModel } from '../../review-bugs/third-model-label.ts';
import { parseTurn } from '../../review-bugs/tool-judge.ts';

export const MAX_OUTPUT_TOKENS = 8000;
export const EFFORT = 'low';
export const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

export type Provider = 'anthropic' | 'openai' | 'google' | 'xai';
export interface Model { id: string; provider: Provider; model: string }
export function parseModel(id: string): Model {
  const [provider, model] = id.split(':') as [string, string | undefined];
  if (!model || !['anthropic', 'openai', 'google', 'xai'].includes(provider)) throw new Error('a model is anthropic:<m>, openai:<m>, google:<m> or xai:<m>, not ' + JSON.stringify(id));
  return { id, provider: provider as Provider, model };
}
/** The model family, for the cross-family rules: particle-1 is its own family. */
export const family = (id: string) => (id.startsWith('particle') || id.includes('particle-1') ? 'particle' : id.split(':')[0]!);

export const ASTRA = 'openai:gpt-6.3-astra';
export const OPUS = 'anthropic:claude-opus-5-5';
export const NEON = 'google:gemini-4-neon';
export const CARBON = 'google:gemini-4-carbon';
export const GROK = 'xai:grok-4.7';
/** The other frontier family for a model under test: Opus 5.5 for GPT cells, Astra for the rest. The clean-PR
 *  adjudicator uses it, and the pilot's matching judge did. */
export const crossFamilyFor = (modelUnderTest: string) => (family(modelUnderTest) === 'openai' ? OPUS : ASTRA);
/** The default matching judge for a single cell model: Gemini 4 Neon when no Google model is under test (Wave 1's
 *  Opus/Sol/particle-1 cells), and GPT-6.3 Astra (R160) when the model under test is a Google model. */
export const judgeFor = (modelUnderTest: string) => (family(modelUnderTest) === 'google' ? ASTRA : NEON);

/** The blind cross-family matching judge across a run's cells. Wave 2 cells (Claude Opus 5.5 + Gemini 4 Neon, no OpenAI
 *  cell) default uniformly to openai:gpt-6.3-astra (ASTRA) so all arms share one blind judge per bug packet; Wave 1's
 *  frozen non-Google cells stay on google:gemini-4-neon (NEON). An explicit override is checked against every cell family. */
export function judgeForCells(cells: ReadonlyArray<{ model: string }>, override?: string): (modelUnderTest: string) => string {
  if (override) {
    const m = parseModel(override);
    const judgeFam = family(m.id);
    for (const c of cells) {
      if (family(c.model) === judgeFam) {
        throw new Error('judge ' + m.id + ' shares family ' + judgeFam + ' with cell model ' + c.model);
      }
    }
    return () => m.id;
  }
  const fams = new Set(cells.map((c) => family(c.model)));
  if (fams.has('google')) {
    if (!fams.has('openai')) return () => ASTRA;
    if (!fams.has('anthropic')) return () => OPUS;
    return crossFamilyFor;
  }
  return judgeFor;
}

export interface ToolSpec { name: string; description: string; parameters: Record<string, unknown> }
export interface Usage { input: number; cached: number; output: number }
export interface Call { id: string; name: string; args: Record<string, unknown> }
export type Send = (m: Model, body: Record<string, unknown>) => Promise<{ status: number; text: string }>;

/** One request body. prompt is the user message as blocks: a fixed prefix first, so a provider can cache it. */
export function requestBody(m: Model, prompt: string[], history: unknown[], tools: ToolSpec[], strict: string, cacheKey: string): Record<string, unknown> {
  if (m.provider === 'anthropic') {
    const msgs: any[] = [{ role: 'user', content: prompt.map((text, i) => ({ type: 'text', text, ...(i < prompt.length - 1 || !history.length ? { cache_control: { type: 'ephemeral' } } : {}) })) }, ...history.map((x) => structuredClone(x))];
    const last = msgs.at(-1);
    if (msgs.length > 1 && last.role === 'user' && Array.isArray(last.content) && last.content.length) last.content.at(-1).cache_control = { type: 'ephemeral' };
    return { model: m.model, max_tokens: MAX_OUTPUT_TOKENS, output_config: { effort: EFFORT }, messages: msgs,
      tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters, ...(t.name === strict ? { strict: true } : {}) })), tool_choice: { type: 'auto' } };
  }
  if (m.provider === 'openai' || m.provider === 'xai') return { model: m.model, input: [{ role: 'user', content: prompt.map((text) => ({ type: 'input_text', text })) }, ...history],
    tools: tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters, strict: true })), tool_choice: 'auto', store: false,
    include: ['reasoning.encrypted_content'], reasoning: { effort: EFFORT }, max_output_tokens: MAX_OUTPUT_TOKENS, prompt_cache_key: cacheKey };
  return geminiBody(geminiModel(m.id), prompt.join(''), history, tools);
}

interface Turn { calls: Call[]; text: string; stopped: string | null; usage: Usage; assistant: unknown[] }

export function parseReply(m: Model, b: any): Turn {
  if (m.provider === 'google') {
    const t = geminiParse(geminiModel(m.id), b);
    return { calls: t.calls, text: t.text, stopped: t.filtered ? 'filtered' : null, usage: t.usage, assistant: t.assistant };
  }
  const t = parseTurn(m.provider === 'xai' ? 'openai' : m.provider, b);
  const xaiReason = m.provider === 'xai' && typeof b?.usage?.output_tokens_details?.reasoning_tokens === 'number' && b?.usage?.total_tokens !== t.usage.input + t.usage.output
    ? b.usage.output_tokens_details.reasoning_tokens : 0;
  const text = m.provider === 'anthropic' ? (b?.content ?? []).filter((c: any) => c?.type === 'text').map((c: any) => c.text).join('') : '';
  return { calls: t.calls, text, stopped: t.refused ? 'refused' : t.filtered ? 'filtered' : null, usage: { input: t.usage.input, cached: t.usage.cached, output: t.usage.output + xaiReason },
    assistant: m.provider === 'anthropic' ? [{ role: 'assistant', content: t.assistant }] : (t.assistant as unknown[]) };
}

function toolResults(m: Model, outs: Array<{ call: Call; text: string }>): unknown[] {
  if (m.provider === 'anthropic') return [{ role: 'user', content: outs.map((o) => ({ type: 'tool_result', tool_use_id: o.call.id, content: o.text })) }];
  if (m.provider === 'openai' || m.provider === 'xai') return outs.map((o) => ({ type: 'function_call_output', call_id: o.call.id, output: o.text }));
  return [{ role: 'user', parts: outs.map((o) => ({ functionResponse: { name: o.call.name, ...(o.call.id.startsWith('c') ? {} : { id: o.call.id }), response: { result: o.text } } })) }];
}
const userText = (m: Model, text: string) => (m.provider === 'anthropic' ? { role: 'user', content: [{ type: 'text', text }] } : m.provider === 'openai' || m.provider === 'xai' ? { role: 'user', content: [{ type: 'input_text', text }] } : { role: 'user', parts: [{ text }] });

export interface LoopResult<T> {
  outcome: 'done' | 'unanswered' | 'refused' | 'filtered' | 'failed';
  value: T | null;
  turns: number;
  tool_calls: number;
  usage: Usage;
  calls: Array<{ name: string; args: unknown; result: string }>;
  note: string;
}

/**
 * A fresh session that ends when the submit tool's arguments pass validate. Other tools run through handle until
 * budget tool calls are spent; then only the submit tool is offered for 3 more turns.
 */
export async function toolLoop<T>(m: Model, send: Send, prompt: string[], o: { tools: ToolSpec[]; submit: ToolSpec; budget: number; handle: (name: string, args: Record<string, unknown>) => Promise<string>; validate: (args: Record<string, unknown>) => T | string }): Promise<LoopResult<T>> {
  const res: LoopResult<T> = { outcome: 'unanswered', value: null, turns: 0, tool_calls: 0, usage: { input: 0, cached: 0, output: 0 }, calls: [], note: '' };
  const history: unknown[] = [];
  const cacheKey = 'rpb-' + sha256(m.provider === 'xai' ? prompt[0]! : (prompt.slice(0, -1).join('') || prompt[0]!)).slice(0, 24);
  let nudges = 0, after = 0, rejectedSubmits = 0;
  for (;;) {
    if (res.tool_calls >= o.budget && after++ >= 3) { res.note = 'no accepted ' + o.submit.name + ' within 3 turns after the tool budget'; return res; }
    const tools = res.tool_calls >= o.budget ? [o.submit] : [...o.tools, o.submit];
    const r = await send(m, requestBody(m, prompt, history, tools, o.submit.name, cacheKey));
    res.turns++;
    if (r.status !== 200) {
      if (/cyber_policy/.test(r.text)) { res.outcome = 'refused'; res.note = 'cyber_policy'; return res; }
      res.outcome = 'failed'; res.note = 'HTTP ' + r.status + ': ' + r.text.slice(0, 300); return res;
    }
    let t: Turn;
    try { t = parseReply(m, JSON.parse(r.text)); } catch { res.outcome = 'failed'; res.note = 'the provider response is not JSON'; return res; }
    for (const k of Object.keys(res.usage) as Array<keyof Usage>) res.usage[k] += t.usage[k];
    if (t.stopped) { res.outcome = t.stopped as 'refused' | 'filtered'; res.note = t.stopped; return res; }
    history.push(...t.assistant);
    if (!t.calls.length) {
      if (nudges++ >= 2) { res.note = 'answered without ' + o.submit.name + ' three times'; return res; }
      history.push(userText(m, 'Call ' + o.submit.name + ' now, exactly once.'));
      continue;
    }
    const outs: Array<{ call: Call; text: string }> = [];
    for (const c of t.calls) {
      let text: string;
      if (c.name === o.submit.name) {
        const v = o.validate(c.args);
        if (typeof v !== 'string') { res.calls.push({ name: c.name, args: c.args, result: 'accepted' }); res.outcome = 'done'; res.value = v; return res; }
        text = 'Not accepted: ' + v + '. Call ' + o.submit.name + ' again.';
        if (++rejectedSubmits > 3) { res.calls.push({ name: c.name, args: c.args, result: text.slice(0, 2000) }); res.note = 'rejected ' + o.submit.name + ' four times: ' + v; return res; }
      } else if (res.tool_calls >= o.budget || !o.tools.some((x) => x.name === c.name)) text = 'That tool is not available now. Call ' + o.submit.name + '.';
      else { res.tool_calls++; text = await o.handle(c.name, c.args); }
      res.calls.push({ name: c.name, args: c.args, result: text.slice(0, 2000) });
      outs.push({ call: c, text });
    }
    history.push(...toolResults(m, outs));
  }
}

/** A loop asked once more in a fresh session when it ended unanswered or failed (CREW.md: a reply without the call is retried). */
export async function withRetry<T>(run: () => Promise<LoopResult<T>>): Promise<LoopResult<T> & { attempts: number }> {
  const first = await run();
  if (first.outcome !== 'unanswered' && first.outcome !== 'failed') return { ...first, attempts: 1 };
  const second = await run();
  return { ...second, attempts: 2, turns: first.turns + second.turns, tool_calls: first.tool_calls + second.tool_calls, calls: [...first.calls, ...second.calls],
    usage: { input: first.usage.input + second.usage.input, cached: first.usage.cached + second.usage.cached, output: first.usage.output + second.usage.output }, note: 'retried after: ' + first.note + (second.note ? '; ' + second.note : '') };
}

export function appendDurable(file: string, line: string): void {
  const fd = openSync(file, 'a');
  try { writeSync(fd, line + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
}

// ---- the metering proxy, lease mode ---------------------------------------------------------------------------------

const REPO_ROOT = join(import.meta.dir, '..', '..', '..');
export interface Proxy { base: string; token: string; child: ChildProcess }

export async function startProxy(o: { dir: string; ledger: string; leaseUsd: number; runId: string; models: string[] }): Promise<Proxy> {
  const token = randomBytes(24).toString('hex');
  const errFd = openSync(join(o.dir, 'proxy.stderr.log'), 'a');
  const child = spawn('bun', [join(REPO_ROOT, 'runner/proxy/metering-proxy.ts'), '--listen', '127.0.0.1:0', '--budget-ledger', o.ledger, '--lease-usd', String(o.leaseUsd), '--run-id', o.runId,
    '--allow-models', o.models.join(','), '--max-output-tokens', '16000', '--control-token', token, '--usage-log', join(o.dir, 'usage.ndjson'), '--refuse-hosted-tools'],
  { cwd: REPO_ROOT, env: process.env, stdio: ['ignore', 'ignore', 'pipe'] });
  const port = await new Promise<number>((done, fail) => {
    let buf = '';
    const timer = setTimeout(() => { child.kill('SIGTERM'); fail(new Error('the metering proxy did not start within 20 s; see ' + join(o.dir, 'proxy.stderr.log'))); }, 20_000);
    child.stderr!.on('data', (d: Buffer) => { writeSync(errFd, d); buf += d.toString('utf8'); const x = buf.match(/ on 127\.0\.0\.1:(\d+);/); if (x) { clearTimeout(timer); done(Number(x[1])); } });
    child.on('exit', () => { clearTimeout(timer); fail(new Error('the metering proxy exited; see ' + join(o.dir, 'proxy.stderr.log'))); });
  });
  return { base: 'http://127.0.0.1:' + port, token, child };
}

export const stopProxy = (p: Proxy) => new Promise<void>((done) => { p.child.once('exit', () => done()); p.child.kill('SIGTERM'); setTimeout(done, 5_000); });

const ROUTES: Record<Provider, (m: Model) => string> = { anthropic: () => '/anthropic/v1/messages', openai: () => '/openai/v1/responses', xai: () => '/xai/v1/responses', google: (m) => '/google/v1beta/models/' + m.model + ':generateContent' };
const HEADERS: Record<Provider, Record<string, string>> = { anthropic: { 'x-api-key': 'unauthenticated', 'anthropic-version': '2023-06-01' }, openai: { authorization: 'Bearer unauthenticated' }, xai: { authorization: 'Bearer unauthenticated' }, google: { 'x-goog-api-key': 'unauthenticated' } };

/** A transport through one bound proxy slot, retrying 429 and 5xx answers after 10 and 30 seconds. */
export function proxySend(p: Proxy, slot: string): Send {
  return async (m, body) => {
    let res = { status: 0, text: '' };
    for (const wait of [0, 10_000, 30_000]) {
      if (wait) await new Promise((r) => setTimeout(r, wait));
      const r = await fetch(p.base + '/' + slot + ROUTES[m.provider](m), { method: 'POST', headers: { 'content-type': 'application/json', ...HEADERS[m.provider] }, body: JSON.stringify(body), timeout: false } as RequestInit);
      res = { status: r.status, text: await r.text() };
      if (res.status !== 429 && res.status < 500) break;
    }
    return res;
  };
}

/** Runs one read in its own bound slot and meter key, and returns its charge from the proxy (null when it can't be read). */
export async function metered<T>(p: Proxy, slot: string, key: string, models: string[], read: (send: Send) => Promise<T>): Promise<{ value: T | null; error: string | null; usd: number | null }> {
  const ctl = (path: string, b: unknown) => fetch(p.base + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-proxy-control': p.token }, body: JSON.stringify(b) });
  const bound = await ctl('/__proxy/bind', { slot, key, models }).then((b) => b.ok, () => false);
  if (!bound) return { value: null, error: 'the proxy refused the bind for ' + key, usd: null };
  try {
    let value: T | null = null, error: string | null = null;
    try { value = await read(proxySend(p, slot)); } catch (e) { error = (e as Error).message; }
    let usd: number | null = null;
    try { const m = (await (await ctl('/__proxy/finalize', { key, timeout_ms: 60_000 })).json()) as { usd?: number }; usd = typeof m.usd === 'number' ? m.usd : null; } catch (e) { error = (error ? error + '; ' : '') + 'finalize failed: ' + (e as Error).message; }
    return { value, error, usd };
  } finally { await ctl('/__proxy/unbind', { slot }).catch(() => undefined); }
}
