// Stands in for bun, bash and docker under run.ts in frontier-job-fit-limit.test.ts. Where run.ts starts a block, this starts the real
// metering proxy on the block's real ledger with the lease it was given, with --charge-refusals only when run.ts or the block's plan asks for it, and sends requests from three loops at once until the proxy
// refuses or each loop has sent its share. Each stand-in answer reports 32,000 output tokens of GPT-6.3 Astra. The first requests of a
// loop can be turned away with a 429 that has no token count. It records one passed run. The check for a clean machine is the real one
// when HOME has a Capy drive; everything else run.ts starts ends at once.
//   bun worker.ts <repository> <folder for the worker's marker> <requests per loop> <of these, turned away> <the arguments run.ts gave>
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const [repo, marks, share, away, ...args] = process.argv.slice(2) as [string, string, string, string, ...string[]];
const after = (name: string) => args[args.indexOf(name) + 1]!;
const charge = () => args.includes('--charge-refusals') || (args.includes('--prereg') && !!JSON.parse(readFileSync(after('--prereg'), 'utf8')).limits?.charge_refusals);
if (args[0]?.endsWith('clean-arm-preflight.ts') && existsSync(join(process.env.HOME!, '.capy'))) process.exit(spawnSync(process.execPath, args, { cwd: repo }).status ?? 1);
if (!args.includes('--lease-usd')) process.exit(0);
process.chdir(repo);
const mark = join(marks, String(process.pid));
writeFileSync(mark, '');
const dir = args.includes('--manifest') ? dirname(after('--manifest')) : after('--out'), model = 'gpt-6.3-astra';
// The first block is slow, so a controller started during it finds this worker still spending.
const answerMs = JSON.parse(readFileSync(join(dir, '..', 'blocks.json'), 'utf8')).blocks.length > 1 ? 300 : 4000;
const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
  if (((await req.json()) as { input: string }).input === 'turn away') return Response.json({ error: { type: 'rate_limit_error', message: 'slow down' } }, { status: 429 });
  await Bun.sleep(answerMs);
  return Response.json({ id: 'resp_standin', object: 'response', status: 'completed', model, output: [], usage: { input_tokens: 1000, output_tokens: 32_000, total_tokens: 33_000, input_tokens_details: { cached_tokens: 0 } } });
} });
const { RunProxy } = await import(join(repo, 'runner/trial/proxy.ts')) as typeof import('../../../runner/trial/proxy.ts');
const url = `http://127.0.0.1:${upstream.port}`;
const proxy = await RunProxy.start({ runId: `study:${basename(dir)}`, runDir: dir, ledgerPath: join(dir, 'ledger.sqlite'), leaseUsd: Number(after('--lease-usd')), allowModels: [`openai:${model}`],
  maxOutputTokens: 32_000, reachableFromContainers: false, chargeRefusals: charge(), capture: { upstream: { openai: url }, dns: null } }).catch(() => null);
if (proxy) {
  const cell = `${basename(dir)}-astra`, trial_id = `r/${cell}/r1`;
  await proxy.bind('s', `trial-token:${trial_id}`, 'token');
  const loop = async () => {
    for (let i = 0; i < Number(share); i++) {
      const input = i < Number(away) ? 'turn away' : 'go on';
      const r = await fetch(`${proxy.baseUrlFor('s', 'openai')}/v1/responses`, { method: 'POST', headers: { authorization: 'Bearer token', 'content-type': 'application/json' }, body: JSON.stringify({ model, input, max_output_tokens: 32_000 }) });
      await r.text();
      if (!r.ok && input === 'go on') return;
    }
  };
  await Promise.all([loop(), loop(), loop()]);
  await proxy.stop();
  appendFileSync(join(dir, 'trials.jsonl'), JSON.stringify({ trial_id, cell, termination: 'completed', grade: 'pass', effects: [], predicates: [] }) + '\n');
}
upstream.stop(true);
rmSync(mark);
// proxy.stop() leaves a 5-second timer behind.
process.exit(0);
