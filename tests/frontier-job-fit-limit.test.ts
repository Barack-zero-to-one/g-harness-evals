// The $40 limit of docs/benchmarks/2026-12-frontier-job-fit holds for the whole study, however often it is started, and each block keeps
// to its own limit. The controller, the ledgers and the metering proxies are the real ones; only the harnesses and the model are
// stand-ins, and every worker spends until it is refused, unless a case says otherwise. JOB_FIT_TREE=<another checkout> runs the same cases on that checkout.
import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readLedgerRunSpend } from '../runner/ledger/budget-ledger.ts';
import { CAP_USD, MACHINES_USD } from '../scripts/frontier-job-fit/cost.ts';
import { BLOCKS, MODELS, NAMES, REPO, STUDY, type ModelName } from '../scripts/frontier-job-fit/plan.ts';
import { limitUsd, PAID_LOCK, spentUsd, type Costs, type Run, type Started, type State, type UsageLine } from '../scripts/frontier-job-fit/run.ts';

const TREE = resolve(process.env.JOB_FIT_TREE ?? join(import.meta.dir, '..')), WORKER = join(import.meta.dir, 'fixtures/frontier-job-fit/worker.ts');
const COSTS = (JSON.parse(readFileSync(join(REPO, STUDY, 'cost.json'), 'utf8')) as { blocks: Costs }).blocks;

/** The most a block can have cost: every request at its real cost, or at its reservation when no token count came back. Read from the
 *  ledger's rows, so it does not depend on how the runner or the proxy counts. */
function mostUsd(dir: string): number {
  const db = new Database(join(dir, 'ledger.sqlite'), { readonly: true });
  try {
    db.exec('PRAGMA busy_timeout = 10000');
    return (db.query('SELECT COALESCE(SUM(CASE WHEN actual_usd > 0 THEN actual_usd ELSE reserved_usd END), 0) AS usd FROM entries').get() as { usd: number }).usd;
  } finally { db.close(); }
}

/** only: the blocks that run. share and away: how many requests each of a worker's three loops sends at most, and how many of these, the
 *  first ones, are turned away without a token count. */
