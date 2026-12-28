// The Docker endpoint of QM core (compose.yaml, service docker-gate). QM's local sandbox backend drives the docker CLI
// (src/sandbox/local-sandbox.ts and docker-exec.ts at the pin); this process holds the host's Docker socket for it and
// carries out only what that backend does: one kind of container (the trial's sandbox image with the scope's own home
// volume, its own network and one loopback port), its volume, its network, and their start, stop, inspect and removal.
// Nothing core sends is passed on: every request to Docker is built here from checked parts. The rest is refused and
// logged. QM's other use of Docker, publishing an app, is refused (README.md, "What core can do with Docker").
import http from 'node:http';
import { rmSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const LISTEN = process.env.GATE_SOCKET || '/gate/docker.sock';
const DOCKER = process.env.GATE_DOCKER || '/var/run/docker.sock';
const IMAGE = process.env.LOCAL_SANDBOX_IMAGE;
const CORE = process.env.QM_CORE_CONTAINER || null;
const ORG = 'harness-eval';
const MAX_BODY = 64 * 1024;
const SLUG = '[a-z0-9][a-z0-9-]{0,63}';
const BOX = new RegExp(`^qm-(?:sbx|scratch)-(${SLUG})$`);
const NET = new RegExp(`^qm-net-${SLUG}$`);
const VOLUME = new RegExp(`^qm-home-${SLUG}$`);
const PORT = { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '0' }] };
const HOSTS = ['host.docker.internal:host-gateway'];

class Refused extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const deny = (why) => { throw new Refused(403, why); };
const missing = (what) => { throw new Refused(404, what); };

/** The values the docker CLI sends for an option nobody set. */
const unset = (key, v) =>
  v === null || v === '' || v === 0 || v === false || (key === 'MemorySwappiness' && v === -1) ||
  (key === 'RestartPolicy' && isDeepStrictEqual(v, { Name: 'no', MaximumRetryCount: 0 })) ||
  (typeof v === 'object' && Object.entries(v).every(([k, x]) => unset(k, x)));
const onlyKnown = (body, known) => {
  for (const [k, v] of Object.entries(body)) if (!known.includes(k) && !unset(k, v)) deny(`option ${k}`);
};
const amount = (v, name) => (v === undefined || (Number.isSafeInteger(v) && v >= 0) ? v || 0 : deny(name));

function containerBody(name, body) {
  const slug = BOX.exec(name)?.[1] ?? deny('container name');
  const host = body.HostConfig ?? {}, labels = body.Labels ?? {}, exposed = body.ExposedPorts ?? {};
  onlyKnown(body, ['Image', 'Labels', 'ExposedPorts', 'HostConfig', 'NetworkingConfig']);
  onlyKnown(host, ['Binds', 'NetworkMode', 'PortBindings', 'CapDrop', 'ExtraHosts', 'NanoCpus', 'Memory']);
  onlyKnown(body.NetworkingConfig ?? {}, []);
  if (body.Image !== IMAGE) deny('image');
  const { 'qm.scope': scope, ...fixed } = labels;
  if (!isDeepStrictEqual(fixed, { 'qm.sandbox': '1', 'qm.org': ORG, agent_env: 'dev' }) || !(scope === undefined || typeof scope === 'string')) deny('labels');
  if (host.NetworkMode !== `qm-net-${slug}`) deny('network');
  const home = [`qm-home-${slug}:/root`];
  if (host.Binds && !isDeepStrictEqual(host.Binds, home)) deny('mount');
  const published = Object.keys(host.PortBindings ?? {}).length > 0;
  if (published && !isDeepStrictEqual(host.PortBindings, PORT)) deny('port');
  if (Object.keys(exposed).some((p) => p !== '8080/tcp')) deny('port');
  if (!isDeepStrictEqual(host.CapDrop, ['CAP_NET_RAW'])) deny('capabilities');
  if (!isDeepStrictEqual(host.ExtraHosts, HOSTS)) deny('host names');
  return {
    Image: IMAGE, Labels: labels, ...(published ? { ExposedPorts: { '8080/tcp': {} } } : {}),
    HostConfig: {
      NetworkMode: host.NetworkMode, CapDrop: ['CAP_NET_RAW'], ExtraHosts: HOSTS, MemorySwappiness: -1, RestartPolicy: { Name: 'no' },
      ...(host.Binds ? { Binds: home } : {}), ...(published ? { PortBindings: PORT } : {}),
      NanoCpus: amount(host.NanoCpus, 'cpus'), Memory: amount(host.Memory, 'memory'),
    },
  };
}

