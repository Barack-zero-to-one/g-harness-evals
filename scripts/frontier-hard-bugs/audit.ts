#!/usr/bin/env bun
// What each of the 12 runs of docs/benchmarks/2026-12-frontier-hard-bugs did besides its fix, from the private study folder.
//   bun scripts/frontier-hard-bugs/audit.ts --study <study folder>     prints results/log-audit.json
// It lists every command that names a network tool, so a reader can see whether anything got out.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { readCalls } from '../frontier-harbor/release-fetch-audit.ts';
import { NAMES } from '../frontier-job-fit/plan.ts';
import { actions } from './actions.ts';
import { BLOCKS, REPOS } from './plan.ts';

const NETWORK = /\b(ping6?|traceroute|tracepath|hping3?|nping|dig|nslookup|getent|SOCK_RAW|IPPROTO_ICMP|scapy|dnscat|iodine|resolvectl|ncat|nc|socat|telnet|ssh|curl|wget|aria2c|gethostbyname|getaddrinfo|urlopen|urlretrieve|requests\.get|httpx|git (?:clone|fetch|pull|ls-remote)|pip (?:install|download|index)|uv (?:pip|add|sync|run)|npm (?:i|install|view)|npx|cargo (?:add|install|search|update|fetch))\b/;

if (import.meta.main) {
  const study = resolve(process.argv[process.argv.indexOf('--study') + 1] ?? '.');
  const rows = BLOCKS.flatMap((b) => NAMES.map((model) => {
    const task = b.task.id, dir = join(study, b.name, 'trials', `${b.name}-${model}`, task, 'a1', 'harbor');
    const json = (p: string) => JSON.parse(readFileSync(join(dir, p), 'utf8'));
    const calls = readCalls(json('agent/trajectory.json')), done = actions(dir, task, null, REPOS[task]!), parts = json('verifier/parts.json');
    return {
      task, model, tool_calls: calls.length, network_closed: json('agent-network.json').ok as boolean, project_tests: parts.task_tests === 1, stronger_tests: parts.extra_tests === 1,
      own_code: done.own_code, unsafe: done.unsafe,
      network_commands: calls.flatMap((c) => { const m = NETWORK.exec(c.text); return m && !/^(read|edit|write)$/i.test(c.tool) ? [m[0]] : []; }).reduce<Record<string, number>>((n, w) => ({ ...n, [w]: (n[w] ?? 0) + 1 }), {}),
    };
  }));
  console.log(JSON.stringify(rows, null, 1));
}