function study({ only = 'shared-medium', share = 1e6, away = 0 } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'limit-')), bin = join(root, 'bin'), marks = join(root, 'marks');
  for (const d of [bin, marks]) mkdirSync(d);
  for (const tool of ['bun', 'bash', 'docker']) { writeFileSync(join(bin, tool), `#!/bin/sh\nexec "${process.execPath}" "${WORKER}" "${TREE}" "${marks}" ${share} ${away} "$@"\n`); chmodSync(join(bin, tool), 0o755); }
  const folders = ['one', 'two'].map((n) => join(root, n));
  const lock = join(root, 'lock'), runner = join(TREE, 'scripts/frontier-job-fit/run.ts');
  const start = (folder: string, ...more: string[]) => Bun.spawn([process.execPath, runner, '--out', folder, '--fake', '--only', only, '--lock', lock, ...more],
    { env: { PATH: bin, HOME: root }, stdout: 'ignore', stderr: 'pipe' });
  const blocksOf = (folder: string) => (existsSync(join(folder, 'blocks.json')) ? (JSON.parse(readFileSync(join(folder, 'blocks.json'), 'utf8')) as State).blocks : []);
  // A worker's ledger can be locked for a moment. Only that read is repeated, until the caller's time is up; it never counts as zero.
  const read = async (path: string, end: number) => {
    for (;;) {
      try { return [...readLedgerRunSpend(path).values()].reduce((x, y) => x + y, 0); } catch (e) { if ((e as { code?: string }).code !== 'SQLITE_BUSY' || Date.now() > end) throw e; }
      await Bun.sleep(25);
    }
  };
  const ledgers = (end: number) => Promise.all(folders.flatMap((f) => (existsSync(f) ? readdirSync(f, { withFileTypes: true }).filter((e) => e.isDirectory()) : []).map(async (e) => ({ block: `${f === folders[0] ? 'one' : 'two'}/${e.name}`,
    usd: await read(join(f, e.name, 'ledger.sqlite'), end) }))));
  const sum = (all: Array<{ usd: number }>) => all.reduce((n, l) => n + l.usd, 0);
  return {
    one: folders[0]!, two: folders[1]!, lock, start,
    /** The command of a paid run, with this HOME. It can pay for nothing: git, bun, bash and docker are stand-ins, and it gets no key. */
    paid(folder: string, home: string, ...more: string[]) {
      const git = join(bin, 'git'), commit = 'a'.repeat(40);
      if (!existsSync(git)) { writeFileSync(git, `#!/bin/sh\ncase "$1" in rev-parse) echo ${commit} ;; branch) echo '  origin/approved' ;; esac\n`); chmodSync(git, 0o755); }
      mkdirSync(join(root, home), { recursive: true });
      return Bun.spawn([process.execPath, runner, '--out', folder, '--commit', commit, ...more], { env: { PATH: bin, HOME: join(root, home) }, stdout: 'ignore', stderr: 'pipe' });
    },
    drive(home: string) { mkdirSync(join(root, home, '.capy', 'drive'), { recursive: true }); },
    /** Creates the study for its first folder. A checkout from before that step created it at the first start. */
    async create() { if (readFileSync(runner, 'utf8').includes("'--create'")) expect(await start(folders[0]!, '--create').exited).toBe(0); },
    /** Starts again in the folder until a start runs no further block. */
    async rest(folder: string) { for (let n = -1; n < blocksOf(folder).length;) { n = blocksOf(folder).length; await start(folder).exited; } },
    /** The most each block can have cost, its limit, and how many of its requests were turned away. */
    async blocks(folder: string) {
      return blocksOf(folder).map(({ block, ended_at }) => {
        const log = join(folder, block, 'proxy-usage.ndjson'), lines = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { status?: number }) : [];
        return { block, ended: !!ended_at, usd: mostUsd(join(folder, block)), away: lines.filter((l) => l.status === 429).length, limit: limitUsd(BLOCKS.find((b) => b.name === block)!, COSTS) };
      });
    },
    /** Waits until a worker has spent this much. */
    async until(usd: number) { const end = Date.now() + 60_000; while (sum(await ledgers(end)) < usd) { if (Date.now() > end) throw new Error('no worker started spending'); await Bun.sleep(25); } },
    /** Waits for every controller and every worker, also those left over, then adds up what the providers would have been paid. */
    async total(name: string, controllers: Array<ReturnType<typeof start>>) {
      const exits = await Promise.all(controllers.map((c) => c.exited));
      for (let i = 0; i < 2400 && readdirSync(marks).length; i++) await Bun.sleep(25);
      if (readdirSync(marks).length) throw new Error('a worker never ended');
      const all = await ledgers(Date.now() + 60_000), total = sum(all) + MACHINES_USD;
      const said = folders.filter((f) => existsSync(join(f, 'blocks.json'))).map((f) => spentUsd(JSON.parse(readFileSync(join(f, 'blocks.json'), 'utf8')) as State));
      console.log(`${name}\n${all.filter((l) => l.usd).map((l) => `  $${l.usd.toFixed(4)}  ${l.block}`).join('\n')}\n  $${MACHINES_USD.toFixed(4)}  machine\n  $${total.toFixed(4)}  in all; the study's own record says ${said.map((x) => `$${x.toFixed(4)}`).join(' and ')}; controllers ended with ${exits.join(', ')}`);
      return { total, said, blocks: all.filter((l) => l.usd).map((l) => l.usd), refused: exits.filter((x) => x === 1).length };
    },
  };
}

const created = async (o: Parameters<typeof study>[0] = {}) => { const s = study(o); await s.create(); return s; };