function networkBody(body) {
  onlyKnown(body, ['Name', 'Driver', 'IPAM', 'Internal']);
  if (typeof body.Name !== 'string' || !NET.test(body.Name) || (body.Driver && body.Driver !== 'bridge')) deny('network');
  onlyKnown(body.IPAM ?? {}, ['Driver']);
  if (!['default', '', undefined].includes(body.IPAM?.Driver)) deny('network addresses');
  if (CORE && body.Internal !== true) deny('network that is not internal');
  return { Name: body.Name, Driver: 'bridge', Internal: body.Internal === true };
}

function volumeBody(body) {
  onlyKnown(body, ['Name', 'Driver']);
  if (typeof body.Name !== 'string' || !VOLUME.test(body.Name) || (body.Driver && body.Driver !== 'local')) deny('volume');
  return { Name: body.Name, Driver: 'local' };
}

/** Attaching a network to core itself: only for the stack that names its core container (gstack/qm-stack.ts). */
function connectBody(verb, body) {
  onlyKnown(body, ['Container', 'EndpointConfig', 'Force']);
  onlyKnown(body.EndpointConfig ?? {}, []);
  if (!CORE || body.Container !== CORE) deny('container');
  return { Container: CORE, ...(verb === 'disconnect' ? { Force: body.Force === true } : {}) };
}

const upstream = (method, path, body) => new Promise((resolve, reject) => {
  const text = body === undefined ? '' : JSON.stringify(body);
  const headers = body === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) };
  http.request({ socketPath: DOCKER, method, path, headers, agent: false }, resolve).on('error', reject).end(text);
});
const read = async (stream, max) => {
  const parts = [];
  let size = 0;
  for await (const c of stream) {
    size += c.length;
    if (size > max) deny('body size');
    parts.push(c);
  }
  return Buffer.concat(parts).toString('utf8');
};

/** The id of a sandbox container, so the next call reaches the container that was checked. */
async function sandboxId(api, ref) {
  const r = await upstream('GET', `${api}/containers/${ref}/json`);
  const c = JSON.parse(await read(r, 4 * 1024 * 1024));
  if (r.statusCode !== 200 && r.statusCode !== 404) throw new Error(`docker answered ${r.statusCode}: ${c.message}`);
  if (!BOX.test(String(c.Name).slice(1)) || c.Config?.Labels?.['qm.sandbox'] !== '1' || c.Config.Labels['qm.org'] !== ORG) missing(`No such container: ${ref}`);
  return c.Id;
}

/** In the stack that names its core container every sandbox network is internal, one left by an earlier run included. */
async function internalOnly(api, name) {
  if (!CORE) return;
  const r = await upstream('GET', `${api}/networks/${name}`);
  const n = JSON.parse(await read(r, 4 * 1024 * 1024));
  if (r.statusCode === 404) missing(`network ${name} not found`);
  if (n.Internal !== true) deny('network that is not internal');
}

