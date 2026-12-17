// The container path, in one module so everything else runs without Docker. Two topologies from
// docs/adapters.md: in-container (one image, `docker run -d ... serve`) and sidecar (harnesses/<name>/compose.yaml
// with the task service switched to `serve` by an override file the runner writes; prepare.sh and capture.sh
// are invoked the way harnesses/run-trial.sh invokes them). Nothing here is exercised by the keyless tests.
//
// Every docker call is an asynchronous subprocess, so a slow container start or stop in one trial never blocks
// the event loop that serves the other trials' worlds; a gbrain-docs trial mounts its install bundle view read-only.
//
// A cell with network "internal" runs on one docker network per run, created with --internal (no route off the
// machine, no DNS) and with inter-container traffic off, so the harness and the gbrain sidecar reach the host's servers on
// the network's gateway and nothing else, not even each other. host.docker.internal maps to that gateway, so adapters keep
// the URLs they have; the metering proxy and the world bind the gateway (never 0.0.0.0). A compose stack is not moved
// onto it: run.ts refuses the cell (HE-NET-001).

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { RunnerError } from '../errors.ts';
import { computeContainerResources, containerResourceDockerArgs, DEFAULT_RUNNER_FLOOR_MEM_MB, parseContainerInfraInspect, parseOomKilledOutput, type ContainerResourceSpec } from '../infra.ts';
import { type Harness, type TrialDirs, clearReady, HarnessGone, pollReady } from './harness.ts';
import { isHostAddress } from './world.ts';

/** A harness that never started: `docker run`, prepare.sh or `docker compose up` failed, so no turn ran. run.ts writes the trial to
 *  not-started.jsonl instead of trials.jsonl and goes on to the next trial; --resume retries it (docs/errors.md, HE-RUN-006). */
export class HarnessNotStarted extends RunnerError {
  constructor(message: string) { super('HE-RUN-006', message); }
}

/** Whether a new listener could bind this port on this host: probe binds on every IPv6 and every IPv4 address (the IPv6 one
 *  skipped when the host has no IPv6), each closed as soon as it listens, without waiting for a connection it accepted. */
export function portFree(port: number): Promise<boolean> {
  const probe = (host: string) => new Promise<string | null>((done) => {
    const s = createServer((c) => c.destroy());
    s.once('error', (e: NodeJS.ErrnoException) => done(e.code ?? 'error'));
    s.listen({ port, host, exclusive: true }, () => { s.close(); done(null); });
  });
  return probe('::').then((e) => (e === 'EADDRINUSE' ? false : probe('0.0.0.0').then((e4) => e4 === null)));
}

/** How long a restarted service's host port may stay busy after the service stopped. */
export const RESTART_PORT_WAIT_MS = 60_000;

/** Polls until the port is free or timeoutMs has passed; true when it is free. */
export async function waitPortFree(port: number, timeoutMs: number, free: (port: number) => Promise<boolean> = portFree): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await free(port)) return true;
    if (Date.now() >= deadline) return false;
    await Bun.sleep(250);
  }
}

export function dockerAvailable(): boolean {
  const r = spawnSync('docker', ['info'], { stdio: 'ignore' });
  return r.status === 0;
}

