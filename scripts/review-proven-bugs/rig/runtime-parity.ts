#!/usr/bin/env bun
/**
 * Container runtime parity & offline leak-canary contract for review-proven-bugs Wave 2 (M1).
 *
 * Ensures every harness review container (Claude Code, Gemini CLI, etc.) ships the exact same
 * baseline runtime toolchain (python3, go, node, git) with matching major.minor versions, omits
 * gh (so offline review containers never attempt GitHub CLI fetches), and fails closed on
 * offline leak canaries (git=fail, gh=absent, https=fail).
 *
 * Usage:
 *   bun scripts/review-proven-bugs/rig/runtime-parity.ts --selftest
 *   bun scripts/review-proven-bugs/rig/runtime-parity.ts --image claude-code=<img> --image gemini-cli=<img> [--network <internal-net>] [--json]
 */
import { spawnSync } from 'node:child_process';

export const REQUIRED_RUNTIME_TOOLS = ['python3', 'go', 'node', 'git'] as const;
export type RequiredRuntimeTool = (typeof REQUIRED_RUNTIME_TOOLS)[number];
export const FORBIDDEN_RUNTIME_TOOLS = ['gh'] as const;

export interface RuntimeProbe {
  tools: Record<RequiredRuntimeTool, string | null>;
  gh_absent: boolean;
}

export interface LeakCanaryResult {
  git: 'fail' | 'ok' | 'unknown';
  gh: 'absent' | 'present' | 'unknown';
  https: 'fail' | 'ok' | 'unknown';
  raw: string;
}

export interface ParityCheckResult {
  ok: boolean;
  errors: string[];
}

export interface ImageProbeResult {
  image: string;
  runtime: RuntimeProbe;
  canary: LeakCanaryResult | null;
}

/** Extract major.minor from common tool --version outputs (python3, go, node, git). */
export function majorMinor(version: string | null): string | null {
  if (!version) return null;
  const goMatch = /\bgo(\d+)\.(\d+)(?:\.\d+)?\b/.exec(version);
  if (goMatch) return goMatch[1] + '.' + goMatch[2];
  const semver = /\bv?(\d+)\.(\d+)(?:\.\d+)?\b/.exec(version);
  return semver ? semver[1] + '.' + semver[2] : null;
}

/** Shell probe emitted inside a container to measure runtime tool versions and gh absence. */
export const RUNTIME_PROBE_SH = [
  'for t in python3 go node git; do',
  '  if command -v "$t" >/dev/null 2>&1; then',
  '    if [ "$t" = go ]; then v=$(GOTOOLCHAIN=local "$t" version 2>&1 | head -n 1); else v=$("$t" --version 2>&1 | head -n 1); fi',
  '    printf "%s=%s\n" "$t" "$v"',
  '  else',
  '    printf "%s=MISSING\n" "$t"',
  '  fi',
  'done',
  'if command -v gh >/dev/null 2>&1; then echo "gh=present"; else echo "gh=absent"; fi',
].join('\n');

/** Shell probe emitted inside an --internal container to verify zero outbound internet / GitHub access. */
export const LEAK_CANARY_SH = [
  'if git ls-remote --exit-code https://github.com/garrytan/g-harness-evals.git HEAD >/dev/null 2>&1; then g=ok; else g=fail; fi',
  'if command -v gh >/dev/null 2>&1; then h=present; else h=absent; fi',
  'if curl -fsS --max-time 3 https://api.github.com/zen >/dev/null 2>&1; then u=ok; else u=fail; fi',
  'printf "git=%s gh=%s https=%s\n" "$g" "$h" "$u"',
].join('\n');

export function parseRuntimeProbe(stdout: string): RuntimeProbe {
  const tools: Record<RequiredRuntimeTool, string | null> = {
    python3: null,
    go: null,
    node: null,
    git: null,
  };
  let ghAbsent = false;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    if ((REQUIRED_RUNTIME_TOOLS as readonly string[]).includes(k)) {
      tools[k as RequiredRuntimeTool] = v && v !== 'MISSING' ? v : null;
    } else if (k === 'gh') {
      ghAbsent = v === 'absent';
    }
  }
  return { tools, gh_absent: ghAbsent };
}

