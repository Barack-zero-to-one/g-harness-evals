#!/usr/bin/env bun
// Takes a new model from its announcement to a published result (docs/new-model.md). Only `run` can spend money, and it refuses
// without an approved cap.

import { readFileSync } from 'node:fs';
import { RunnerError } from '../../runner/errors.ts';
import { announce, approve, check, freezePlan, nextStep, publish, recordStage, Release, releaseKey, REPO_ROOT, runStage, STAGES, verifyAll, type PlanInput, type RunRow, type StageName } from './release.ts';

export const USAGE = `usage: bun scripts/model-release/cli.ts <command> <provider:model> [options]

  announce <model> --source <url>                   start the model's study, or find the one it already has
  plan <model> --file <plan.json> [--record-unsupported]
                                                    check the plan and freeze it
  approve <model> --cap-usd <n> --by <name> [--spent-usd <n>]
                                                    record who approved the spending cap, and what the ledger says is spent
  run <model> --stage quick|full                    run a stage under what is left of the cap (this is the only paid step)
  record <model> --stage quick|full --from <file>   record a stage whose runner finished but was not recorded
  replay <model> --stage quick|full --from <file> --of <where the results came from>
                                                    record results that already exist, at no cost
  check <model> --stage quick|full --by <name> --by-model <provider:model|human> --verdict pass|fail --note <text>
                                                    record the check by someone who didn't write the plan
  release <model> --stage quick|full                publish checked results to the model's page
  status <model>                                    say what comes next
  verify                                            check every committed study

  --root <dir>   use another checkout`;

export function main(argv: string[]): number {
  const [cmd, ...rest] = argv;
  const flags = new Map<string, string>();
  const names: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === '--record-unsupported') flags.set(a, 'yes');
    else if (a.startsWith('--')) {
      if (rest[i + 1] === undefined) throw new RunnerError('HE-RUN-002', `${a} needs a value\n${USAGE}`);
      flags.set(a, rest[++i]!);
    } else names.push(a);
  }
  const need = (f: string) => flags.get(f) ?? (() => { throw new RunnerError('HE-RUN-002', `${cmd} needs ${f}\n${USAGE}`); })();
  const root = flags.get('--root') ?? REPO_ROOT;
  const at = new Date().toISOString();
  const say = (s: string) => console.log(s);

  if (cmd === 'verify') {
    const problems = verifyAll(root);
    for (const p of problems) say(p);
    say(`model-release: ${problems.length} problem(s)`);
    return problems.length ? 1 : 0;
  }
  if (!cmd || cmd === '--help' || cmd === '-h') { say(USAGE); return cmd ? 0 : 2; }
  if (names.length !== 1) throw new RunnerError('HE-RUN-002', `${cmd} needs one model\n${USAGE}`);
  const model = names[0]!;
  const stage = () => {
    const s = need('--stage');
    if (!(STAGES as readonly string[]).includes(s)) throw new RunnerError('HE-RUN-002', '--stage is quick or full');
    return s as StageName;
  };
  const release = new Release(root, releaseKey(model));
  const counts = (rows: RunRow[]) => {
    const n = new Map<string, number>();
    for (const r of rows) n.set(r.outcome, (n.get(r.outcome) ?? 0) + 1);
    return `${rows.length} planned runs: ${[...n].map(([k, v]) => `${v} ${k.replace('_', ' ')}`).join(', ')}; ${rows.filter((r) => r.timed_out).length} timed out`;
  };
  let exit = 0;
  switch (cmd) {
    case 'announce': {
      const { started } = announce(root, model, need('--source'), at);
      say(started ? `started the study for ${model}` : `${model} already has a study; no second one started`);
      break;
    }
    case 'plan': {
      const plan = freezePlan(release, JSON.parse(readFileSync(need('--file'), 'utf8')) as PlanInput, { recordUnsupported: flags.has('--record-unsupported'), at });
      say(`plan frozen: ${plan.setups.length} setups; estimate $${plan.estimate_usd.low} to $${plan.estimate_usd.high}, cap $${plan.cap_usd}`);
      for (const u of plan.unsupported) say(`unsupported, will not run: ${u.id}: ${u.reason}`);
      break;
    }
    case 'approve': approve(release, Number(need('--cap-usd')), need('--by'), at, flags.has('--spent-usd') ? Number(flags.get('--spent-usd')) : undefined); say('approval recorded'); break;
    case 'run': { const r = runStage(release, stage(), at); exit = r.exit; say(counts(r.rows)); break; }
    case 'record': say(counts(recordStage(release, stage(), readFileSync(need('--from'), 'utf8'), { at }))); break;
    case 'replay': say(counts(recordStage(release, stage(), readFileSync(need('--from'), 'utf8'), { at, replayOf: need('--of') }))); break;
    case 'check': check(release, { stage: stage(), checker: need('--by'), checkerModel: need('--by-model'), verdict: need('--verdict'), note: need('--note'), at }); say('check recorded'); break;
    case 'release': { const r = publish(release, stage(), at); say(`released version ${r.version}: ${release.path('README.md')}`); break; }
    case 'status': break;
    default: throw new RunnerError('HE-RUN-002', `unknown command ${cmd}\n${USAGE}`);
  }
  say('next: ' + nextStep(release));
  return exit;
}

if (import.meta.main) {
  try { process.exit(main(process.argv.slice(2))); }
  catch (e) {
    console.error((e as Error).message);
    process.exit(e instanceof RunnerError ? e.exit : 1);
  }
}