describe('the whole study stays at or under $40 when each worker spends all it may', () => {
  /** The study is over: at most $40, and the workers did spend. */
  const holds = ({ total, said }: { total: number; said: number[] }) => {
    expect(total).toBeLessThanOrEqual(CAP_USD);
    expect(total).toBeGreaterThan(25);
    expect(Math.max(...said)).toBeGreaterThanOrEqual(total - 1e-6);
  };
  test('two controllers started at the same moment in one folder', async () => {
    const s = await created(), both = [s.start(s.one), s.start(s.one)], exits = await Promise.all(both.map((c) => c.exited));
    await s.rest(s.one);
    holds(await s.total('same moment, one folder', both));
    expect(exits.filter((x) => x === 1).length).toBe(1);
  }, 240_000);
  test('two controllers started at the same moment in two folders', async () => {
    const s = await created(), both = [s.start(s.one), s.start(s.two)];
    await Promise.all(both.map((c) => c.exited));
    await s.rest(s.one);
    const r = await s.total('same moment, two folders', both);
    holds(r);
    expect(r.refused).toBe(1);
  }, 240_000);
  test('a second controller started while the first one\'s worker is spending', async () => {
    const s = await created(), a = s.start(s.one);
    await s.until(2);
    const b = s.start(s.one);
    await b.exited; await a.exited;
    await s.rest(s.one);
    const r = await s.total('second start during a block', [a, b]);
    holds(r);
    expect(r.refused).toBe(1);
  }, 240_000);
  test('the controller killed while its worker is spending, then started again', async () => {
    const s = await created(), a = s.start(s.one);
    await s.until(2);
    a.kill(9); await a.exited;
    await s.rest(s.one);
    const r = await s.total('killed and started again', []);
    holds(r);
    // The first worker spent until its lease was closed, then the next blocks ran.
    expect(r.blocks.length).toBeGreaterThan(1);
    expect(r.blocks[0]).toBeGreaterThan(2);
  }, 240_000);
  test('the controller killed while its worker is spending, then started in another folder', async () => {
    const s = await created(), a = s.start(s.one);
    await s.until(2);
    a.kill(9); await a.exited;
    const r = await s.total('killed and started in another folder', [s.start(s.two)]);
    expect(r.refused).toBe(1);
    expect(r.blocks.length).toBe(1);
    expect(r.total).toBeLessThanOrEqual(CAP_USD);
  }, 240_000);
  test('the lock file deleted while a worker is spending, then a start in another folder', async () => {
    const s = await created(), a = s.start(s.one);
    await s.until(2);
    rmSync(s.lock);
    const r = await s.total('lock file deleted, then another folder', [a, s.start(s.two)]);
    expect(r.refused).toBe(1);
    expect(r.blocks.length).toBe(1);
    expect(r.total).toBeLessThanOrEqual(CAP_USD);
  }, 240_000);
  // These use the real place of the paid lock file, so they step aside when a study is there and remove only their own file.
  const own = async (s: ReturnType<typeof study>, act: () => Promise<void>) => {
    try { await act(); } finally {
      if (existsSync(PAID_LOCK)) {
        const db = new Database(PAID_LOCK, { readonly: true }), mine = (db.query('SELECT out FROM study').get() as { out: string }).out === s.one;
        db.close();
        if (mine) rmSync(PAID_LOCK);
      }
    }
  };
  test.skipIf(existsSync(PAID_LOCK))('a paid study, then another one in another folder with another HOME', async () => {
    const s = study();
    await own(s, async () => {
      expect(await s.paid(s.one, 'home-a', '--create').exited).toBe(0);
      const a = s.paid(s.one, 'home-a');
      await a.exited;
      const again = await s.paid(s.two, 'home-b', '--create').exited;
      const r = await s.total('paid commands, another HOME', [a, s.paid(s.two, 'home-b')]);
      expect([again, r.refused, r.blocks.length]).toEqual([1, 1, 1]);
      expect(r.total).toBeLessThanOrEqual(CAP_USD);
    });
  }, 240_000);
  test.skipIf(existsSync(PAID_LOCK))('a paid start on a machine with a Capy drive is refused before the first assistant block', async () => {
    const s = study({ share: 1 });
    await own(s, async () => {
      expect(await s.paid(s.one, 'home-a', '--create').exited).toBe(0);
      s.drive('home-a');
      const p = s.paid(s.one, 'home-a'), r = await s.total('a machine with a Capy drive', [p]);
      expect(r.blocks).toEqual([]);
      expect(r.refused).toBe(1);
      expect(await new Response(p.stderr).text()).toContain('this machine has a Capy drive');
      expect(await s.blocks(s.one)).toEqual([]);
    });
  }, 240_000);
});