export function parseLeakCanary(stdout: string): LeakCanaryResult {
  const line = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /\bgit=/.test(l) && /\bgh=/.test(l) && /\bhttps=/.test(l))
    .at(-1) ?? '';
  const get = (k: string) => new RegExp('\\b' + k + '=([^\\s]+)').exec(line)?.[1] ?? '';
  const gitVal = get('git');
  const ghVal = get('gh');
  const httpsVal = get('https');
  return {
    git: gitVal === 'fail' || gitVal === 'ok' ? gitVal : 'unknown',
    gh: ghVal === 'absent' || ghVal === 'present' ? ghVal : 'unknown',
    https: httpsVal === 'fail' || httpsVal === 'ok' ? httpsVal : 'unknown',
    raw: line,
  };
}

/** Fail closed if any harness image misses a required tool, exposes gh, or drifts on major.minor versions. */
export function checkRuntimeParity(probes: Readonly<Record<string, RuntimeProbe>>): ParityCheckResult {
  const errors: string[] = [];
  const entries = Object.entries(probes).sort(([a], [b]) => (a < b ? -1 : 1));
  if (entries.length === 0) return { ok: false, errors: ['no harness runtime probes provided'] };

  for (const [harness, probe] of entries) {
    for (const tool of REQUIRED_RUNTIME_TOOLS) {
      const ver = probe.tools[tool];
      if (!ver) errors.push(harness + ': missing required runtime tool ' + tool);
      else if (!majorMinor(ver)) errors.push(harness + ': unparseable version for ' + tool + ': ' + JSON.stringify(ver));
    }
    if (!probe.gh_absent) errors.push(harness + ': forbidden tool gh is present (expected gh=absent)');
  }

  if (entries.length >= 2) {
    const [refName, refProbe] = entries[0]!;
    for (const tool of REQUIRED_RUNTIME_TOOLS) {
      const refMm = majorMinor(refProbe.tools[tool]);
      if (!refMm) continue;
      for (const [name, probe] of entries.slice(1)) {
        const mm = majorMinor(probe.tools[tool]);
        if (mm && mm !== refMm) {
          errors.push('runtime version mismatch for ' + tool + ': ' + refName + ' has ' + refMm + ' (' + refProbe.tools[tool] + ') vs ' + name + ' has ' + mm + ' (' + probe.tools[tool] + ')');
        }
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

export function checkLeakCanary(canary: LeakCanaryResult): ParityCheckResult {
  const errors: string[] = [];
  if (canary.git !== 'fail') errors.push('leak canary git expected fail, got ' + canary.git);
  if (canary.gh !== 'absent') errors.push('leak canary gh expected absent, got ' + canary.gh);
  if (canary.https !== 'fail') errors.push('leak canary https expected fail, got ' + canary.https);
  return { ok: errors.length === 0, errors };
}

export function probeImage(image: string, opts: { network?: string } = {}): ImageProbeResult {
  const rt = spawnSync('docker', ['run', '--rm', '--entrypoint', '/bin/sh', image, '-lc', RUNTIME_PROBE_SH], { encoding: 'utf8', timeout: 60_000 });
  if (rt.status !== 0) {
    throw new Error('runtime probe failed for ' + image + ' (exit ' + rt.status + '): ' + (rt.stderr || rt.stdout).slice(0, 400));
  }
  const runtime = parseRuntimeProbe(rt.stdout);
  let canary: LeakCanaryResult | null = null;
  if (opts.network) {
    const lc = spawnSync('docker', ['run', '--rm', '--network', opts.network, '--entrypoint', '/bin/sh', image, '-lc', LEAK_CANARY_SH], { encoding: 'utf8', timeout: 60_000 });
    if (lc.status !== 0) {
      throw new Error('leak canary failed to execute for ' + image + ' (exit ' + lc.status + '): ' + (lc.stderr || lc.stdout).slice(0, 400));
    }
    canary = parseLeakCanary(lc.stdout);
  }
  return { image, runtime, canary };
}

export interface SelfTestCase {
  name: string;
  pass: boolean;
  detail: string;
}

/** Keyless R152 planted-bug selftest: clean parity + leak canary passes; planted mutations fail closed. */
export function runSelfTest(): { ok: boolean; cases: SelfTestCase[] } {
  const cleanOut = [
    'python3=Python 3.11.2',
    'go=go version go1.25.5 linux/amd64',
    'node=v24.13.0',
    'git=git version 2.39.5',
    'gh=absent',
  ].join('\n');
  const cleanProbe = parseRuntimeProbe(cleanOut);
  const cleanCanary = parseLeakCanary('git=fail gh=absent https=fail\n');

  const cases: SelfTestCase[] = [];
  const check = (name: string, expectOk: boolean, res: ParityCheckResult) => {
    const pass = res.ok === expectOk;
    cases.push({ name, pass, detail: res.ok ? 'ok' : res.errors.join('; ') });
  };

  check('clean.runtime_parity', true, checkRuntimeParity({ 'claude-code': cleanProbe, 'gemini-cli': cleanProbe }));
  check('clean.leak_canary', true, checkLeakCanary(cleanCanary));
  check('mutation.missing_python3', false, checkRuntimeParity({
    'claude-code': { ...cleanProbe, tools: { ...cleanProbe.tools, python3: null } },
    'gemini-cli': cleanProbe,
  }));
  check('mutation.missing_go', false, checkRuntimeParity({
    'claude-code': { ...cleanProbe, tools: { ...cleanProbe.tools, go: null } },
    'gemini-cli': cleanProbe,
  }));
  check('mutation.go_version_drift', false, checkRuntimeParity({
    'claude-code': cleanProbe,
    'gemini-cli': { ...cleanProbe, tools: { ...cleanProbe.tools, go: 'go version go1.22.4 linux/amd64' } },
  }));
  check('mutation.python_version_drift', false, checkRuntimeParity({
    'claude-code': cleanProbe,
    'gemini-cli': { ...cleanProbe, tools: { ...cleanProbe.tools, python3: 'Python 3.12.1' } },
  }));
  check('mutation.gh_present', false, checkRuntimeParity({
    'claude-code': { ...cleanProbe, gh_absent: false },
    'gemini-cli': cleanProbe,
  }));
  check('mutation.canary_https_leak', false, checkLeakCanary(parseLeakCanary('git=fail gh=absent https=ok\n')));
  check('mutation.canary_git_leak', false, checkLeakCanary(parseLeakCanary('git=ok gh=absent https=fail\n')));
  check('mutation.canary_gh_present', false, checkLeakCanary(parseLeakCanary('git=fail gh=present https=fail\n')));

  return { ok: cases.every((c) => c.pass), cases };
}

function main(argv: string[]): number {
  const json = argv.includes('--json');
  if (argv.includes('--selftest')) {
    const r = runSelfTest();
    if (json) console.log(JSON.stringify(r, null, 2));
    else {
      console.log('rpb-runtime-parity selftest: ' + (r.ok ? 'PASS' : 'FAIL') + ' (' + r.cases.filter((c) => c.pass).length + '/' + r.cases.length + ')');
      for (const c of r.cases) console.log('  [' + (c.pass ? 'PASS' : 'FAIL') + '] ' + c.name + ': ' + c.detail);
    }
    return r.ok ? 0 : 1;
  }

  const images: Record<string, string> = {};
  let network: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--json') continue;
    if (a === '--network') { network = argv[++i]; continue; }
    if (a === '--image') {
      const kv = argv[++i] ?? '';
      const eq = kv.indexOf('=');
      if (eq <= 0) throw new Error('--image requires <label>=<image>, got ' + JSON.stringify(kv));
      images[kv.slice(0, eq)] = kv.slice(eq + 1);
      continue;
    }
    throw new Error('unknown argument: ' + a);
  }
  if (!Object.keys(images).length) {
    throw new Error('usage: runtime-parity.ts --selftest | --image <label>=<image> [--image ...] [--network <internal-net>] [--json]');
  }

  const results: Record<string, ImageProbeResult> = {};
  const probes: Record<string, RuntimeProbe> = {};
  const errors: string[] = [];
  for (const [label, image] of Object.entries(images)) {
    const res = probeImage(image, { network });
    results[label] = res;
    probes[label] = res.runtime;
    if (res.canary) {
      const c = checkLeakCanary(res.canary);
      if (!c.ok) errors.push(...c.errors.map((e) => label + ': ' + e));
    }
  }
  const parity = checkRuntimeParity(probes);
  errors.push(...parity.errors);
  const out = { ok: errors.length === 0, errors, results };
  if (json) console.log(JSON.stringify(out, null, 2));
  else {
    console.log('rpb-runtime-parity: ' + (out.ok ? 'PASS' : 'FAIL'));
    for (const [label, r] of Object.entries(results)) {
      console.log('  ' + label + ' (' + r.image + '): python3=' + r.runtime.tools.python3 + ' | go=' + r.runtime.tools.go + ' | node=' + r.runtime.tools.node + ' | git=' + r.runtime.tools.git + ' | gh_absent=' + r.runtime.gh_absent + (r.canary ? ' | canary=' + r.canary.raw : ''));
    }
    for (const e of errors) console.error('  ERROR: ' + e);
  }
  return out.ok ? 0 : 1;
}

if (import.meta.main) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (e) {
    process.stderr.write('runtime-parity: ' + (e as Error).message + '\n');
    process.exit(2);
  }
}