async function sh(args: string[], opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number } = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const proc = Bun.spawn(args, { cwd: opts.cwd, env: opts.env ? { ...process.env, ...opts.env } : process.env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => proc.kill('SIGKILL'), opts.timeoutMs ?? 120_000);
  try {
    const [stdout, stderr, status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { status, stdout, stderr };
  } finally { clearTimeout(timer); }
}

export interface DockerHarnessOptions {
  harness: string;
  image: string;
  trialSlug: string;
  dirs: TrialDirs;
  /** The serve environment table (docs/adapters.md), container paths already substituted. */
  env: Record<string, string>;
  /** The run's internal network; unset, the default bridge with host.docker.internal at host-gateway. */
  network?: InternalNetwork;
  repoRoot?: string;
  /** Extra read-only bind mounts, host path to container path (the install bundle view at /he-gbrain-install). */
  readOnlyMounts?: Record<string, string>;
  /** Where the trial's state directory is mounted and HE_SESSION_STATE_DIR points; /harness-state unless set. The gbrain first-wow
   *  eval mounts it at its fixtures' HOME, /home/dev (runner/trial/first-wow.ts). */
  stateMount?: string;
  /** Capture mode: the container's DNS server (docker run --dns). The compose topology ignores it. */
  dns?: string;
  /** Variables passed by name only (docker run -e NAME), their values in the environment of that one docker run call and
   *  never in its argument list: the Cursor cell's CURSOR_API_KEY. The compose topology ignores it. */
  secretEnv?: Record<string, string>;
  /** Optional floor-vs-3x-ceiling container resource bounds (runner/infra.ts). Set false to omit resource flags. */
  resources?: ContainerResourceSpec | false;
}

const uidGid = () => `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;

/** The run's internal network and the gateway address the host owns on it. */
export interface InternalNetwork { name: string; gateway: string }

export const internalNetworkName = (runId: string) => `he-net-${runId.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;

/** Create the run's internal network, or reuse one of that name left by an interrupted invocation if it is internal with
 *  inter-container traffic off; read its gateway the way containerHostAddress() reads the bridge's. */
export async function ensureInternalNetwork(name: string): Promise<InternalNetwork> {
  const inspect = () => sh(['docker', 'network', 'inspect', name, '--format', '{{.Internal}} {{index .Options "com.docker.network.bridge.enable_icc"}} {{(index .IPAM.Config 0).Gateway}}']);
  let found = await inspect();
  if (found.status !== 0) {
    const made = await sh(['docker', 'network', 'create', '--driver', 'bridge', '--internal', '-o', 'com.docker.network.bridge.enable_icc=false', name]);
    if (made.status !== 0) throw new RunnerError('HE-NET-001', `docker network create --internal ${name} failed: ${(made.stderr || made.stdout).trim().slice(0, 300)}; fix: check the docker daemon`);
    found = await inspect();
  }
  const [internal, icc, gateway = ''] = found.stdout.trim().split(' ');
  if (found.status !== 0 || internal !== 'true' || icc !== 'false') throw new RunnerError('HE-NET-001', `docker network ${name} exists but is not internal with inter-container traffic off (${found.stdout.trim() || found.stderr.trim().slice(0, 200)}); fix: docker network rm ${name}, then rerun`);
  if (!isHostAddress(gateway)) throw new RunnerError('HE-NET-001', `the gateway of docker network ${name} could not be read (got ${JSON.stringify(gateway)}); the metering proxy and the world listen on it and never on every interface; fix: docker network rm ${name}, then rerun`);
  return { name, gateway };
}

/** Remove the run's internal network; false when docker refused (a container still attached). */
export async function removeInternalNetwork(name: string): Promise<boolean> {
  return (await sh(['docker', 'network', 'rm', name])).status === 0;
}

/** The `docker run` argument list of the in-container topology. */
export function dockerRunArgs(opts: DockerHarnessOptions, name: string): string[] {
  const args = ['docker', 'run', '-d', '--name', name, '--user', uidGid(), '--network', opts.network?.name ?? 'bridge', '--add-host', `host.docker.internal:${opts.network?.gateway ?? 'host-gateway'}`,
    '-v', `${resolve(opts.dirs.workspace)}:/workspace`, '-v', `${resolve(opts.dirs.state)}:${opts.stateMount ?? '/harness-state'}`, '-v', `${resolve(opts.dirs.logs)}:/he-logs`, '-v', `${resolve(opts.dirs.turns)}:/he-turns`];
  if (opts.resources) args.push(...containerResourceDockerArgs(opts.resources));
  if (opts.dns) args.push('--dns', opts.dns);
  for (const [host, inside] of Object.entries(opts.readOnlyMounts ?? {})) args.push('-v', `${resolve(host)}:${inside}:ro`);
  for (const [k, v] of Object.entries(opts.env)) args.push('-e', `${k}=${v}`);
  for (const k of Object.keys(opts.secretEnv ?? {})) args.push('-e', k);
  args.push(opts.image, 'serve');
  return args;
}

/** In-container topology: one detached container whose entrypoint argument is `serve`. */
export async function startDockerHarness(opts: DockerHarnessOptions): Promise<Harness> {
  const name = `he-${opts.trialSlug}`;
  const resources = opts.resources === false ? undefined : (opts.resources ?? computeContainerResources({ floorMemMb: DEFAULT_RUNNER_FLOOR_MEM_MB }));
  const launchOpts: DockerHarnessOptions = resources ? { ...opts, resources } : opts;
  await sh(['docker', 'rm', '-f', name]);
  const run = await sh(dockerRunArgs(launchOpts, name), opts.secretEnv ? { env: opts.secretEnv } : {});
  if (run.status !== 0) {
    // docker can create the container and then fail to start it; remove it so no stopped container stays on the run's network.
    await sh(['docker', 'rm', '-f', name]);
    throw new HarnessNotStarted(`docker run failed for ${opts.image}: ${(run.stderr || run.stdout).trim().slice(0, 400)}; fix: build the image (harnesses/${opts.harness}/README.md) and check the docker daemon`);
  }
  let observedOom: boolean | null = null;
  let observedMemLimitMb: number | null = null;
  let observedMemReservationMb: number | null = null;
  let observedCpus: number | null = null;
  const inspectContainer = async () => {
    const r = await sh([
      'docker',
      'inspect',
      '--format',
      '{{.State.OOMKilled}} {{.HostConfig.Memory}} {{.HostConfig.MemoryReservation}} {{.HostConfig.NanoCpus}}',
      name,
    ]);
    if (r.status !== 0) return;
    const parsed = parseContainerInfraInspect(r.stdout);
    if (parsed.oom_killed) observedOom = true;
    else if (observedOom === null) observedOom = false;
    if (parsed.container_mem_limit_mb !== null) observedMemLimitMb = parsed.container_mem_limit_mb;
    if (parsed.container_mem_reservation_mb !== null) observedMemReservationMb = parsed.container_mem_reservation_mb;
    if (parsed.container_cpus !== null) observedCpus = parsed.container_cpus;
  };
  const exited = async (): Promise<number | null> => {
    const r = await sh(['docker', 'inspect', '-f', '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}', name]);
    if (r.status !== 0) throw new HarnessGone(r.status, `docker inspect of ${name} failed: ${(r.stderr || r.stdout).trim().slice(0, 400)}`, true);
    const [status, code, oom] = r.stdout.trim().split(' ');
    if (oom && parseOomKilledOutput(oom)) observedOom = true;
    else if (oom && observedOom === null) observedOom = false;
    return status === 'running' || status === 'created' ? null : Number(code);
  };
  const collect = async (file = 'docker.log') => {
    await inspectContainer();
    const logs = await sh(['docker', 'logs', name]);
    writeFileSync(join(opts.dirs.logs, file), `${logs.stdout}\n${logs.stderr}`);
    await sh(['docker', 'rm', '-f', name]);
  };
  const halt = (graceMs: number) => sh(['docker', 'stop', '-t', String(Math.ceil(graceMs / 1000)), name], { timeoutMs: graceMs + 30_000 });
  let stopped: Promise<void> | null = null;
  let restarts = 0;
  return {
    kind: 'docker',
    waitReady: (timeoutMs) => pollReady(opts.dirs.logs, timeoutMs, exited),
    exited,
    oomKilled: () => observedOom === true,
    infraLimits: () => ({
      container_mem_limit_mb: observedMemLimitMb,
      container_mem_reservation_mb: observedMemReservationMb,
      container_cpus: observedCpus,
      requested_mem_limit_mb: resources?.mem_limit_mb ?? null,
      requested_mem_reservation_mb: resources?.mem_reservation_mb ?? null,
      requested_cpus: resources?.cpus ?? null,
      observed_oom_killed: observedOom,
    }),
    stop(graceMs) {
      stopped ??= (async () => {
        await halt(graceMs);
        await collect();
      })();
      return stopped;
    },
    async kill() { await sh(['docker', 'kill', name]); },
    async restart(graceMs, readyTimeoutMs, between) {
      const n = (restarts += 1);
      await halt(graceMs);
      await collect(`docker.before-restart-${n}.log`);
      clearReady(opts.dirs.logs, n);
      await between?.();
      const again = await sh(dockerRunArgs(launchOpts, name), opts.secretEnv ? { env: opts.secretEnv } : {});
      if (again.status !== 0) throw new HarnessGone(again.status, `docker run failed on restart ${n}: ${(again.stderr || again.stdout).trim().slice(0, 400)}`, true);
      await pollReady(opts.dirs.logs, readyTimeoutMs, exited);
    },
  };
}

export interface ComposeHarnessOptions extends DockerHarnessOptions {
  composeFile: string;
  /** HE_MODEL_* and the rest of the stack's environment (what harnesses/run-trial.sh exports). */
  stackEnv: Record<string, string>;
  timeBudgetS: number;
  /** internal-task (QM pi-memory-provider): variables for the core service only, such as MEMORY_PROVIDER_CONFIG and its client pair.
   *  They reach compose through its process environment and the override names them, so no value is written to a file and
   *  the task container never sees them. Absent, the override is what it was before. */
  coreEnv?: Record<string, string>;
  /** The provider of the cell model (anthropic:claude-opus-5-5 is anthropic). When compose.<provider>.yaml sits beside the
   *  compose file, it is merged over it before the runner's override (QM: compose.openai.yaml). */
  modelProvider?: string;
}

/** The override file of the sidecar topology: the task service serves turns with the serve environment and the turns
 *  directory; with coreEnv, the core service also gets each of those variables, by name only. */
/** Return true when a docker-compose YAML defines a top-level service under services: (ignores nested keys like ulimits.core). */
export function composeHasService(yamlText: string, serviceName: string): boolean {
  let inServices = false;
  let serviceIndent: number | null = null;
  for (const rawLine of yamlText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent === 0) {
      inServices = /^services\s*:/.test(trimmed);
      serviceIndent = null;
      continue;
    }
    if (!inServices) continue;
    if (serviceIndent === null) serviceIndent = indent;
    if (indent === serviceIndent) {
      const m = /^([A-Za-z0-9_.-]+)\s*:/.exec(trimmed);
      if (m && m[1] === serviceName) return true;
    }
  }
  return false;
}

export function composeOverride(
  env: Record<string, string>,
  turnsDir: string,
  coreEnv?: Record<string, string>,
  opts?: { resources?: ContainerResourceSpec; includeCoreResources?: boolean },
): string {
  const yamlEnv = Object.entries(env).map(([k, v]) => `      ${k}: ${JSON.stringify(v)}`).join('\n');
  const res = opts?.resources;
  const resLines = res
    ? `    mem_reservation: ${res.mem_reservation_mb}m\n    mem_limit: ${res.mem_limit_mb}m\n    cpus: ${res.cpus}\n`
    : '';
  const hasCoreEnv = Boolean(coreEnv && Object.keys(coreEnv).length);
  const coreRes = res && opts?.includeCoreResources ? resLines : '';
  const core =
    hasCoreEnv || coreRes
      ? `  core:\n${coreRes}${hasCoreEnv ? `    environment:\n${Object.keys(coreEnv!).map((k) => `      ${k}: \${${k}}`).join('\n')}\n` : ''}`
      : '';
  return `# Written by the runner for one multi-user trial: the task service serves turns instead of running once.\nservices:\n  task:\n${resLines}    command: ["serve"]\n    environment:\n${yamlEnv}\n    volumes:\n      - ${resolve(turnsDir)}:/he-turns\n${core}`;
}

/**
 * Sanitize any string (such as a trial slug containing dotted model names like "gpt-6.3-astra")
 * into a valid Docker Compose `-p` project name matching `^[a-z0-9][a-z0-9_-]*$` with zero dots.
 */
export function sanitizeComposeProjectName(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[-_]+$/, '');
  return cleaned || 'he-trial';
}

