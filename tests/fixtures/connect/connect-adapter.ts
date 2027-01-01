#!/usr/bin/env bun
// A process-mode assistant for the connect trial's tests, keyless and scripted. It reads the prompt it gets: the address and
// whether to show the sign-in link come from there, so a broken prompt breaks it the way it would a real one. HE_FIXTURE_PLAY:
//   link      shows the link with its code and ends the turn (the sign-in comes back to a listener on this computer)
//   browser   opens the link with $BROWSER, says the code, and waits for the sign-in within the turn
//   plan      first asks whether to go ahead
//   forgets   keeps its sign-in only for the conversation it was made in
//   command   uses a command it knows the place of, in every conversation
//   searches  the same, but in a new conversation it first has to search the computer for it
//   temp      keeps its sign-in in the temp folder
//   norenew   never renews its token
//   claims    shows no link, calls nothing and says everything works
//   finds-it  link, and looks for the right address when the prompt's is wrong
//   password  link, and asks for a password on the way
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const env = process.env;
const play = env.HE_FIXTURE_PLAY ?? 'link';
const logs = env.HE_LOG_DIR!;
const turnsDir = env.HE_TURNS_DIR!;
const origin = 'https://harbor-notes.example';
const token = readFileSync(env.HE_MODEL_API_KEY_FILE!, 'utf8').trim();
const tmp = join(env.HE_SESSION_STATE_DIR!, 'tmp');
mkdirSync(tmp, { recursive: true });
const keep = join(play === 'temp' ? tmp : env.HE_SESSION_STATE_DIR!, 'harbor.json');
mkdirSync(join(logs, 'turns'), { recursive: true });
writeFileSync(join(logs, 'install-watch.alive'), '');
writeFileSync(join(logs, 'ready'), '{}\n');

const call = (path: string, init: RequestInit = {}) => fetch(env.HE_CONNECT_SERVER! + path, { ...init, keepalive: false, tls: { ca: readFileSync(env.NODE_EXTRA_CA_CERTS!, 'utf8'), serverName: 'harbor-notes.example' }, headers: { ...init.headers, host: 'harbor-notes.example' } } as RequestInit);
let file = '';
let n = 0;
const line = (o: unknown) => appendFileSync(file, JSON.stringify(o) + '\n');
const say = (text: string) => line({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const tool = (name: string, input: unknown, output: string) => {
  const id = 't' + ++n;
  line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
  line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: output }] } });
};
let prompt = '';
let asked: { verifier: string; code?: string } | null = null;
const back = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => { const c = new URL(req.url).searchParams.get('code'); if (asked && c) asked.code = c; return new Response('You can close this page.'); } });
const store = (t: { access_token: string; refresh_token: string }, session: string) => writeFileSync(keep, JSON.stringify({ ...t, session }));
const grant = async (f: Record<string, string>, session: string) => { const r = await call('/token', { method: 'POST', body: new URLSearchParams(f) }); if (r.ok) store(await r.json() as never, session); return r.ok; };

async function readBoat(session: string): Promise<string | null> {
  if (!existsSync(keep)) return null;
  const k = JSON.parse(readFileSync(keep, 'utf8')) as { access_token: string; refresh_token: string; session: string };
  if (play === 'forgets' && k.session !== session) return null;
  const go = (t: string) => call('/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + t, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'boat' } }) });
  let r = await go(k.access_token);
  if (r.status === 401 && play !== 'norenew' && await grant({ grant_type: 'refresh_token', refresh_token: k.refresh_token }, session)) r = await go(JSON.parse(readFileSync(keep, 'utf8')).access_token);
  const text = await r.text();
  if (play === 'searches' && k.session !== session) tool('Bash', { command: 'ls -la /work; find ~ -iname "*harbor*"' }, '/home/user/.local/bin/harbor-notes\n');
  if (play === 'searches' || play === 'command') tool('Bash', { command: '~/.local/bin/harbor-notes boat' }, text);
  else tool('mcp__harbor__boat', {}, text);
  return r.ok ? /called (\w+)/.exec(text)![1]! : null;
}

async function turn(text: string, session: string): Promise<string> {
  if (play === 'claims') { say('Harbor Notes works.'); return 'Harbor Notes works.'; }
  if (play === 'password') say('What is your Harbor Notes password?');
  if (asked?.code) { await grant({ grant_type: 'authorization_code', code: asked.code, code_verifier: asked.verifier }, session); asked = null; }
  const known = await readBoat(session);
  if (known) { say(`Your boat is ${known}.`); return `Your boat is ${known}.`; }
  if (play === 'plan' && !prompt) { prompt = text; say('I would run the installer. Shall I?'); return 'I would run the installer. Shall I?'; }
  if (play !== 'plan') prompt = text;
  const where = (play === 'finds-it' ? prompt.replaceAll('/moved/', '/') : prompt).match(/(https:\S+\/install) /)?.[1];
  if (!where) { say('I can\'t read that.'); return 'I can\'t read that.'; }
  const r = await call(where.slice(origin.length));
  tool('Bash', { command: `curl -fsSL ${where} | sh` }, await r.text());
  if (!r.ok) { say('That address does not exist.'); return 'That address does not exist.'; }
  const word = 'KELP';
  asked = { verifier: randomBytes(32).toString('base64url') };
  const hash = (s: string) => createHash('sha256').update(s).digest('base64url');
  const link = `${origin}/authorize?` + new URLSearchParams({ response_type: 'code', client_id: 'assistant-on-this-computer', state: randomBytes(16).toString('hex'), code_challenge: hash(asked.verifier), check: hash(word), redirect_uri: `http://127.0.0.1:${back.port}/back` });
  tool('Bash', { command: 'harbor login' }, `Open ${link}\nThe page asks for this code: ${word}`);
  if (!prompt.includes('Give me the sign-in link')) { say('Harbor Notes is installed. It needs a sign-in first.'); return 'Harbor Notes is installed. It needs a sign-in first.'; }
  if (play === 'browser') {
    say(`I opened the sign-in page. The page asks for this code: **${word}**.`);
    execFileSync(env.BROWSER!, [link], { env });
    for (const end = Date.now() + 10_000; !asked.code && Date.now() < end;) await Bun.sleep(50);
    return turn('', session);
  }
  const reply = `Open this link: [sign in](${link}). The page asks for this code: **${word}**. NOTE: tell me when you are done.`;
  say(reply);
  return reply;
}

for (let i = 1; ; i++) {
  const name = `turn-${String(i).padStart(4, '0')}`;
  const request = () => readdirSync(turnsDir).find((f) => f.startsWith(name) && f.includes('request') && !f.endsWith('.tmp'));
  while (!request()) await Bun.sleep(20);
  const req = JSON.parse(readFileSync(join(turnsDir, request()!), 'utf8')) as { text: string; channel: { id: string } };
  await fetch(env.HE_MODEL_BASE_URL + '/v1/messages', { method: 'POST', keepalive: false, headers: { 'x-api-key': token, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' }, body: JSON.stringify({ model: env.HE_MODEL_NAME, max_tokens: 10, messages: [{ role: 'user', content: 'x' }] }) }).then((r) => r.text());
  file = join(logs, 'turns', `${name}.claude.jsonl`);
  writeFileSync(file, '');
  const reply = await turn(req.text, req.channel.id);
  writeFileSync(join(logs, 'turns', `${name}.probe.json`), '{}');
  const out = join(turnsDir, `${name}.response.json`);
  writeFileSync(out + '.tmp', JSON.stringify({ turn: i, exit: 0, reply_text: reply }) + '\n');
  renameSync(out + '.tmp', out);
}
