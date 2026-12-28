// harnesses/qm/docker-gate.mjs, keyless and without Docker: a stand-in Docker records what the gate sends it for the
// requests the docker CLI makes for QM's local sandbox backend (recorded with Docker CLI 29 at the QM pin).
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const GATE = resolve(import.meta.dir, '..', 'harnesses/qm/docker-gate.mjs');
const dir = mkdtempSync(join(tmpdir(), 'qm-gate-'));
/** The default stack's gate, and that of the stack that names its core container and keeps every network internal. */
const plain = join(dir, 'gate.sock');
const internal = join(dir, 'gate-internal.sock');
const ID = 'a'.repeat(64);
const LABELS = { agent_env: 'dev', 'qm.org': 'harness-eval', 'qm.sandbox': '1', 'qm.scope': 'personal:U1' };
let sent: Array<{ method: string; url: string; body: unknown }> = [];
let gates: Array<ReturnType<typeof Bun.spawn>> = [];

const docker = http.createServer(async (req, res) => {
  let text = '';
  for await (const part of req) text += part;
  sent.push({ method: req.method!, url: req.url!, body: text ? JSON.parse(text) : null });
  res.setHeader('content-type', 'application/json');
  if (req.url!.endsWith('/networks/qm-net-u1')) return void res.end(JSON.stringify({ Name: 'qm-net-u1', Internal: true }));
  if (req.url!.endsWith('/networks/qm-net-open')) return void res.end(JSON.stringify({ Name: 'qm-net-open', Internal: false }));
  const own = req.url!.includes('/containers/qm-sbx-u1/') || req.url!.includes(ID);
  res.end(JSON.stringify(own ? { Id: ID, Name: '/qm-sbx-u1', Config: { Labels: LABELS } } : { Id: 'b'.repeat(64), Name: '/pg', Config: { Labels: {} } }));
});

const call = (method: string, path: string, body?: unknown, socket = plain) => new Promise<{ status: number; json: any }>((done, fail) => {
  const text = body === undefined ? '' : JSON.stringify(body);
  http.request({ socketPath: socket, method, path: `/v1.51${path}`, headers: text ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) } : {} }, async (res) => {
    let answer = '';
    for await (const part of res) answer += part;
    done({ status: res.statusCode!, json: answer ? JSON.parse(answer) : null });
  }).on('error', fail).end(text);
});

/** `docker run -d --name qm-sbx-u1 ...` as the CLI puts it on the wire, options nobody set included. */
const createBody = () => ({
  Hostname: '', User: '', Env: null, Cmd: null, Entrypoint: null, Volumes: {}, Tty: false, Image: 'sandbox:dev', Labels: LABELS, ExposedPorts: { '8080/tcp': {} },
  HostConfig: {
    Binds: ['qm-home-u1:/root'], NetworkMode: 'qm-net-u1', PortBindings: { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '0' }] }, RestartPolicy: { Name: 'no', MaximumRetryCount: 0 },
    CapAdd: null, CapDrop: ['CAP_NET_RAW'], ExtraHosts: ['host.docker.internal:host-gateway'], Privileged: false, ConsoleSize: [0, 0], LogConfig: { Type: '', Config: {} },
    Memory: 4294967296, NanoCpus: 2000000000, MemorySwappiness: -1, OomKillDisable: false,
  },
  NetworkingConfig: { EndpointsConfig: {} },
});