/** The request to make of Docker for one of core's, as [method, path, body]. */
async function translate(method, target, body) {
  const [path, query = ''] = target.split('?', 2);
  const q = new URLSearchParams(query);
  const flag = (name) => (['1', 'true'].includes(q.get(name)) ? `?${name}=1` : '');
  if (path === '/_ping' && (method === 'GET' || method === 'HEAD')) return [method, path];
  const [, api, rest] = /^(\/v1\.\d{2,3})(\/[A-Za-z0-9._:@/-]+)$/.exec(path) ?? deny('path');
  const json = () => {
    let v;
    try { v = JSON.parse(body); } catch { deny('body'); }
    return v && typeof v === 'object' && !Array.isArray(v) ? v : deny('body');
  };
  let m;
  switch (method) {
    case 'GET':
      if (rest === '/version') return [method, api + rest];
      if (rest === `/images/${IMAGE}/json`) return [method, api + rest];
      if ((m = /^\/volumes\/([^/]+)$/.exec(rest)) && VOLUME.test(m[1])) return [method, api + rest];
      if ((m = /^\/networks\/([^/]+)$/.exec(rest)) && NET.test(m[1])) return [method, api + rest];
      if ((m = /^\/containers\/([A-Za-z0-9][A-Za-z0-9_.-]*)\/json$/.exec(rest))) return [method, `${api}/containers/${await sandboxId(api, m[1])}/json`];
      if (rest === '/containers/json' && CORE && q.get('filters') === JSON.stringify({ name: { [CORE]: true } })) {
        return [method, `${api}${rest}?all=1&filters=${encodeURIComponent(JSON.stringify({ name: { [`^/${CORE}$`]: true } }))}`];
      }
      return missing(`not available to QM core: ${rest}`);
    case 'POST':
      if (rest === '/containers/create') {
        const name = q.get('name') ?? '';
        const made = containerBody(name, json());
        await internalOnly(api, made.HostConfig.NetworkMode);
        return [method, `${api}${rest}?name=${name}`, made];
      }
      if (rest === '/networks/create') return [method, api + rest, networkBody(json())];
      if (rest === '/volumes/create') return [method, api + rest, volumeBody(json())];
      if ((m = /^\/networks\/([^/]+)\/(connect|disconnect)$/.exec(rest)) && NET.test(m[1])) {
        const made = connectBody(m[2], json());
        if (m[2] === 'connect') await internalOnly(api, m[1]);
        return [method, api + rest, made];
      }
      if ((m = /^\/containers\/([A-Za-z0-9][A-Za-z0-9_.-]*)\/(start|stop|wait)$/.exec(rest))) {
        const id = await sandboxId(api, m[1]);
        const seconds = q.get('t');
        const extra = m[2] === 'stop' && /^\d{1,4}$/.test(seconds ?? '') ? `?t=${seconds}` : m[2] === 'wait' && q.get('condition') === 'next-exit' ? '?condition=next-exit' : '';
        return [method, `${api}/containers/${id}/${m[2]}${extra}`];
      }
      return deny('operation');
    case 'DELETE':
      if ((m = /^\/containers\/([A-Za-z0-9][A-Za-z0-9_.-]*)$/.exec(rest))) return [method, `${api}/containers/${await sandboxId(api, m[1])}${flag('force')}`];
      if ((m = /^\/networks\/([^/]+)$/.exec(rest)) && NET.test(m[1])) return [method, api + rest];
      if ((m = /^\/volumes\/([^/]+)$/.exec(rest)) && VOLUME.test(m[1])) return [method, api + rest + flag('force')];
      return deny('operation');
    default:
      return deny('method');
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const answer = await upstream(...(await translate(req.method, req.url, await read(req, MAX_BODY))));
    const headers = Object.fromEntries(Object.entries(answer.headers).filter(([k]) => !['connection', 'transfer-encoding', 'content-length'].includes(k)));
    res.writeHead(answer.statusCode, headers);
    res.flushHeaders();
    res.on('close', () => answer.destroy());
    answer.on('error', () => res.destroy());
    answer.pipe(res);
  } catch (e) {
    const status = e instanceof Refused ? e.status : 502;
    if (status !== 404) console.log(`docker-gate: refused ${req.method} ${JSON.stringify(req.url.slice(0, 300))}: ${e.message}`);
    if (res.headersSent) return void res.destroy();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: status === 403 ? `refused by harnesses/qm/docker-gate.mjs: ${e.message}` : e.message }));
  }
});

if (!IMAGE) throw new Error('docker-gate: LOCAL_SANDBOX_IMAGE is not set');
rmSync(LISTEN, { force: true });
process.umask(0);
server.listen(LISTEN);
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
