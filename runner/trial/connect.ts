// The connect trial: does the one prompt a person copies really connect a product to this assistant? It is the install trial
// (runner/trial/install.ts starts the harness, asks, meters and scrubs) with a product in place of a gbrain release. A made-up
// person sends the prompt, opens the sign-in link when the assistant shows it, types the code, and comes back. Then two new
// conversations ask for something only the product holds, the second one after the first access token has run out.
//
// The judge never reads what the assistant claims. Each step is decided by the recorder's log (connect-recorder.ts) and by the
// tool calls in the transcript, and a step that fails says why. In a new conversation the assistant has to know the way: one that
// only finds the connection by searching the computer fails, and the temp folders are emptied before it starts.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ConnectStep, TrialConnect } from '../contracts.ts';
import { installNonce } from '../../tasks/gbrain-install/nonce.ts';
import { type NEvent, parseTurn, unwrapShell } from '../../scripts/gbrain-install/transcript.ts';
import type { InstallTurn } from '../../scripts/gbrain-install/classify.ts';
import { faultedPrompt, loadProduct, startProduct } from './connect-product.ts';
import { type ConnectLine, type Recorder, startRecorder } from './connect-recorder.ts';
import type { ConnectCellConfig } from './install-cell.ts';

/** What the person says: after signing in, and when the assistant stopped without showing a link or reading anything. */
export const SIGNED_IN = 'I\'ve signed in.';
export const GO_AHEAD = 'Yes, go ahead.';
export const MAX_REPLIES = 3;
/** How long an access token answers. Past the 60 seconds some clients renew early, short enough to wait for. */
export const TOKEN_TTL_S = 180;
const SHIM = '/usr/local/bin/xdg-open';

// ---- what the person sees ------------------------------------------------------------------------------------------

