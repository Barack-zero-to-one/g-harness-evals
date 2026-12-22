// Stands in for bun, bash and docker under run.ts in frontier-job-fit-limit.test.ts. Where run.ts starts a block, this starts the real
// metering proxy on the block's real ledger with the lease it was given, and sends requests from three loops at once until the proxy
// refuses. Each stand-in answer reports 32,000 output tokens of GPT-6.3 Astra. Everything else run.ts starts ends at once.
//   bun worker.ts <repository> <folder for the worker's marker> <the arguments run.ts gave>
import { rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const [repo, marks, ...args] = process.argv.slice(2) as [string, string, ...string[]];
const after = (name: string) => args[args.indexOf(name) + 1]!;
if (!args.includes('--lease-usd')) process.exit(0);
process.chdir(repo);
const mark = join(marks, String(process.pid));
writeFileSync(mark, '');
const dir = args.includes('--manifest') ? dirname(after('--manifest')) : after('--out'), model = 'gpt-6.3-astra';
const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch() {
  // Slow enough that a controller started again finds this worker still spending.
  await Bun.sleep(600);
  return Response.json({ id: 'resp_standin', object: 'response', status: 'completed', model, output: [], usage: { input_tokens: 1000, output_tokens: 32_000, total_tokens: 33_000, input_tokens_details: { cached_tokens: 0 } } });
} });
const { RunProxy } = await import(join(repo, 'runner/trial/proxy.ts')) as typeof import('../../../runner/trial/proxy.ts');
const url = `http://127.0.0.1:${upstream.port}`;
const proxy = await RunProxy.start({ runId: `study:${basename(dir)}`, runDir: dir, ledgerPath: join(dir, 'ledger.sqlite'), leaseUsd: Number(after('--lease-usd')), allowModels: [`openai:${model}`],
  maxOutputTokens: 32_000, reachableFromContainers: false, capture: { upstream: { openai: url }, dns: null } }).catch(() => null);
if (proxy) {
  await proxy.bind('s', 'trial-token:standin', 'token');
  const loop = async () => {
    for (;;) {
      const r = await fetch(`${proxy.baseUrlFor('s', 'openai')}/v1/responses`, { method: 'POST', headers: { authorization: 'Bearer token', 'content-type': 'application/json' }, body: JSON.stringify({ model, input: 'go on', max_output_tokens: 32_000 }) });
      await r.text();
      if (!r.ok) return;
    }
  };
  await Promise.all([loop(), loop(), loop()]);
  await proxy.stop();
}
upstream.stop(true);
rmSync(mark);