beforeAll(async () => {
  await new Promise<void>((done) => docker.listen(join(dir, 'docker.sock'), done));
  gates = [[plain, ''], [internal, 'core-1']].map(([socket, core]) => Bun.spawn(['node', GATE], {
    env: { PATH: process.env.PATH!, GATE_SOCKET: socket!, GATE_DOCKER: join(dir, 'docker.sock'), LOCAL_SANDBOX_IMAGE: 'sandbox:dev', QM_CORE_CONTAINER: core! }, stdout: 'ignore',
  }));
  for (let i = 0; i < 100 && !(existsSync(plain) && existsSync(internal)); i++) await Bun.sleep(50);
});
afterAll(() => {
  for (const gate of gates) gate.kill();
  docker.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => { sent = []; });

describe('what QM needs arrives', () => {
  test('a sandbox is made with every setting QM gave it', async () => {
    expect((await call('POST', '/containers/create?name=qm-sbx-u1', createBody())).status).toBe(200);
    expect(sent).toEqual([{
      method: 'POST', url: '/v1.51/containers/create?name=qm-sbx-u1',
      body: {
        Image: 'sandbox:dev', Labels: LABELS, ExposedPorts: { '8080/tcp': {} },
        HostConfig: {
          NetworkMode: 'qm-net-u1', CapDrop: ['CAP_NET_RAW'], ExtraHosts: ['host.docker.internal:host-gateway'], MemorySwappiness: -1, RestartPolicy: { Name: 'no' },
          Binds: ['qm-home-u1:/root'], PortBindings: { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '0' }] }, NanoCpus: 2000000000, Memory: 4294967296,
        },
      },
    }]);
  });
  test('its network, internal or not, and its volume', async () => {
    await call('POST', '/networks/create', { Name: 'qm-net-u1', Driver: 'bridge', IPAM: { Driver: 'default', Options: {}, Config: [] }, Internal: false, Options: {}, Labels: {} });
    await call('POST', '/networks/create', { Name: 'qm-net-u1', Driver: 'bridge', Internal: true }, internal);
    await call('POST', '/volumes/create', { Name: 'qm-home-u1', Driver: 'local', DriverOpts: {}, Labels: {} });
    expect(sent.map((s) => s.body)).toEqual([
      { Name: 'qm-net-u1', Driver: 'bridge', Internal: false },
      { Name: 'qm-net-u1', Driver: 'bridge', Internal: true },
      { Name: 'qm-home-u1', Driver: 'local' },
    ]);
  });
  test('start, stop and removal reach the sandbox by its id', async () => {
    await call('POST', '/containers/qm-sbx-u1/start');
    await call('POST', '/containers/qm-sbx-u1/stop?t=5');
    await call('DELETE', '/containers/qm-sbx-u1?force=1&v=1');
    expect(sent.filter((s) => s.method !== 'GET').map((s) => `${s.method} ${s.url}`)).toEqual([
      `POST /v1.51/containers/${ID}/start`, `POST /v1.51/containers/${ID}/stop?t=5`, `DELETE /v1.51/containers/${ID}?force=1`,
    ]);
  });
  test('core joins a sandbox network when the stack names its core container', async () => {
    await call('POST', '/networks/qm-net-u1/connect', { Container: 'core-1', EndpointConfig: {} }, internal);
    expect(sent.at(-1)).toEqual({ method: 'POST', url: '/v1.51/networks/qm-net-u1/connect', body: { Container: 'core-1' } });
  });
});

describe('the rest is refused with a reason', () => {
  test('an option the gate does not know, by name', async () => {
    const body = createBody() as Record<string, any>;
    body.HostConfig.ShmSize = 1024;
    expect(await call('POST', '/containers/create?name=qm-sbx-u1', body)).toEqual({ status: 403, json: { message: 'refused by harnesses/qm/docker-gate.mjs: option ShmSize' } });
    expect(sent).toEqual([]);
  });
  test('a container that is no sandbox', async () => {
    expect(await call('GET', '/containers/pg/json')).toEqual({ status: 404, json: { message: 'No such container: pg' } });
    expect((await call('POST', '/containers/pg/stop')).status).toBe(404);
    expect(sent.filter((s) => s.method !== 'GET')).toEqual([]);
  });
  test('in the internal stack, a network that is not internal', async () => {
    const body = createBody();
    body.HostConfig.NetworkMode = 'qm-net-open';
    body.HostConfig.Binds = ['qm-home-open:/root'];
    const refused = { status: 403, json: { message: 'refused by harnesses/qm/docker-gate.mjs: network that is not internal' } };
    expect(await call('POST', '/networks/create', { Name: 'qm-net-u1', Driver: 'bridge', Internal: false }, internal)).toEqual(refused);
    expect(await call('POST', '/networks/qm-net-open/connect', { Container: 'core-1' }, internal)).toEqual(refused);
    expect(await call('POST', '/containers/create?name=qm-sbx-open', body, internal)).toEqual(refused);
    expect(sent.filter((s) => s.method !== 'GET')).toEqual([]);
  });
});
