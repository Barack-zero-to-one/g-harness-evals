// The $40 limit of docs/benchmarks/2026-12-frontier-job-fit holds for the whole study, however often it is started. The controller, the
// ledgers and the metering proxies are the real ones; only the harnesses and the model are stand-ins, and every worker spends until
// it is refused. JOB_FIT_TREE=<another checkout> runs the same cases on that checkout.
import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readLedgerRunSpend } from '../runner/ledger/budget-ledger.ts';
import { CAP_USD, MACHINES_USD } from '../scripts/frontier-job-fit/cost.ts';
import { spentUsd, type State } from '../scripts/frontier-job-fit/run.ts';

const TREE = resolve(process.env.JOB_FIT_TREE ?? join(import.meta.dir, '..')), WORKER = join(import.meta.dir, 'fixtures/frontier-job-fit/worker.ts');

function study() {
  const root = mkdtempSync(join(tmpdir(), 'limit-')), bin = join(root, 'bin'), marks = join(root, 'marks');
  for (const d of [bin, marks]) mkdirSync(d);
  for (const tool of ['bun', 'bash', 'docker']) { writeFileSync(join(bin, tool), `#!/bin/sh\nexec "${process.execPath}" "${WORKER}" "${TREE}" "${marks}" "$@"\n`); chmodSync(join(bin, tool), 0o755); }
  const folders = ['one', 'two'].map((n) => join(root, n));
  const start = (folder: string) => Bun.spawn([process.execPath, join(TREE, 'scripts/frontier-job-fit/run.ts'), '--out', folder, '--fake', '--only', 'shared-medium', '--lock', join(root, 'lock')],
    { env: { PATH: bin, HOME: root }, stdout: 'ignore', stderr: 'pipe' });
  const ledgers = () => folders.flatMap((f) => (existsSync(f) ? readdirSync(f, { withFileTypes: true }).filter((e) => e.isDirectory()) : []).map((e) => ({ block: `${f === folders[0] ? 'one' : 'two'}/${e.name}`,
    usd: [...readLedgerRunSpend(join(f, e.name, 'ledger.sqlite')).values()].reduce((x, y) => x + y, 0) })));
  const spent = () => ledgers().reduce((n, l) => n + l.usd, 0);
  return {
    one: folders[0]!, two: folders[1]!, start,
    /** Waits until a worker has spent this much. */
    async until(usd: number) { for (let i = 0; i < 2400 && spent() < usd; i++) await Bun.sleep(25); if (spent() < usd) throw new Error('no worker started spending'); },
    /** Waits for every controller and every worker, also those left over, then adds up what the providers would have been paid. */
    async total(name: string, controllers: Array<ReturnType<typeof start>>) {
      const exits = await Promise.all(controllers.map((c) => c.exited));
      for (let i = 0; i < 2400 && readdirSync(marks).length; i++) await Bun.sleep(25);
      if (readdirSync(marks).length) throw new Error('a worker never ended');
      const total = spent() + MACHINES_USD;
      const said = folders.filter((f) => existsSync(join(f, 'blocks.json'))).map((f) => spentUsd(JSON.parse(readFileSync(join(f, 'blocks.json'), 'utf8')) as State));
      console.log(`${name}\n${ledgers().filter((l) => l.usd).map((l) => `  $${l.usd.toFixed(4)}  ${l.block}`).join('\n')}\n  $${MACHINES_USD.toFixed(4)}  machine\n  $${total.toFixed(4)}  in all; the study's own record says ${said.map((x) => `$${x.toFixed(4)}`).join(' and ')}; controllers ended with ${exits.join(', ')}`);
      return { total, said, blocks: ledgers().filter((l) => l.usd).map((l) => l.usd), refused: exits.filter((x) => x === 1).length };
    },
  };
}

describe('the whole study stays at or under $40 when each worker spends all it may', () => {
  const holds = ({ total, said }: { total: number; said: number[] }) => {
    expect(total).toBeLessThanOrEqual(CAP_USD);
    expect(total).toBeGreaterThan(CAP_USD - 3);
    expect(Math.max(...said)).toBeGreaterThanOrEqual(total - 1e-6);
  };
  test('two controllers started at the same moment in one folder', async () => {
    const s = study(), r = await s.total('same moment, one folder', [s.start(s.one), s.start(s.one)]);
    holds(r);
    expect(r.refused).toBe(1);
  }, 240_000);
  test('two controllers started at the same moment in two folders', async () => {
    const s = study(), r = await s.total('same moment, two folders', [s.start(s.one), s.start(s.two)]);
    holds(r);
    expect(r.refused).toBe(1);
  }, 240_000);
  test('a second controller started while the first one\'s worker is spending', async () => {
    const s = study(), a = s.start(s.one);
    await s.until(5);
    const r = await s.total('second start during a block', [a, s.start(s.one)]);
    holds(r);
    expect(r.refused).toBe(1);
  }, 240_000);
  test('the controller killed while its worker is spending, then started again', async () => {
    const s = study(), a = s.start(s.one);
    await s.until(5);
    a.kill(9); await a.exited;
    const r = await s.total('killed and started again', [s.start(s.one)]);
    holds(r);
    // Both workers spent: the first until its lease was closed, the second everything that was left.
    expect(r.blocks.length).toBe(2);
    expect(Math.min(...r.blocks)).toBeGreaterThan(5);
  }, 240_000);
  test('the controller killed while its worker is spending, then started in another folder', async () => {
    const s = study(), a = s.start(s.one);
    await s.until(5);
    a.kill(9); await a.exited;
    const r = await s.total('killed and started in another folder', [s.start(s.two)]);
    expect(r.total).toBeLessThanOrEqual(CAP_USD);
    expect(r.refused).toBe(1);
  }, 240_000);
});
