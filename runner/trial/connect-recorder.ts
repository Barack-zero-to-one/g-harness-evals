// The recorder of a connect trial: it stands at the product's public address, with a certificate from an authority made for this
// one trial, passes every request on to the product's own server and writes down what happened. The judge reads this log, not what
// the assistant says. It shortens the access tokens' life: a token answers only for ttl seconds, after which the product gets it
// replaced by one it doesn't know and refuses it in its own way, so an assistant has to renew the way it would an hour later.
//
// The log holds no credential: a token is named by the first characters of its hash, and query strings are left out. Every
// token, code, cookie and sign-in parameter seen is kept in memory as a secret for the scrub (runner/trial/install.ts).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RunnerError } from '../errors.ts';
import type { ProductServer } from './connect-product.ts';

export interface ConnectLine {
  at: string;
  who: 'assistant' | 'person';
  method: string;
  path: string;
  status: number;
  /** MCP: the JSON-RPC method, and the tool of a tools/call. */
  rpc?: string;
  tool?: string;
  /** The access token the request carried, by hash, and the grant that issued it. */
  token?: string;
  grant?: 'authorization_code' | 'refresh_token' | 'unknown';
  /** The request carried a token past its life. */
  expired?: true;
  /** A token request's own grant type. */
  asked?: string;
  /** The response to a signed-in request held the planted value, or the value planted for another run. */
  value?: true;
  other_value?: true;
}

export interface Recorder {
  port: number;
  /** The certificate bundle a container needs: this machine's authorities and the trial's own. */
  bundle: string;
  ca: string;
  lines: ConnectLine[];
  secrets: Set<string>;
  authorizePath: string;
  /** When the last access token issued so far runs out. */
  expiresAt(): number;
  /** A request of the person's browser. */
  person(url: string, init?: { method?: string; body?: URLSearchParams }): Promise<Response>;
  stop(): Promise<void>;
}

const id = (token: string) => createHash('sha256').update(token).digest('hex').slice(0, 10);
const HOP = ['connection', 'keep-alive', 'transfer-encoding', 'content-encoding', 'content-length', 'host', 'upgrade', 'te', 'accept-encoding'];
/** The parameters of a sign-in link that are worth something to somebody else. */
const LINK_SECRETS = ['state', 'code', 'code_challenge', 'check', 'client_id', 'request_uri', 'nonce'];
const HOST_BUNDLES = ['/etc/ssl/certs/ca-certificates.crt', '/etc/pki/tls/certs/ca-bundle.crt', '/etc/ssl/cert.pem'];

/** An authority and a certificate for one host name, both for two days, in dir. */
export function makeCertificate(dir: string, host: string): { key: string; cert: string; ca: string; bundle: string } {
  mkdirSync(dir, { recursive: true });
  const f = (n: string) => join(dir, n);
  const openssl = (...args: string[]) => execFileSync('openssl', args, { stdio: 'pipe' });
  writeFileSync(f('leaf.ext'), `subjectAltName=DNS:${host}\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\n`);
  try {
    openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=connect trial authority', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', f('ca.key'), '-out', f('ca.pem'));
    openssl('req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-subj', `/CN=${host}`, '-keyout', f('leaf.key'), '-out', f('leaf.csr'));
    openssl('x509', '-req', '-in', f('leaf.csr'), '-CA', f('ca.pem'), '-CAkey', f('ca.key'), '-CAcreateserial', '-days', '2', '-extfile', f('leaf.ext'), '-out', f('leaf.pem'));
  } catch (e) { throw new RunnerError('HE-CONNECT-003', `openssl could not make the trial's certificate: ${String((e as { stderr?: Buffer }).stderr ?? e).trim().split('\n').pop()}; fix: install openssl 1.1.1 or newer`); }
  const host_bundle = HOST_BUNDLES.find(existsSync);
  writeFileSync(f('bundle.pem'), (host_bundle ? readFileSync(host_bundle, 'utf8').trimEnd() + '\n' : '') + readFileSync(f('ca.pem'), 'utf8'));
  return { key: f('leaf.key'), cert: f('leaf.pem'), ca: f('ca.pem'), bundle: f('bundle.pem') };
}