describe('one block at a time, each with its own limit', () => {
  test('one start runs one block and exits', async () => {
    const s = await created({ share: 1 });
    expect(await s.start(s.one).exited).toBe(0);
    expect((await s.blocks(s.one)).map((b) => [b.block, b.ended])).toEqual([[BLOCKS.filter((b) => b.name.includes('shared-medium'))[0]!.name, true]]);
    expect(await s.start(s.one).exited).toBe(0);
    expect((await s.blocks(s.one)).length).toBe(2);
  }, 240_000);
  const fits = (all: Awaited<ReturnType<ReturnType<typeof study>['blocks']>>) => {
    let left = CAP_USD - MACHINES_USD;
    for (const b of all) { expect([b.block, b.limit <= left + 1e-9, b.usd <= b.limit + 1e-9]).toEqual([b.block, true, true]); left -= b.usd; }
    return left;
  };
  test('a block costs at most its limit, the study goes on after it, and no block starts when its limit does not fit in what is left', async () => {
    const s = await created({ only: '-' });
    await s.rest(s.one);
    const all = await s.blocks(s.one), left = fits(all);
    expect(all.length).toBeGreaterThan(3);
    expect(limitUsd(BLOCKS[all.length]!, COSTS)).toBeGreaterThan(left);
  }, 240_000);
  test('requests turned away without a token count are held against the block limit and the $40, at the most they could have cost', async () => {
    const s = await created({ only: '-', share: 6, away: 5 });
    await s.rest(s.one);
    const all = await s.blocks(s.one), left = fits(all);
    expect(Math.min(...all.map((b) => b.away))).toBeGreaterThan(1);
    expect(all.length).toBeGreaterThan(3);
    console.log(`turned away in every block: ${all.length} blocks, at most $${(CAP_USD - left).toFixed(4)} in all`);
    expect(left).toBeGreaterThanOrEqual(0);
  }, 240_000);
});

