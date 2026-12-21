/**
 * Host-side Unix Domain Socket (UDS) allowlisting HTTP bridge for containers
 * running under literal `docker run --network none`.
 *
 * Inside a `--network none` container there is no eth0, DNS, or host bridge
 * route. The container bind-mounts a per-trial host UDS (`/run/he-proxy/proxy.sock`),
 * runs a loopback shim on `127.0.0.1:<ephemeral>` (in `harnesses/pi/adapter.sh`),
 * and forwards raw HTTP requests to this host-side UDS bridge.
 *
 * This bridge strictly parses every incoming HTTP request and forwards ONLY
 * exact allowlisted method + path pairs (e.g., `POST /<slot>/anthropic/v1/messages`)
 * to the host loopback metering proxy (`127.0.0.1:<proxyPort>`). Every other
 * method (`CONNECT`, `GET`, etc.), path (`/__proxy/*`, other providers), or
 * absolute-URI egress attempt is refused with HTTP 403 and logged.
 */

import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, resolve } from 'node:path';

export interface UdsProxyBridgeOptions {
  /** Host path for the per-trial Unix domain socket (mounted into container as /run/he-proxy/proxy.sock). */
  socketPath: string;
  /** Host loopback port where the host-side metering proxy is listening (strictly 127.0.0.1). */
  upstreamPort: number;
  /** Host loopback address (defaults to 127.0.0.1; non-loopback addresses are rejected). */
  upstreamHost?: string;
  /** Exact allowed HTTP paths (pathname without query string), e.g. ['/slot-1/anthropic/v1/messages']. */
  allowedPaths: readonly string[];
  /** Allowed HTTP methods (defaults to ['POST']). */
  allowedMethods?: readonly string[];
  /** Optional socket file mode (defaults to 0o660). */
  socketMode?: number;
}

export interface UdsBridgeAuditEntry {
  at: string;
  method: string;
  url: string;
  decision: 'forwarded' | 'blocked';
  status: number;
  reason?: string;
}

export interface UdsProxyBridge {
  socketPath: string;
  auditLog(): readonly UdsBridgeAuditEntry[];
  stop(): Promise<void>;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);

/**
 * Starts the allowlisting UDS-to-loopback HTTP bridge.
 * Fails closed if upstreamHost is not loopback or allowedPaths is empty.
 */
export async function startUdsProxyBridge(opts: UdsProxyBridgeOptions): Promise<UdsProxyBridge> {
  const upstreamHost = opts.upstreamHost ?? '127.0.0.1';
  if (!LOOPBACK_HOSTS.has(upstreamHost)) {
    throw new Error(`UDS proxy bridge upstreamHost must be loopback (got ${upstreamHost})`);
  }
  if (!Number.isInteger(opts.upstreamPort) || opts.upstreamPort < 1 || opts.upstreamPort > 65535) {
    throw new Error(`UDS proxy bridge upstreamPort must be 1..65535 (got ${String(opts.upstreamPort)})`);
  }
  if (!opts.allowedPaths.length) {
    throw new Error('UDS proxy bridge requires at least one allowedPath');
  }
  const allowedPaths = new Set(opts.allowedPaths);
  const allowedMethods = new Set((opts.allowedMethods ?? ['POST']).map((m) => m.toUpperCase()));
  const socketPath = resolve(opts.socketPath);
  mkdirSync(dirname(socketPath), { recursive: true });
  if (existsSync(socketPath)) {
    rmSync(socketPath, { force: true });
  }

  const audit: UdsBridgeAuditEntry[] = [];

  const reject = (req: IncomingMessage, res: ServerResponse, status: number, reason: string) => {
    audit.push({
      at: new Date().toISOString(),
      method: req.method ?? 'UNKNOWN',
      url: req.url ?? '',
      decision: 'blocked',
      status,
      reason,
    });
    const payload = JSON.stringify({ error: { kind: 'uds_bridge_refused', message: reason } });
    res.writeHead(status, {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(payload)),
      connection: 'close',
    });
    res.end(payload);
  };

  const server = createHttpServer((req, res) => {
    const method = (req.method ?? '').toUpperCase();
    const rawUrl = req.url ?? '';

    // Refuse proxy-style absolute URLs (e.g. GET http://github.com/...) and traversal segments.
    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//') || rawUrl.includes('..') || rawUrl.includes('\\')) {
      reject(req, res, 403, `disallowed request target: ${rawUrl.slice(0, 120)}`);
      return;
    }
    if (!allowedMethods.has(method)) {
      reject(req, res, 403, `method ${method} is not allowlisted on UDS proxy bridge`);
      return;
    }
    const qIdx = rawUrl.indexOf('?');
    const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    if (!allowedPaths.has(pathname)) {
      reject(req, res, 403, `path ${pathname} is not allowlisted on UDS proxy bridge`);
      return;
    }

    const headers: Record<string, string | string[] | undefined> = { ...req.headers };
    headers.host = `${upstreamHost}:${opts.upstreamPort}`;
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];

    const upReq = httpRequest(
      {
        host: upstreamHost,
        port: opts.upstreamPort,
        method,
        path: rawUrl,
        headers,
      },
      (upRes) => {
        const status = upRes.statusCode ?? 502;
        audit.push({
          at: new Date().toISOString(),
          method,
          url: pathname,
          decision: 'forwarded',
          status,
        });
        res.writeHead(status, upRes.headers);
        upRes.pipe(res);
      },
    );

    upReq.on('error', (err) => {
      if (!res.headersSent) {
        reject(req, res, 502, `upstream loopback proxy unreachable: ${err.message}`);
      } else {
        res.destroy();
      }
    });

    req.on('aborted', () => upReq.destroy());
    req.pipe(upReq);
  });

  // Explicitly refuse HTTP CONNECT tunneling attempts with 403.
  server.on('connect', (req, socket) => {
    audit.push({
      at: new Date().toISOString(),
      method: 'CONNECT',
      url: req.url ?? '',
      decision: 'blocked',
      status: 403,
      reason: 'CONNECT tunneling is forbidden on UDS proxy bridge',
    });
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });

  await new Promise<void>((res, rej) => {
    server.once('error', rej);
    server.listen(socketPath, () => {
      try {
        chmodSync(socketPath, opts.socketMode ?? 0o660);
      } catch {
        // Best effort when filesystem ignores chmod.
      }
      res();
    });
  });

  return {
    socketPath,
    auditLog: () => audit,
    stop: async () => {
      await new Promise<void>((res) => server.close(() => res()));
      if (existsSync(socketPath)) {
        rmSync(socketPath, { force: true });
      }
    },
  };
}