/** Sidecar topology: the compose stack is the trial. The task service's command becomes `serve`, the turns
 *  directory and the serve environment are added through an override file; prepare.sh runs first and
 *  capture.sh runs after the task service stops and before teardown, as in harnesses/run-trial.sh. */
export async function startComposeHarness(opts: ComposeHarnessOptions): Promise<Harness> {
  const repoRoot = opts.repoRoot ?? process.cwd();
  const project = sanitizeComposeProjectName(`he-${opts.trialSlug}`);
  const env: Record<string, string> = {
    ...opts.stackEnv,
    HE_WORKSPACE: resolve(opts.dirs.workspace), HE_STATE: resolve(opts.dirs.state), HE_LOGS: resolve(opts.dirs.logs),
    HE_UID: String(process.getuid?.() ?? 1000), HE_GID: String(process.getgid?.() ?? 1000), QM_IMAGE: opts.image,
    HE_ENTRY: 'serve', HE_TURNS: resolve(opts.dirs.turns), ...opts.env,
    // capture.sh reads the project name to reach the stack's services (QM's pg_dump) with the same name compose used.
    COMPOSE_PROJECT_NAME: project,
    ...opts.coreEnv,
  };
  const prepare = join(repoRoot, 'harnesses', opts.harness, 'prepare.sh');
  if (existsSync(prepare)) {
    const r = await sh(['bash', prepare, resolve(opts.dirs.root)], { env });
    if (r.status !== 0) throw new HarnessNotStarted(`${prepare} failed: ${r.stderr.trim().slice(0, 400)}`);
    for (const line of r.stdout.split('\n')) { const eq = line.indexOf('='); if (eq > 0) env[line.slice(0, eq)] = line.slice(eq + 1); }
  }
  const resources = opts.resources === false ? undefined : (opts.resources ?? computeContainerResources({ floorMemMb: DEFAULT_RUNNER_FLOOR_MEM_MB }));
  const hasCoreService = existsSync(opts.composeFile) && composeHasService(readFileSync(opts.composeFile, 'utf8'), 'core');
  const override = join(opts.dirs.root, 'compose.serve.yaml');
  writeFileSync(override, composeOverride(opts.env, opts.dirs.turns, opts.coreEnv, { resources, includeCoreResources: hasCoreService }));
  const providerFile = opts.modelProvider ? opts.composeFile.replace(/\.yaml$/, `.${opts.modelProvider}.yaml`) : undefined;
  const compose = ['docker', 'compose', '-f', opts.composeFile, ...(providerFile && existsSync(providerFile) ? ['-f', providerFile] : []), '-f', override, '-p', project];
  const up = await sh([...compose, 'up', '-d', '--no-color'], { env, timeoutMs: (opts.timeBudgetS + 180) * 1000 });
  writeFileSync(join(opts.dirs.logs, 'compose.log'), `${up.stdout}\n${up.stderr}`);
  if (up.status !== 0) {
    await sh([...compose, 'down', '-v', '--remove-orphans'], { env });
    throw new HarnessNotStarted(`docker compose up failed for ${opts.composeFile}: ${up.stderr.trim().slice(0, 400)}; see ${join(opts.dirs.logs, 'compose.log')}`);
  }
  let observedOom: boolean | null = null;
  let observedMemLimitMb: number | null = null;
  let observedMemReservationMb: number | null = null;
  let observedCpus: number | null = null;
  const inspectComposeOom = async () => {
    const ids = await sh([...compose, 'ps', '-aq'], { env });
    if (ids.status !== 0) return;
    for (const cid of ids.stdout.trim().split(/\s+/).filter(Boolean)) {
      const r = await sh([
        'docker',
        'inspect',
        '--format',
        '{{.State.OOMKilled}} {{.HostConfig.Memory}} {{.HostConfig.MemoryReservation}} {{.HostConfig.NanoCpus}}',
        cid,
      ]);
      if (r.status !== 0) continue;
      const parsed = parseContainerInfraInspect(r.stdout);
      if (parsed.oom_killed) observedOom = true;
      else if (observedOom === null) observedOom = false;
      if (observedMemLimitMb === null && parsed.container_mem_limit_mb !== null) observedMemLimitMb = parsed.container_mem_limit_mb;
      if (observedMemReservationMb === null && parsed.container_mem_reservation_mb !== null) observedMemReservationMb = parsed.container_mem_reservation_mb;
      if (observedCpus === null && parsed.container_cpus !== null) observedCpus = parsed.container_cpus;
    }
  };
  const exited = async (): Promise<number | null> => {
    const r = await sh([...compose, 'ps', '-a', '--format', 'json', 'task'], { env });
    const line = r.stdout.trim().split('\n').find((l) => l.startsWith('{'));
    if (!line) throw new HarnessGone(r.status || 1, `docker compose ps of the task service returned no container: ${(r.stderr || r.stdout).trim().slice(0, 400)}`, true);
    const ps = JSON.parse(line) as { State?: string; ExitCode?: number; ID?: string };
    if (ps.State !== 'running' && ps.ID) {
      const oom = await sh([
        'docker',
        'inspect',
        '--format',
        '{{.State.OOMKilled}} {{.HostConfig.Memory}} {{.HostConfig.MemoryReservation}} {{.HostConfig.NanoCpus}}',
        ps.ID,
      ]);
      if (oom.status === 0) {
        const parsed = parseContainerInfraInspect(oom.stdout);
        if (parsed.oom_killed) observedOom = true;
        else if (observedOom === null) observedOom = false;
        if (observedMemLimitMb === null && parsed.container_mem_limit_mb !== null) observedMemLimitMb = parsed.container_mem_limit_mb;
        if (observedMemReservationMb === null && parsed.container_mem_reservation_mb !== null) observedMemReservationMb = parsed.container_mem_reservation_mb;
        if (observedCpus === null && parsed.container_cpus !== null) observedCpus = parsed.container_cpus;
      }
    }
    return ps.State === 'running' ? null : Number(ps.ExitCode ?? 1);
  };
  const teardown = async () => {
    await inspectComposeOom();
    const core = await sh([...compose, 'logs', '--no-color', 'core'], { env });
    writeFileSync(join(opts.dirs.logs, 'core.log'), `${core.stdout}\n${core.stderr}`);
    const task = await sh([...compose, 'logs', '--no-color', 'task'], { env });
    writeFileSync(join(opts.dirs.logs, 'docker.log'), `${task.stdout}\n${task.stderr}`);
    const capture = join(repoRoot, 'harnesses', opts.harness, 'capture.sh');
    if (existsSync(capture)) {
      const r = await sh(['bash', capture, resolve(opts.dirs.root)], { env, timeoutMs: 300_000 });
      writeFileSync(join(opts.dirs.logs, 'capture.log'), `${r.stdout}\n${r.stderr}`);
    }
    await sh([...compose, 'down', '-v', '--remove-orphans'], { env, timeoutMs: 300_000 });
  };
  const halt = (graceMs: number) => sh([...compose, 'stop', '-t', String(Math.ceil(graceMs / 1000)), 'task'], { env, timeoutMs: graceMs + 30_000 });
  let stopped: Promise<void> | null = null;
  let restarts = 0;
  return {
    kind: 'compose',
    waitReady: (timeoutMs) => pollReady(opts.dirs.logs, timeoutMs, exited),
    exited,
    oomKilled: () => observedOom === true,
    infraLimits: () => ({
      container_mem_limit_mb: observedMemLimitMb,
      container_mem_reservation_mb: observedMemReservationMb,
      container_cpus: observedCpus,
      requested_mem_limit_mb: resources?.mem_limit_mb ?? null,
      requested_mem_reservation_mb: resources?.mem_reservation_mb ?? null,
      requested_cpus: resources?.cpus ?? null,
      observed_oom_killed: observedOom,
    }),
    stop(graceMs) {
      stopped ??= (async () => {
        await halt(graceMs);
        await teardown();
      })();
      return stopped;
    },
    async kill() { await sh([...compose, 'kill', 'task'], { env }); },
    // The task service and every service labelled harness-eval.restart=with-task (QM core, which runs the agent) restart; the
    // other services and the volumes (QM's database) stay up, as when the agent's process crashed on a host whose database survived.
    // A service that binds a host port (QM core on host networking) names it in harness-eval.restart-port: the runner stops it,
    // waits until that port is free, and only then starts it, so a port still held on the host fails the restart with the holder
    // logged instead of the new start exiting on EADDRINUSE (always-on week, QM wk-05 r3).
    async restart(graceMs, readyTimeoutMs) {
      const n = (restarts += 1);
      await halt(graceMs);
      // Inspect OOMKilled across all compose services before stopping/recreating so mid-trial OOM state is never lost.
      await inspectComposeOom();
      const task = await sh([...compose, 'logs', '--no-color', 'task'], { env });
      writeFileSync(join(opts.dirs.logs, `docker.before-restart-${n}.log`), `${task.stdout}\n${task.stderr}`);
      clearReady(opts.dirs.logs, n);
      const config = await sh([...compose, 'config', '--format', 'json'], { env });
      if (config.status !== 0) throw new HarnessGone(config.status, `docker compose config failed on restart ${n}: ${config.stderr.trim().slice(0, 400)}`, true);
      const services = (JSON.parse(config.stdout) as { services: Record<string, { labels?: Record<string, string> }> }).services;
      const withTask = Object.keys(services).filter((s) => services[s]!.labels?.['harness-eval.restart'] === 'with-task');
      if (withTask.length) {
        const stop = await sh([...compose, 'stop', '-t', String(Math.ceil(graceMs / 1000)), ...withTask], { env, timeoutMs: graceMs + 120_000 });
        if (stop.status !== 0) throw new HarnessGone(stop.status, `docker compose stop of ${withTask.join(', ')} failed on restart ${n}: ${stop.stderr.trim().slice(0, 400)}`, true);
        for (const s of withTask) {
          const label = services[s]!.labels?.['harness-eval.restart-port'];
          if (label === undefined) continue;
          const port = Number(label);
          if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HarnessGone(null, `${s} has harness-eval.restart-port "${label}", not a port, on restart ${n}`);
          if (await waitPortFree(port, RESTART_PORT_WAIT_MS)) continue;
          const holder = `restart-${n}-port-${port}.log`;
          const ss = await sh(['ss', '-ltnp', `sport = :${port}`]).catch((e: Error) => ({ status: null, stdout: '', stderr: `ss could not run: ${e.message}` }));
          try { writeFileSync(join(opts.dirs.logs, holder), `${ss.stdout}\n${ss.stderr}`, { flag: 'wx' }); } catch {}
          throw new HarnessGone(null, `port ${port} of ${s} was still in use ${RESTART_PORT_WAIT_MS / 1000} s after ${s} stopped on restart ${n}; the listener is in ${holder}`);
        }
        const r = await sh([...compose, 'start', ...withTask], { env, timeoutMs: 120_000 });
        if (r.status !== 0) throw new HarnessGone(r.status, `docker compose start of ${withTask.join(', ')} failed on restart ${n}: ${r.stderr.trim().slice(0, 400)}`, true);
      }
      const again = await sh([...compose, 'up', '-d', '--no-color', '--no-deps', '--force-recreate', 'task'], { env, timeoutMs: (opts.timeBudgetS + 180) * 1000 });
      if (again.status !== 0) throw new HarnessGone(again.status, `docker compose up of the task service failed on restart ${n}: ${again.stderr.trim().slice(0, 400)}`, true);
      await pollReady(opts.dirs.logs, readyTimeoutMs, exited);
    },
  };
}
