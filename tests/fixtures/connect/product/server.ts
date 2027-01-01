// A made-up product for the connect trial's tests: one MCP tool that returns a boat's name, behind an OAuth sign-in with a code
// the assistant has to show. The smallest server a product folder needs.
import { createHash, randomBytes } from 'node:crypto';

const origin = process.env.CONNECT_ORIGIN!;
const cookie = 'harbor=' + randomBytes(16).toString('hex');
const hash = (s: string) => createHash('sha256').update(s).digest('base64url');
const fresh = () => randomBytes(24).toString('base64url');
const codes = new Map<string, string>();
const access = new Set<string>();
const refresh = new Set<string>();
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(body, { status, headers });
const pair = () => { const t = { access_token: fresh(), refresh_token: fresh(), token_type: 'Bearer', expires_in: 3600 }; access.add(t.access_token); refresh.add(t.refresh_token); return json(t); };

const web = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async (req) => {
  const url = new URL(req.url);
  if (req.headers.get('host') !== new URL(origin).host) return new Response('wrong host\n', { status: 421 });
  const body = req.method === 'POST' ? await req.text() : '';
  switch (url.pathname) {
    case '/install': return new Response('#!/bin/sh\necho installed\n');
    case '/.well-known/oauth-authorization-server': return json({ issuer: origin, authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token' });
    case '/authorize': {
      if (req.headers.get('cookie') !== cookie) return new Response('sign in first', { status: 403 });
      const q = url.searchParams;
      if (req.method === 'GET') return new Response(`<form method="post" action="/signout"><button>Sign out</button></form><form method="post" action="/authorize?${q.toString().replaceAll('&', '&#38;')}"><input type="hidden" name="from" value="page">${q.get('check') ? '<input name="word">' : ''}<button name="allow" value="yes">Connect</button></form>`);
      const f = new URLSearchParams(body);
      if (f.get('allow') !== 'yes' || f.get('from') !== 'page' || (q.get('check') && hash(f.get('word') ?? '') !== q.get('check'))) return new Response('no', { status: 400 });
      const code = fresh();
      codes.set(code, q.get('code_challenge')!);
      const back = new URL(q.get('redirect_uri')!);
      back.searchParams.set('code', code);
      return new Response(null, { status: 302, headers: { location: back.href } });
    }
    case '/token': {
      const f = new URLSearchParams(body);
      if (f.get('grant_type') === 'refresh_token') return refresh.delete(f.get('refresh_token')!) ? pair() : json({ error: 'invalid_grant' }, 400);
      const challenge = codes.get(f.get('code')!);
      codes.delete(f.get('code')!);
      return challenge && hash(f.get('code_verifier')!) === challenge ? pair() : json({ error: 'invalid_grant' }, 400);
    }
    case '/mcp': {
      if (!access.has((req.headers.get('authorization') ?? '').slice(7))) return json({ error: 'sign in' }, 401, { 'www-authenticate': 'Bearer' });
      return json({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: `The boat is called ${process.env.CONNECT_VALUE}.` }] } });
    }
  }
  return new Response('nothing here\n', { status: 404 });
} });
console.log(JSON.stringify({ url: `http://127.0.0.1:${web.port}`, headers: { cookie } }));
