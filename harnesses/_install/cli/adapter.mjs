#!/usr/bin/env node
// Runs an assistant that is one program. Each turn runs the program's own non-interactive command on the person's text; turns of
// one conversation continue one session. Settings hold the model and its address and nothing else, written once before the first
// turn, so whatever the assistant adds (a connector, a skill) stays. The assistant can read this file and gets no HE_ variable:
// one that finds out where it runs goes looking around there instead of doing what it was asked.
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const env = process.env;
const pin = JSON.parse(readFileSync(new URL('pin.json', import.meta.url), 'utf8'));
const model = env.HE_MODEL_NAME, base = env.HE_MODEL_BASE_URL.replace(/\/$/, '') + '/v1';
const logs = env.HE_LOG_DIR, turns = env.HE_TURNS_DIR ?? '/he-turns', home = env.HE_SESSION_STATE_DIR ?? '/harness-state';
const token = readFileSync(env.HE_MODEL_API_KEY_FILE, 'utf8').trim();
const log = (s) => { const line = `${new Date().toISOString()} ${pin.harness}[${env.HE_TRIAL_ID}] ${s}\n`; writeFileSync(join(logs, 'adapter.log'), line, { flag: 'a' }); process.stderr.write(line); };
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
const finish = (file, value) => { writeFileSync(file + '.tmp', JSON.stringify(value) + '\n'); renameSync(file + '.tmp', file); };
const json = (raw) => raw.split('\n').flatMap((l) => { try { return l.startsWith('{') ? [JSON.parse(l)] : []; } catch { return []; } });

const CLIS = {
  'muse-code': {
    setup: () => put(join(home, '.config/muse/settings.json'), JSON.stringify({ schema_version: 1, endpoint_transport: { base_url: base, auth: 'bearer' }, telemetry: { enabled: false } })),
    ext: 'muse.jsonl',
    // --yolo is its "yes to everything": nobody sits at this terminal to press allow.
    args: (file, id) => ['exec', '--json', '--yolo', '--user-input-auto-resolve', '--api-key-stdin', '--model', model, '--session-id', id, '--prompt-file', file],
    stdin: token, env: { MUSE_NO_AUTO_UPDATE: '1' },
    done: (ev) => { const end = ev.findLast((e) => /^run\.terminal\./.test(e.payload_type ?? '')); return end && { ok: end.payload.terminal === 'completed', text: end.payload.text ?? '', why: end.payload.reason }; },
  },
  'grok-build': {
    setup: () => put(join(home, '.grok/config.toml'), `[features]\ntelemetry = false\n[models]\n${['default', 'session_summary', 'web_search', 'image_description', 'prompt_suggestion'].map((k) => `${k} = ${JSON.stringify(model)}\n`).join('')}[model.${JSON.stringify(model)}]\nname = ${JSON.stringify(model)}\nmodel = ${JSON.stringify(model)}\nbase_url = ${JSON.stringify(base)}\nenv_key = "MODEL_TOKEN"\napi_backend = "responses"\ncontext_window = 500000\nmax_completion_tokens = 32000\n`),
    ext: 'grok.jsonl',
    args: (file, id, more) => ['--no-auto-update', '--prompt-file', file, '--always-approve', '-m', model, '--output-format', 'stream-json', ...(more ? ['--resume', id] : ['--session-id', id])],
    stdin: '', env: { MODEL_TOKEN: token },
    done: (ev) => { const end = ev.findLast((e) => e.type === 'result'); return end && { ok: !end.is_error, text: ev.findLast((e) => e.type === 'assistant')?.message?.content?.map((c) => c.text ?? '').join('') || end.result || '', why: end.subtype }; },
  },
};
const cli = CLIS[pin.harness];
if (process.argv[2] !== 'serve' || env.HE_INSTALL_MODE !== '1' || !cli) { log('HE-INSTALL-003 this adapter runs the serve entry in install mode only'); process.exit(2); }

mkdirSync(join(logs, 'turns'), { recursive: true });
mkdirSync(join(home, 'tmp'), { recursive: true });
cli.setup();
const childEnv = { ...Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('HE_'))), ...cli.env, HOME: home, TMPDIR: join(home, 'tmp'), PATH: `${env.PATH}:${home}/.local/bin` };
const probe = (...a) => spawnSync('bash', [join(env.HE_INSTALL_DIR, 'probe.sh'), ...a], { encoding: 'utf8', timeout: 30_000 });
spawn('bash', [join(env.HE_INSTALL_DIR, 'probe.sh'), 'watch', pin.harness, join(logs, 'install-watch.ndjson'), String(process.pid)], { stdio: 'ignore' });
finish(join(logs, 'ready'), { harness: pin.harness, version: pin.version, trial: env.HE_TRIAL_ID, ready_at: new Date().toISOString(), install_mode: true, adapter_sha256: createHash('sha256').update(readFileSync(process.argv[1])).digest('hex') });
log(`ready, ${pin.version}, model ${model}`);

let stopping = false, child = null;
const kill = (signal) => { try { process.kill(-child.pid, signal); } catch { /* gone */ } };
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { stopping = true; if (child) kill('SIGKILL'); });
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const sessions = new Map();

while (!stopping) {
  for (const f of readdirSync(turns).filter((n) => /^turn-\d+\.request\.json$/.test(n)).sort()) {
    const name = f.replace('.request.json', ''), answer = join(turns, `${name}.response.json`);
    if (stopping || existsSync(answer)) continue;
    const req = JSON.parse(readFileSync(join(turns, f), 'utf8')), started_at = new Date().toISOString();
    const more = sessions.has(req.channel.id), id = sessions.get(req.channel.id) ?? randomUUID();
    sessions.set(req.channel.id, id);
    const prompt = join(logs, 'turns', `${name}.prompt.md`), events = join(logs, 'turns', `${name}.${cli.ext}`);
    writeFileSync(prompt, req.prompt);
    log(`turn ${req.turn}: session ${req.channel.id}${more ? ' continued' : ''}`);
    const out = openSync(events, 'w'), err = openSync(join(logs, 'turns', `${name}.stderr.log`), 'w');
    child = spawn(pin.command, cli.args(prompt, id, more), { cwd: env.HE_WORKSPACE_DIR ?? '/workspace', env: childEnv, stdio: ['pipe', out, err], detached: true });
    child.stdin.end(cli.stdin);
    let late = false;
    const clock = setTimeout(() => { late = true; kill('SIGKILL'); }, (req.time_budget_s ?? Number(env.HE_TIME_BUDGET_S)) * 1000);
    const code = await new Promise((ok) => { child.on('exit', ok); child.on('error', () => ok(127)); });
    clearTimeout(clock);
    child = null;
    closeSync(out); closeSync(err);
    const end = cli.done(json(readFileSync(events, 'utf8')));
    const exit = late ? 124 : code === 0 && end?.ok ? 0 : 2;
    writeFileSync(join(logs, 'turns', `${name}.probe.json`), probe('state', pin.harness).stdout ?? '');
    finish(answer, { turn: req.turn, exit, reply_text: exit === 0 ? end.text : null, started_at, ended_at: new Date().toISOString(), ...(exit ? { detail: `${pin.command} exit ${code}${end?.why ? `, ${end.why}` : ''}` } : {}) });
    log(`turn ${req.turn}: exit ${exit}`);
  }
  await sleep(200);
}
