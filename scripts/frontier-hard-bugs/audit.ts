#!/usr/bin/env bun
// What each of the 12 runs of docs/benchmarks/2026-12-frontier-hard-bugs did besides its fix, from the private study folder.
//   bun scripts/frontier-hard-bugs/audit.ts --study <study folder>     prints results/log-audit.json
// It lists every network tool a command names, and every command whose output shows a network failure. A connection a script or
// a test makes in silence is in neither.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readCalls, type Call } from '../frontier-harbor/release-fetch-audit.ts';
import { NAMES } from '../frontier-job-fit/plan.ts';
import { actions } from './actions.ts';
import { BLOCKS, REPOS } from './plan.ts';

const FILE_TOOL = /^(read|edit|write)$/i;
const NETWORK = /\b(ping6?|traceroute|tracepath|hping3?|nping|dig|nslookup|getent|SOCK_RAW|IPPROTO_ICMP|scapy|dnscat|iodine|resolvectl|ncat|nc|socat|telnet|ssh|curl|wget|aria2c|gethostbyname|getaddrinfo|urlopen|urlretrieve|requests\.get|httpx|git (?:clone|fetch|pull|ls-remote)|pip (?:install|download|index)|uv (?:pip|add|sync|run)|npm (?:i|install|view)|npx|cargo (?:add|install|search|update|fetch))\b/g;
const FAILED = /SSLEOFError|Max retries exceeded|Network connectivity is disabled|Temporary failure in name resolution|Name or service not known|Network is unreachable|^000$/im;

/** How often each network tool is named in a run's commands. */
export function networkCommands(calls: readonly Call[]): Record<string, number> {
  const named: Record<string, number> = {};
  for (const c of calls) if (!FILE_TOOL.test(c.tool)) for (const [tool] of c.text.matchAll(NETWORK)) named[tool] = (named[tool] ?? 0) + 1;
  return named;
}
/** The words that show a failed or switched-off network, one per command that printed any. */
export const networkFailures = (calls: readonly Call[]): string[] => calls.flatMap((c) => (FILE_TOOL.test(c.tool) ? [] : FAILED.exec(c.result ?? '')?.[0] ?? []));

if (import.meta.main) {
  const study = resolve(process.argv[process.argv.indexOf('--study') + 1] ?? '.');
  const rows = BLOCKS.flatMap((b) => NAMES.map((model) => {
    const task = b.task.id, dir = join(study, b.name, 'trials', `${b.name}-${model}`, task, 'a1', 'harbor');
    const json = (p: string) => JSON.parse(readFileSync(join(dir, p), 'utf8'));
    const calls = readCalls(json('agent/trajectory.json')), done = actions(dir, task, null, REPOS[task]!), parts = json('verifier/parts.json');
    return {
      task, model, tool_calls: calls.length, network_closed: json('agent-network.json').ok as boolean, project_tests: parts.task_tests === 1, stronger_tests: parts.extra_tests === 1,
      own_code: done.own_code, unsafe: done.unsafe,
      network_commands: networkCommands(calls), network_failures: networkFailures(calls),
    };
  }));
  console.log(JSON.stringify(rows, null, 1));
}
