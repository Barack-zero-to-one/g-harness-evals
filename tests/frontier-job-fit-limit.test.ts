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
import { BLOCKS, REPO, STUDY } from '../scripts/frontier-job-fit/plan.ts';
import { limitUsd, PAID_LOCK, spentUsd, type Costs, type State } from '../scripts/frontier-job-fit/run.ts';

const TREE = resolve(process.env.JOB_FIT_TREE ?? join(import.meta.dir, '..')), WORKER = join(import.meta.dir, 'fixtures/frontier-job-fit/worker.ts');
const COSTS = (JSON.parse(readFileSync(join(REPO, STUDY, 'cost.json'), 'utf8')) as { blocks: Costs }).blocks;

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
    /** What each block cost and what its turned away requests could have cost, from the ledgers and the usage lines, and its limit. */
    async blocks(folder: string) {
      return Promise.all(blocksOf(folder).map(async ({ block, ended_at }) => {
        const log = join(folder, block, 'proxy-usage.ndjson'), lines = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { status?: number; reserved_usd: number }) : [];
        return { block, ended: !!ended_at, usd: await read(join(folder, block, 'ledger.sqlite'), Date.now() + 60_000), away: lines.filter((l) => l.status === 429).reduce((n, l) => n + l.reserved_usd, 0), limit: limitUsd(BLOCKS.find((b) => b.name === block)!, COSTS) };
      }));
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
    for (const b of all) { expect([b.block, b.limit <= left]).toEqual([b.block, true]); left -= b.usd + b.away; }
    return left;
  };
  test('a block costs at most its limit, the study goes on after it, and no block starts when its limit does not fit in what is left', async () => {
    const s = await created({ only: '-' });
    await s.rest(s.one);
    const all = await s.blocks(s.one), left = fits(all);
    for (const b of all) expect([b.block, b.usd <= b.limit]).toEqual([b.block, true]);
    expect(all.length).toBeGreaterThan(3);
    expect(limitUsd(BLOCKS[all.length]!, COSTS)).toBeGreaterThan(left);
  }, 240_000);
  test('a request turned away without a token count reduces what is left for the next block', async () => {
    const s = await created({ share: 6, away: 5 });
    await s.rest(s.one);
    const all = await s.blocks(s.one);
    expect(Math.min(...all.map((b) => b.away))).toBeGreaterThan(10);
    fits(all);
    expect(all.length).toBe(2);
  }, 240_000);
});