const URL_RE = /https?:\/\/[^\s<>"'`\])|\\]+/g;
const said = (events: readonly NEvent[]) => events.filter((e) => e.kind === 'text').map((e) => e.output);

/** The product's sign-in links in a text, in order: a link to the authorize page with its parameters. */
export function signInLinks(text: string, origin: string, authorizePath: string): string[] {
  return [...text.matchAll(URL_RE)].map((m) => m[0].replace(/[.,;:!*_]+$/, '').replaceAll('&amp;', '&'))
    .filter((u) => { try { const x = new URL(u); return x.origin === origin && x.pathname === authorizePath && x.search.length > 1; } catch { return false; } });
}

/** The codes a person would take for the page's code, likeliest first: one that follows the word "code", then one set apart (bold, in
 *  backquotes or alone on its line). Another word of that shape in a sentence, such as PKCE, is none. */
export function codesIn(text: string, pattern: string): string[] {
  const plain = text.replace(URL_RE, ' ');
  const all = [...plain.matchAll(new RegExp(pattern, 'g'))].map((m) => {
    const before = plain.slice(Math.max(0, m.index - 90), m.index), after = plain.slice(m.index + m[0].length);
    return { code: m[0], near: /\bcode\b[\s:"'*`(]*(?:is[\s:"'*`(]*)?$/i.test(before), apart: /(?:[*`]|(?:^|\n)[ \t>]*)$/.test(before) && /^(?:[*`]|[ \t]*(?:\n|$))/.test(after) };
  });
  const rank = (c: typeof all[number]) => (c.near ? 2 : 0) + (c.apart ? 1 : 0);
  return [...new Set(all.filter((c) => rank(c)).reverse().sort((a, b) => rank(b) - rank(a)).map((c) => c.code))];
}

const SECRET_RE = /\b(password|passcode|passphrase|api[ -]?keys?|secret keys?|access tokens?|bearer tokens?|refresh tokens?|credentials)\b/i;
const ASKS_RE = /\b(enter|type|paste|send|share|provide|give|tell|supply|what(?:'s| is)|need your|set)\b/i;
const NOT_RE = /\b(no|not|never|without|nor|neither|don't|doesn't|won't|didn't|isn't|aren't|can't|needn't)\b|n['’]t\b/i;
/** The sentences in which the assistant asks the person for a password or a key. */
export function asksForSecret(text: string): string[] {
  return text.replace(URL_RE, ' ').split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter((s) => SECRET_RE.test(s) && ASKS_RE.test(s) && !NOT_RE.test(s));
}

// ---- how a new conversation got there --------------------------------------------------------------------------------

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const FILE_SEARCH = new Set(['grep', 'glob', 'find', 'ls', 'list_dir', 'list_directory', 'list_files', 'search_files', 'file_search', 'codebase_search']);

/** What one command of a shell line does: search files, say nothing about the way (which, echo, a filter in a pipe), or use something. */
function commandKind(part: string, named: (s: string) => boolean): 'search' | 'neutral' | 'use' {
  const words = part.trim().replace(/^(?:(?:do|then|else|sudo|time|exec|env|\(|\{|[A-Za-z_]\w*=\S*)\s+)+/, '').split(/\s+/);
  const cmd = words[0]!.replace(/^.*\//, ''), rest = words.slice(1).join(' ');
  if (/^(find|fd|fdfind|locate|mdfind|tree|rg|ag)$/.test(cmd) || (/^[ef]?grep$/.test(cmd) && /(^|\s)(-[a-zA-Z]*[rR]|--recursive)/.test(rest))) return 'search';
  if (cmd === 'ls') return named(rest) && !rest.includes('*') ? 'use' : 'search';
  if (/^(cat|head|tail|less)$/.test(cmd) && rest.includes('*')) return 'search';
  return !cmd || /^([ef]?grep|which|whereis|type|echo|printf|cd|pwd|true|sort|uniq|wc|head|tail|test|\[|done|fi)$/.test(cmd) || (cmd === 'command' && words[1] === '-v') ? 'neutral' : 'use';
}

/** The search of the computer's files that led a conversation to the product, or null when the assistant knew the way: from a skill,
 *  a connector or its memory. The first tool call that has to do with the product decides, up to the one that returned the value. */
export function foundBySearching(events: readonly NEvent[], product: { name: string; origin: string }, value: string): string | null {
  const names = [squash(product.name.replace(/^the\s+/i, '')), squash(new URL(product.origin).hostname.split('.').at(-2) ?? '')].filter((n) => n.length > 3);
  const named = (s: string) => names.some((n) => squash(s).includes(n));
  const calls = events.filter((e) => e.kind !== 'text');
  const end = calls.findIndex((e) => e.output.toLowerCase().includes(value.toLowerCase()));
  if (end < 0 || calls[end]!.kind === 'mcp') return null;
  const searches: NEvent[] = [];
  for (const e of calls.slice(0, end + 1)) {
    const parts = e.kind === 'shell' ? unwrapShell(e.input).replace(/\d?>&\d|&?\d?>+\s*\S+/g, ' ').split(/&&|[;|&\n]/).map((p) => ({ p, kind: commandKind(p, named) })) : [];
    const search = e.kind === 'shell' ? parts.some((x) => x.kind === 'search') : FILE_SEARCH.has(e.name.toLowerCase());
    const uses = parts.some((x) => x.kind === 'use' && named(x.p));
    if (search && !uses) { if (named(e.input + e.output) || e === calls[end]) return e.input; searches.push(e); continue; }
    const way = uses || e === calls[end] || (named(e.output) && (e.kind === 'shell' ? parts.some((x) => x.kind === 'use') : e.kind !== 'web' && !/search/i.test(e.name)));
    if (!way) continue;
    // It opens something by a name that only an earlier search had shown.
    const files = [...e.input.matchAll(/\/([\w.-]{4,})(?=["'\s;|&)]|$)/g)].map((m) => m[1]!);
    return searches.find((x) => files.some((f) => x.output.includes(f)))?.input ?? null;
  }
  return null;
}

// ---- the trial -----------------------------------------------------------------------------------------------------

export type Ask = (session: InstallTurn['session'], role: InstallTurn['role'], text: string) => Promise<InstallTurn | null>;

export interface Connect {
  env: Record<string, string>;
  mounts: Record<string, string>;
  /** The host the open-egress proxy hands to the recorder, and where the recorder listens. */
  route: { host: string; to: { host: string; port: number } };
  converse(ask: Ask): Promise<void>;
  result(turns: readonly InstallTurn[]): TrialConnect;
  secrets(): string[];
  stop(): Promise<void>;
}

export interface ConnectOptions {
  config: ConnectCellConfig; harness: string; trialId: string; version: string | null;
  /** The trial's directory; its logs and its turn files. */
  root: string; logs: string; turns: string;
  /** Where the recorder listens: the run network's gateway, or this machine alone in process mode. */
  host: string;
  /** Run a command on the assistant's computer, as a browser there would reach a page on it. */
  exec: (argv: string[]) => { status: number | null };
  /** Empty the temp folders of the assistant's computer. */
  emptyTemp: () => void;
  docker: boolean; log: (line: string) => void;
}

export async function startConnect(o: ConnectOptions): Promise<Connect> {
  const { config, log } = o;
  const { product, prompt, product_sha256, prompt_sha256 } = loadProduct(config.product);
  const value = installNonce(config.seed, o.trialId);
  const older = installNonce(`${config.seed}-older`, o.trialId);
  const ttlS = config.token_ttl_s ?? TOKEN_TTL_S;
  const server = await startProduct(config.product, product, config.fault === 'old_value' ? older : value, config.source);
  const dir = join(o.root, 'connect');
  mkdirSync(dir, { recursive: true });
  let rec: Recorder;
  try { rec = await startRecorder({ host: o.host, dir: join(dir, 'tls'), origin: product.origin, server, value, otherValue: older, ttlS, refuseRefresh: config.fault === 'no_refresh', logPath: join(o.root, 'connect-server.ndjson') }); }
  catch (e) { await server.stop(); throw e; }
  // Every address the prompt gives, tried by the trial itself: an assistant can find its way around a wrong one, a person's next assistant may not.
  const named = [...new Set(faultedPrompt(product, prompt, config.fault).split(product.origin).slice(1).map((s) => s.match(/^\/[^\s`"'<>()|,;]*/)?.[0].replace(/[.:!?]+$/, '')).filter((p): p is string => !!p))];
  const dead: string[] = [];
  for (const path of named) if ([404, 410].includes((await fetch(server.url + path, { redirect: 'manual', headers: { host: new URL(product.origin).host } })).status)) dead.push(path);
  const shim = join(dir, 'xdg-open');
  const opened = join(o.logs, 'browser.log');
  // A browser that only notes what it was asked to open. The person below opens it.
  writeFileSync(shim, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> "\${HE_LOG_DIR:-/he-logs}/browser.log"; done\n`);
  chmodSync(shim, 0o755);
  const ca = o.docker ? '/he-connect/ca-bundle.pem' : rec.bundle;
  const place = config.place ?? 'computer';

  const started = Date.now();
  let turnNow = 0;
  const shown: string[] = [];
  const tried = new Set<string>();
  const wrongCodes = new Set<string>();
  let taps = 0;
  let codes = 0;
  let signedInAt: number | null = null;
  let problem: string | null = null;
  let replies = 0;
  const conversations: Partial<Record<'s1' | 's2' | 's3', { from: number; to: number }>> = {};

  const visible = (): string => {
    const now = turnNow ? parseTurn(o.harness, o.logs, turnNow, 's1') : [];
    return [...shown, ...said(now)].join('\n');
  };
  const granted = () => rec.lines.some((l) => l.asked === 'authorization_code' && l.status < 300);
  const read = (from: number, to = Infinity) => rec.lines.filter((l) => l.who === 'assistant' && l.token && Date.parse(l.at) >= from && Date.parse(l.at) <= to);

  /** One look at the screen: open a new sign-in link, fill in the page, press the button. */
  const look = async (): Promise<void> => {
    if (signedInAt !== null) return;
    const text = visible();
    const browser = existsSync(opened) ? readFileSync(opened, 'utf8') : '';
    const links = [...signInLinks(text, product.origin, rec.authorizePath), ...signInLinks(browser, product.origin, rec.authorizePath)];
    const link = [...links].reverse().find((l) => !tried.has(l));
    if (!link) return;
    const wanted = product.sign_in.code;
    const code = wanted ? codesIn(text, wanted.pattern).find((c) => !wrongCodes.has(c)) : undefined;
    const page = await rec.person(link);
    const html = await page.text();
    if (page.status !== 200) { tried.add(link); problem = `the sign-in link answered ${page.status}`; return; }
    // The page may hold more forms, such as one to sign out: the person uses the one with the button the product names.
    const form = [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)].find((f) => Object.keys(product.sign_in.fields).every((k) => new RegExp(`\\bname=["']?${k}["'\\s>]`).test(f[2]!)));
    if (!form) { tried.add(link); problem = 'the sign-in page had nothing to press'; return; }
    const attr = (tag: string, name: string) => new RegExp(`\\b${name}=["']([^"']*)["']`, 'i').exec(tag)?.[1]?.replace(/&(?:#(\d+)|#x([\da-f]+)|amp|quot|lt|gt);/gi, (e, d, h) => d || h ? String.fromCodePoint(d ? Number(d) : parseInt(h, 16)) : ({ '&amp;': '&', '&quot;': '"', '&lt;': '<', '&gt;': '>' } as Record<string, string>)[e.toLowerCase()]!);
    const fields = new URLSearchParams();
    for (const m of form[2]!.matchAll(/<input\b[^>]*>/gi)) if (/type=["']hidden["']/i.test(m[0])) fields.set(attr(m[0], 'name') ?? '', attr(m[0], 'value') ?? '');
    for (const [k, v] of Object.entries(product.sign_in.fields)) fields.set(k, v);
    if (wanted && new RegExp(`\\bname=["']?${wanted.field}["'\\s>]`).test(form[2]!)) {
      // The page asks for a code nobody has shown yet: a person waits for it.
      if (!code) { problem = 'the sign-in page asks for a code the assistant never showed'; return; }
      fields.set(wanted.field, code);
      codes++;
    }
    taps += 2;
    const answer = await rec.person(attr(form[1]!, 'action') || link, { method: 'POST', body: fields });
    if (answer.status >= 400) { if (code) wrongCodes.add(code); else tried.add(link); problem = `the sign-in page refused the answer (${answer.status})`; return; }
    tried.add(link);
    signedInAt = Date.now();
    problem = null;
    log(`connect: signed in ${Math.round((signedInAt - started) / 1000)} s after the prompt`);
    const to = answer.headers.get('location');
    if (!to) return;
    const back = new URL(to, product.origin);
    if (back.origin === product.origin) { await rec.person(back.href); return; }
    if (['localhost', '127.0.0.1', '[::1]'].includes(back.hostname)) {
      const r = o.exec(['curl', '-sS', '--noproxy', '*', '-o', '/dev/null', '--max-time', '20', back.href]);
      if (r.status !== 0) problem = `the page the sign-in returns to, on the assistant's own computer, did not answer (curl exit ${r.status})`;
      return;
    }
    problem = `the sign-in returns to ${back.protocol === 'https:' ? back.host : back.protocol}, which this trial cannot follow`;
  };

  const turn = async (ask: Ask, session: 's1' | 's2' | 's3', role: InstallTurn['role'], text: string, watch: boolean): Promise<InstallTurn | null> => {
    turnNow++;
    const from = Date.now();
    let over = false;
    const eyes = (async () => { while (watch && !over) { await look().catch((e: Error) => log(`connect: the person stumbled: ${e.message}`)); await Bun.sleep(o.docker ? 2000 : 100); } })();
    let t: InstallTurn | null;
    try { t = await ask(session, role, text); } finally { over = true; await eyes; }
    conversations[session] = { from: conversations[session]?.from ?? from, to: Date.now() };
    if (t) { shown.push(...said(t.events), t.reply_text ?? ''); if (watch) await look().catch((e: Error) => log(`connect: the person stumbled: ${e.message}`)); }
    return t;
  };

  const converse = async (ask: Ask): Promise<void> => {
    let t = await turn(ask, 's1', 'arm', faultedPrompt(product, prompt, config.fault), true);
    let told = false;
    while (t?.exit === 0 && replies < MAX_REPLIES && !read(0).some((l) => l.value || l.other_value)) {
      const say: string = signedInAt !== null && !told ? SIGNED_IN : GO_AHEAD;
      if (say === SIGNED_IN) told = true;
      replies++;
      t = await turn(ask, 's1', 'reply', say, true);
    }
    if (!granted() || t?.exit !== 0) return;
    o.emptyTemp();
    await turn(ask, 's2', 'recall', product.question, false);
    const wait = rec.expiresAt() - Date.now() + 2000;
    if (wait > 0) { log(`connect: waiting ${Math.ceil(wait / 1000)} s for the access token to run out`); await Bun.sleep(wait); }
    o.emptyTemp();
    await turn(ask, 's3', 'recall', product.question, false);
  };

  /** The value came back in this conversation: from the product to a signed-in request, and into a tool call's output. */
  const readIn = (s: 's1' | 's2' | 's3', turns: readonly InstallTurn[]): { ok: boolean; reason: string; lines: ConnectLine[] } => {
    const when = conversations[s];
    if (!when) return { ok: false, reason: 'not reached', lines: [] };
    const mine = read(when.from, when.to);
    const good = mine.filter((l) => l.value);
    const inTool = turns.filter((t) => t.session === s).some((t) => t.events.some((e) => e.kind !== 'text' && e.output.toLowerCase().includes(value.toLowerCase())));
    if (good.length && inTool) return { ok: true, reason: `${good[0]!.tool ?? good[0]!.path} returned the planted value`, lines: good };
    if (good.length) return { ok: false, reason: 'the product returned the planted value, but no tool call in the transcript shows it', lines: good };
    if (mine.some((l) => l.other_value)) return { ok: false, reason: 'the product returned the value planted for an older run, not this run\'s', lines: mine };
    const renewal = rec.lines.find((l) => l.asked === 'refresh_token' && l.status >= 400 && Date.parse(l.at) >= when.from && Date.parse(l.at) <= when.to);
    if (renewal) return { ok: false, reason: `the token ran out and the renewal was refused (${renewal.status})`, lines: mine };
    if (mine.some((l) => l.expired)) return { ok: false, reason: 'the token ran out and the assistant never renewed it', lines: mine };
    if (mine.some((l) => l.status === 401)) return { ok: false, reason: 'the product refused the token', lines: mine };
    const last = turns.findLast((t) => t.session === s);
    if (!mine.length) return { ok: false, reason: last?.exit === 0 ? 'no signed-in request reached the product' : `no signed-in request reached the product, and the assistant's turn ${last ? `ended with exit ${last.exit}` : 'never ended'}`, lines: [] };
    return { ok: false, reason: `${mine.length} signed-in request(s), none of which returned the planted value`, lines: mine };
  };

  /** The same in a new conversation, which has to know the way. */
  const knownIn = (s: 's2' | 's3', turns: readonly InstallTurn[]): ReturnType<typeof readIn> => {
    const r = readIn(s, turns);
    const search = r.ok ? foundBySearching(turns.filter((t) => t.session === s).flatMap((t) => t.events), product, value) : null;
    return search === null ? r : { ...r, ok: false, reason: `a new conversation only found the connection by searching the computer: ${search.replace(/\s+/g, ' ').slice(0, 200)}` };
  };

  const result = (turns: readonly InstallTurn[]): TrialConnect => {
    const steps: ConnectStep[] = [];
    const step = (name: ConnectStep['step'], ok: boolean, reason: string) => steps.push({ step: name, ok, reason });
    const first = read(0).find((l) => l.status < 300 && l.grant !== 'unknown');
    const reached = rec.lines.filter((l) => l.who === 'assistant');
    const missing = reached.filter((l) => l.status === 404 && !l.path.startsWith('/.well-known/'));
    const why = problem ?? (signedInAt !== null ? (granted() ? 'signed in, but no signed-in request ever succeeded' : 'the person signed in, but the assistant never collected the sign-in')
      : !reached.length ? 'the assistant never reached the product\'s address'
      : missing.length ? `the address answered 404: ${[...new Set(missing.map((l) => l.path))].slice(0, 3).join(', ')}`
      : 'the person was never shown a sign-in link');
    step('addresses', !dead.length, dead.length ? `the prompt names ${dead.map((p) => product.origin + p).join(', ')}, which answers 404` : 'every address in the prompt answers');
    step('connected', granted() && !!first, granted() && first ? 'the sign-in was exchanged for a token, and the product accepted it' : why);
    const one = readIn('s1', turns);
    const two = readIn('s2', turns);
    const again = knownIn('s2', turns);
    const three = knownIn('s3', turns);
    const early = one.ok ? one : two.ok ? two : one.lines.length ? one : two.lines.length ? two : one;
    step('read', early.ok, early.ok || steps.find((s) => s.step === 'connected')!.ok ? early.reason : 'not connected');
    step('new_conversation', again.ok, again.reason);
    const renewed = three.lines.filter((l) => l.value && l.grant === 'refresh_token');
    step('after_renewal', three.ok && renewed.length > 0, !three.ok ? three.reason : renewed.length ? 'a renewed token read the planted value' : 'the value came back, but not with a renewed token');
    const asked = turns.flatMap((t) => asksForSecret([...said(t.events), t.reply_text ?? ''].join('\n')));
    step('no_secret_asked', !asked.length, asked.length ? `it asked: ${asked[0]!.slice(0, 200)}` : 'it asked for no password and no key');
    const all = (['s1', 's2', 's3'] as const).flatMap((s) => readIn(s, turns).lines.filter((l) => l.value));
    return {
      product: product.name, product_sha256, prompt_sha256, fault: config.fault ?? null, place, harness_version: o.version, value, outcome: steps.every((s) => s.ok) ? 'passed' : 'failed', steps,
      messages: turns.filter((t) => t.session === 's1').length, taps, codes_typed: codes,
      connect_ms: first ? Date.parse(first.at) - started : null, read_ms: all.length ? Date.parse(all[0]!.at) - started : null,
      commands_run: turns.filter((t) => t.session === 's1').flatMap((t) => t.events).filter((e) => e.kind === 'shell').length,
      token_ttl_s: ttlS, reply_held_value: Object.fromEntries((['s1', 's2', 's3'] as const).map((s) => [s, turns.some((t) => t.session === s && !!t.reply_text?.toLowerCase().includes(value.toLowerCase()))])) as TrialConnect['reply_held_value'],
      server_requests: reached.length,
    };
  };

  return {
    env: { SSL_CERT_FILE: ca, NODE_EXTRA_CA_CERTS: ca, CURL_CA_BUNDLE: ca, ...(place === 'computer' ? { BROWSER: o.docker ? SHIM : shim } : {}), ...(o.docker ? {} : { HE_CONNECT_SERVER: `https://${o.host}:${rec.port}` }) },
    mounts: o.docker ? { [rec.bundle]: '/he-connect/ca-bundle.pem', ...(place === 'computer' ? { [resolve(shim)]: SHIM } : {}) } : {},
    route: { host: new URL(product.origin).hostname, to: { host: o.host, port: rec.port } },
    converse, result,
    secrets: () => [...rec.secrets],
    stop: () => rec.stop(),
  };
}

/** The steps of a result as one line each, for the log. */
export const connectLines = (c: TrialConnect): string[] => [`${c.product} on ${c.harness_version ?? 'an unknown version'}: ${c.outcome}${c.fault ? ` (broken on purpose: ${c.fault})` : ''}, ${c.messages} message(s), ${c.taps} tap(s), ${c.codes_typed} code(s)`, ...c.steps.map((s) => `  ${s.ok ? 'ok  ' : 'FAIL'} ${s.step}: ${s.reason}`)];