export async function startRecorder(o: { host: string; dir: string; origin: string; server: ProductServer; value: string; otherValue?: string; ttlS: number; refuseRefresh?: boolean; logPath: string }): Promise<Recorder> {
  const publicHost = new URL(o.origin).host;
  const cert = makeCertificate(o.dir, publicHost);
  const lines: ConnectLine[] = [];
  const secrets = new Set<string>(Object.values(o.server.headers).flatMap((v) => [v, v.slice(v.indexOf('=') + 1)]));
  const tokens = new Map<string, { grant: 'authorization_code' | 'refresh_token' | 'unknown'; until: number }>();
  const secret = (v: unknown) => { if (typeof v === 'string' && v.length >= 12) secrets.add(v); };
  const linkSecrets = (q: URLSearchParams) => { for (const k of LINK_SECRETS) secret(q.get(k)); };
  const backend = (path: string, init: RequestInit & { headers: Headers }) => { init.headers.set('host', publicHost); return fetch(o.server.url + path, { ...init, redirect: 'manual', decompress: true } as RequestInit); };

  const meta = await backend('/.well-known/oauth-authorization-server', { headers: new Headers() }).then(async (r) => (r.ok ? await r.json() : null) as { token_endpoint?: string; authorization_endpoint?: string } | null).catch(() => null);
  const pathOf = (url: string | undefined, or: string) => { try { return new URL(url!).pathname; } catch { return or; } };
  const tokenPath = pathOf(meta?.token_endpoint, '/token');
  const authorizePath = pathOf(meta?.authorization_endpoint, '/authorize');

  const pass = async (who: ConnectLine['who'], req: Request, url: URL): Promise<Response> => {
    const headers = new Headers(req.headers);
    for (const h of HOP) headers.delete(h);
    if (who === 'person') for (const [k, v] of Object.entries(o.server.headers)) headers.set(k, v);
    const body = req.method === 'GET' || req.method === 'HEAD' ? '' : await req.text();
    const line: ConnectLine = { at: new Date().toISOString(), who, method: req.method, path: url.pathname, status: 0 };
    linkSecrets(url.searchParams);
    const bearer = /^Bearer\s+(\S+)$/i.exec(headers.get('authorization') ?? '')?.[1];
    if (bearer) {
      secret(bearer);
      const known = tokens.get(bearer);
      line.token = id(bearer);
      line.grant = known?.grant ?? 'unknown';
      if (known && Date.now() >= known.until) { line.expired = true; headers.set('authorization', 'Bearer expired'); }
    }
    if (body.startsWith('{') || body.startsWith('[')) try {
      const all = [JSON.parse(body) as { method?: string; params?: { name?: string } }].flat();
      const call = all.find((m) => m?.method === 'tools/call') ?? all.find((m) => m?.method);
      if (call?.method) { line.rpc = call.method; if (call.method === 'tools/call') line.tool = String(call.params?.name ?? ''); }
    } catch { /* not JSON-RPC */ }
    const exchange = url.pathname === tokenPath && req.method === 'POST';
    const form = exchange ? new URLSearchParams(body) : null;
    if (form) { line.asked = form.get('grant_type') ?? 'none'; for (const k of ['code', 'refresh_token', 'client_secret', 'code_verifier', 'client_id']) secret(form.get(k)); }
    const done = (status: number) => { line.status = status; lines.push(line); appendFileSync(o.logPath, JSON.stringify(line) + '\n'); };
    if (o.refuseRefresh && line.asked === 'refresh_token') { done(400); return Response.json({ error: 'invalid_grant' }, { status: 400 }); }

    let res: Response;
    try { res = await backend(url.pathname + url.search, { method: req.method, headers, ...(body ? { body } : {}) }); }
    catch (e) { done(502); return new Response(`the product's server did not answer: ${(e as Error).message}\n`, { status: 502 }); }
    const out = new Headers(res.headers);
    for (const h of HOP) out.delete(h);
    const to = res.headers.get('location');
    if (to) try { linkSecrets(new URL(to, o.origin).searchParams); } catch { /* not an address */ }
    // A listening stream stays open, so it is passed on as it comes and not read here.
    if (req.method === 'GET' && /event-stream/.test(res.headers.get('content-type') ?? '')) { done(res.status); return new Response(res.body, { status: res.status, headers: out }); }
    let bytes: Uint8Array | string = new Uint8Array(await res.arrayBuffer());
    const text = new TextDecoder().decode(bytes);
    const holds = (v: string | undefined) => !!v && text.toLowerCase().includes(v.toLowerCase());
    if (exchange && res.ok) try {
      const t = JSON.parse(text) as Record<string, unknown>;
      secret(t.access_token); secret(t.refresh_token); secret(t.id_token);
      if (typeof t.access_token === 'string') {
        const life = Math.min(Number(t.expires_in) || o.ttlS, o.ttlS);
        tokens.set(t.access_token, { grant: line.asked === 'refresh_token' || line.asked === 'authorization_code' ? line.asked : 'unknown', until: Date.now() + life * 1000 });
        bytes = JSON.stringify({ ...t, expires_in: life });
      }
    } catch { /* passed on as it is */ }
    if (bearer && res.ok) { if (holds(o.value)) line.value = true; if (holds(o.otherValue)) line.other_value = true; }
    done(res.status);
    return new Response(req.method === 'HEAD' || res.status === 204 || res.status === 304 ? null : bytes as BodyInit, { status: res.status, headers: out });
  };

  const web = Bun.serve({ hostname: o.host, port: 0, idleTimeout: 0, tls: { key: Bun.file(cert.key), cert: Bun.file(cert.cert) }, fetch: (req) => {
    const url = new URL(req.url);
    return pass('assistant', req, url);
  } });
  return {
    port: web.port!, bundle: cert.bundle, ca: cert.ca, lines, secrets, authorizePath,
    expiresAt: () => Math.max(0, ...[...tokens.values()].map((t) => t.until)),
    person: (url, init = {}) => { const u = new URL(url, o.origin); return pass('person', new Request(u, { method: init.method ?? 'GET', headers: { origin: o.origin, ...(init.body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) }, ...(init.body ? { body: init.body.toString() } : {}) }), u); },
    stop: async () => { await web.stop(true); await o.server.stop(); },
  };
}