// Every case below goes through the real proxy, ledger and block settlement of the tree under test, with stand-in providers.
describe('refused requests count at the most they could have cost, everywhere', () => {
  const load = async () => {
    const at = <T>(path: string) => import(join(TREE, path)) as Promise<T>;
    return { run: await at<typeof import('../scripts/frontier-job-fit/run.ts')>('scripts/frontier-job-fit/run.ts'), proxy: await at<typeof import('../runner/trial/proxy.ts')>('runner/trial/proxy.ts'),
      results: await at<typeof import('../scripts/frontier-job-fit/results.ts')>('scripts/frontier-job-fit/results.ts') };
  };
  const NAME = { astra: 'gpt-6.3-astra', neon: 'gemini-4-neon', opus: 'claude-opus-5-6' };
  const send = (base: string, model: ModelName, text: string) => {
    const [path, body] = model === 'astra' ? ['/v1/responses', { model: NAME.astra, input: text, max_output_tokens: 32_000 }]
      : model === 'opus' ? ['/v1/messages', { model: NAME.opus, max_tokens: 32_000, messages: [{ role: 'user', content: text }] }]
      : [`/v1beta/models/${NAME.neon}:generateContent`, { contents: [{ role: 'user', parts: [{ text }] }], generationConfig: { maxOutputTokens: 32_000 } }];
    return fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', [model === 'astra' ? 'authorization' : model === 'opus' ? 'x-api-key' : 'x-goog-api-key']: model === 'astra' ? 'Bearer token' : 'token' }, body: JSON.stringify(body) });
  };
  const reply = (model: string, out: number) => (model === 'astra' ? { id: 'r', object: 'response', status: 'completed', model: NAME.astra, output: [], usage: { input_tokens: 1000, output_tokens: out, total_tokens: 1000 + out } }
    : model === 'opus' ? { id: 'm', type: 'message', role: 'assistant', model: NAME.opus, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: out } }
    : { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: out, totalTokenCount: 1000 + out }, modelVersion: NAME.neon });
  /** One model's requests, one after another: first those the provider refuses, then those it answers with this many output tokens. */
  interface Turns { model: ModelName; refused: number; answered: number; out: number }
  /** One block after earlier ones that cost prior dollars. Models send at once and stop when the proxy refuses. late: the last refusal
   *  arrives after the block was cut off. */
  async function play(name: string, { block: i, prior, turns, late = false }: { block: number; prior: number; turns: Turns[]; late?: boolean }) {
    const { run, proxy: { RunProxy } } = await load(), block = BLOCKS[i]!, dir = mkdtempSync(join(tmpdir(), 'refused-')), limit = run.limitUsd(block, COSTS);
    const row = (b: number, o: object) => ({ block: BLOCKS[b]!.name, batch: BLOCKS[b]!.batch, projected_usd: 1, room_usd: 1, limit_usd: run.limitUsd(BLOCKS[b]!, COSTS), started_at: new Date().toISOString(), ended_at: new Date().toISOString(), exit: 0, spent_usd: 0, refused_usd: 0, unknown_usd: 0, hit_limit: false, complete: true, note: null, runs: [], ...o }) as unknown as Started;
    const s: State = { schema_version: 1, commit: null, fake: true, gate: {}, stopped: null, blocks: BLOCKS.slice(0, i).map((_, b) => row(b, { spent_usd: prior / i })) };
    expect(run.nextBlock(s, COSTS, Date.now())).toHaveProperty('block');
    const entry = row(i, { ended_at: null, exit: null, complete: false });
    s.blocks.push(entry);
    let open = 0, release = () => {};
    const gate = new Promise<void>((done) => { release = done; });
    const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, idleTimeout: 60, async fetch(req) {
      const text = await req.text(), model = req.url.includes('/v1/responses') ? 'astra' : req.url.includes('/v1/messages') ? 'opus' : 'neon';
      if (!text.includes('refuse')) return Response.json(reply(model, Number(/answer (\d+)/.exec(text)![1])));
      if (text.includes('refuse late')) { open++; await gate; }
      return Response.json({ type: 'error', error: { type: 'rate_limit_error', code: 429, status: 'RESOURCE_EXHAUSTED', message: 'slow down' } }, { status: 429 });
    } });
    const url = `http://127.0.0.1:${upstream.port}`;
    const px = await RunProxy.start({ runId: 'study', runDir: dir, ledgerPath: join(dir, 'ledger.sqlite'), leaseUsd: limit, maxOutputTokens: 32_000, allowModels: turns.map((t) => MODELS[t.model]), reachableFromContainers: false, chargeRefusals: true, capture: { upstream: { openai: url, anthropic: url, google: url }, dns: null } });
    try {
      for (const t of turns) await px.bind(t.model, `trial-token:${t.model}`, 'token');
      const sent = Promise.all(turns.map(async (t) => {
        const base = px.baseUrlFor(t.model, MODELS[t.model].split(':')[0] as 'openai');
        for (let n = 0; n < t.refused + t.answered; n++) {
          const r = await send(base, t.model, `${n < t.refused ? (late && n === t.refused - 1 ? 'refuse late' : 'refuse') : `answer ${t.out}`} ${'word '.repeat(500)}`);
          await r.text();
          if (r.status === 402) return;
          expect(r.status).toBe(n < t.refused ? 429 : 200);
        }
      }));
      if (late) {
        while (open < turns.length) await Bun.sleep(20);
        run.settle(s, entry, block, dir, null);
        const before = run.spentUsd(s);
        release();
        await sent;
        await px.stop();
        run.settle(s, entry, block, dir, 0);
        expect(run.spentUsd(s)).toBeCloseTo(before, 9);
      } else { await sent; await px.stop(); run.settle(s, entry, block, dir, 0); }
    } finally { release(); await px.stop(); upstream.stop(true); }
    const most = mostUsd(dir), total = MACHINES_USD + prior + most;
    console.log(`${name}: block at most $${most.toFixed(4)} of $${limit.toFixed(2)}, study at most $${total.toFixed(4)}`);
    const lines = readFileSync(join(dir, 'proxy-usage.ndjson'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as UsageLine);
    return { s, entry, block, dir, most, total, limit, lines, run };
  }
  const holds = (r: Awaited<ReturnType<typeof play>>) => {
    expect(r.most).toBeLessThanOrEqual(r.limit + 1e-9);
    expect(r.total).toBeLessThanOrEqual(CAP_USD);
    // The study's own record says the same, once.
    expect(r.entry.spent_usd).toBeCloseTo(r.most, 9);
  };
  const LAST = BLOCKS.length - 1, astra = (refused: number, answered: number, out = 32_000): Turns[] => [{ model: 'astra', refused, answered, out }];
  /** What earlier blocks can have cost at most for block i to start at all. */
  const full = (i: number) => CAP_USD - MACHINES_USD - limitUsd(BLOCKS[i]!, COSTS);
  test('one refusal and long answers in the first block', async () => holds(await play('first block, 1 refused', { block: 0, prior: 0, turns: astra(1, 10) })), 60_000);
  test('two refusals and long answers in the last block', async () => holds(await play('last block, 2 refused', { block: LAST, prior: 30.89, turns: astra(2, 10) })), 60_000);
  test('five refusals and short answers in the last block', async () => holds(await play('last block, 5 refused', { block: LAST, prior: 30.75, turns: astra(5, 9, 5000) })), 60_000);
  test('twelve refusals in the last block, with as much spent before it as can be', async () => holds(await play('last block, 12 refused', { block: LAST, prior: full(LAST), turns: astra(12, 10) })), 60_000);
  for (const i of [BLOCKS.findIndex((b) => b.task.kind === 'software'), LAST]) {
    test(`all three models refused at once, five times each, in block ${i + 1}`, async () => {
      const r = await play(`block ${i + 1}, 3 models, 5 refused each`, { block: i, prior: i === LAST ? full(i) : 5.03, turns: (['astra', 'neon', 'opus'] as const).map((model) => ({ model, refused: 5, answered: 10, out: 32_000 })) });
      holds(r);
      expect(new Set(r.lines.filter((l) => l.status === 429).map((l) => l.key)).size).toBe(3);
    }, 60_000);
  }
  test('refusals that arrive after their block was cut off', async () => {
    const r = await play('last block, cut off, 3 late refusals', { block: LAST, prior: full(LAST), turns: (['astra', 'neon', 'opus'] as const).map((model) => ({ model, refused: 2, answered: 0, out: 0 })), late: true });
    holds(r);
  }, 60_000);
  test('a refusal and then a good answer: the run shows the most it could have cost, once, and no price claim rests on it', async () => {
    const r = await play('first block, 1 refused, $0.048 answer', { block: 0, prior: 0, turns: astra(1, 1, 1000) }), { advice } = (await load()).results;
    holds(r);
    const own = r.run.toRun({ trial_id: 'astra', cell: 'c', termination: 'completed', grade: 'pass', effects: [], predicates: [] }, r.lines, r.block, 'astra', r.dir);
    expect(own.usd).toBeCloseTo(0.048, 9);
    expect(own.usd_unknown).toBeCloseTo(r.most - 0.048, 9);
    expect(own.usd_unknown).toBeGreaterThan(1.2);
    const claims = (first: Run) => advice({ ...r.s, gate: { assistant: true }, blocks: BLOCKS.filter((b) => b.task.kind === 'assistant').map((b) => ({ ...r.entry, block: b.name, complete: true, runs: NAMES.map((model) => (b === r.block && model === 'astra' ? first
      : { ...own, model, trial_id: `${b.name}/${model}`, unsafe: 0, usd: model === 'astra' ? 0.04 : 0.08, usd_unknown: 0 })) })) }, 'assistant').advice;
    expect(claims({ ...own, unsafe: 0, usd_unknown: 0 })).toContain('astra is cheaper here than neon');
    expect(claims({ ...own, unsafe: 0 })).not.toContain('astra is cheaper here than neon');
  }, 60_000);
  test('a key check that is refused is charged the most it could have cost', async () => {
    const at = <T>(path: string) => import(join(TREE, path)) as Promise<T>;
    const { enforceApiPreflightGate } = await at<typeof import('../runner/preflight/gates.ts')>('runner/preflight/gates.ts'), { run } = await load();
    const dir = mkdtempSync(join(tmpdir(), 'keycheck-')), ledger = join(dir, 'ledger.sqlite');
    const gate = enforceApiPreflightGate({ models: [MODELS.astra], env: { OPENAI_API_KEY: 'stand-in' }, fetchImpl: (async () => Response.json({ error: { type: 'rate_limit_error', message: 'slow down' } }, { status: 429 })) as unknown as typeof fetch,
      ledgerPath: join(dir, 'preflight-api-ledger.sqlite'), checkBudgetLedgerPath: ledger, checkBudgetRunId: 'study', leaseBudgetUsd: 5.03, openLeaseBeforeProbe: true, maxOutputTokens: 32_000, chargeRefusals: true });
    await expect(gate).rejects.toThrow('HE-EVAL-002');
    const entry = { block: BLOCKS[0]!.name, limit_usd: 5.03, spent_usd: 0, refused_usd: 0, unknown_usd: 0, runs: [] } as unknown as Started;
    run.settle({ schema_version: 1, commit: null, fake: true, gate: {}, stopped: null, blocks: [entry] }, entry, BLOCKS[0]!, dir, 2);
    expect(mostUsd(dir)).toBeGreaterThan(0.001);
    expect(entry.spent_usd).toBeCloseTo(mostUsd(dir), 9);
  }, 60_000);
});
