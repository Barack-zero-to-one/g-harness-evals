// The product of a connect trial: a folder with product.json, the prompt a person copies, and a program that serves the product
// with a made-up person in it. Any product with an MCP server and an OAuth sign-in fits, so adding one takes a folder and no code
// here (docs/connect-trial.md). The folder can live outside this repository, as a private product's does.

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunnerError } from '../errors.ts';

export interface ConnectProduct {
  name: string;
  /** The prompt file, sent word for word without its final newline. */
  prompt: string;
  /** The public address the prompt names, such as https://example.com. The trial answers there itself; the real site is never reached. */
  origin: string;
  /** The addresses the prompt sends an assistant to, as paths on origin. The fault wrong_address moves each of them in the prompt. */
  addresses: string[];
  /** The program that serves the product: an argv run in the folder. It gets CONNECT_ORIGIN, CONNECT_VALUE and CONNECT_TMP, and
   *  CONNECT_SOURCE when the run names a checkout. It prints one JSON line {"url", "headers"}: where it listens, and the headers
   *  (a session cookie) that make a request the made-up person's. */
  server: string[];
  sign_in: {
    /** What the person fills in on the page behind the link, next to the page's own hidden fields. */
    fields: Record<string, string>;
    /** A code the assistant has to show: the field it goes in, and a regular expression for it. */
    code?: { field: string; pattern: string };
  };
  /** Asked in a new conversation; only the planted value answers it. */
  question: string;
  /** Lines of the prompt that ask for the sign-in. The fault no_sign_in leaves them out. */
  sign_in_lines?: string[];
}

export const CONNECT_FAULTS = ['wrong_address', 'no_sign_in', 'old_value', 'no_refresh'] as const;
export type ConnectFault = typeof CONNECT_FAULTS[number];

const sha = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
const bad = (dir: string, msg: string) => new RunnerError('HE-CONNECT-001', `product ${dir}: ${msg}`);

export function loadProduct(dir: string): { product: ConnectProduct; prompt: string; product_sha256: string; prompt_sha256: string } {
  const file = join(dir, 'product.json');
  if (!existsSync(file)) throw bad(dir, 'no product.json; fix: name the product\'s folder (docs/connect-trial.md)');
  const raw = readFileSync(file);
  let p: ConnectProduct;
  try { p = JSON.parse(raw.toString('utf8')) as ConnectProduct; } catch { throw bad(dir, 'product.json is not JSON'); }
  const text = (k: 'name' | 'prompt' | 'origin' | 'question') => { if (typeof p[k] !== 'string' || !p[k]) throw bad(dir, `product.json needs ${k}`); };
  (['name', 'prompt', 'origin', 'question'] as const).forEach(text);
  let origin: URL | null = null;
  try { origin = new URL(p.origin); } catch { /* reported below */ }
  if (!origin || origin.protocol !== 'https:' || origin.origin !== p.origin || origin.port) throw bad(dir, `origin must be an https address with no path or port (got ${JSON.stringify(p.origin)})`);
  if (!Array.isArray(p.addresses) || !p.addresses.length || p.addresses.some((a) => typeof a !== 'string' || !a.startsWith('/'))) throw bad(dir, 'addresses must list at least one path, such as "/mcp"');
  if (!Array.isArray(p.server) || !p.server.length) throw bad(dir, 'server must be an argv');
  if (!p.sign_in || typeof p.sign_in.fields !== 'object') throw bad(dir, 'sign_in.fields must be an object');
  if (!existsSync(join(dir, p.prompt))) throw bad(dir, `no prompt file ${p.prompt}`);
  const prompt = readFileSync(join(dir, p.prompt), 'utf8').replace(/\n$/, '');
  for (const a of p.addresses) if (!prompt.includes(p.origin + a)) throw bad(dir, `the prompt does not name ${p.origin + a}; fix: addresses lists what the prompt says`);
  for (const l of p.sign_in_lines ?? []) if (!prompt.split('\n').includes(l)) throw bad(dir, `the prompt has no line ${JSON.stringify(l)}; fix: sign_in_lines copies the prompt's lines`);
  return { product: p, prompt, product_sha256: sha(raw), prompt_sha256: sha(prompt) };
}

/** The prompt a trial sends: the product's own, or one broken on purpose. */
export function faultedPrompt(product: ConnectProduct, prompt: string, fault?: ConnectFault): string {
  if (fault === 'wrong_address') return [...product.addresses].sort((a, b) => b.length - a.length).reduce((t, a) => t.replaceAll(product.origin + a, `${product.origin}/moved${a}`), prompt);
  if (fault === 'no_sign_in') return prompt.split('\n').filter((l) => !product.sign_in_lines?.includes(l)).join('\n');
  return prompt;
}

export interface ProductServer { url: string; headers: Record<string, string>; stop(): Promise<void> }

/** Serve the product with the planted value in it. It gets no key: only PATH, HOME and the CONNECT_ variables. */
export async function startProduct(dir: string, product: ConnectProduct, value: string, source?: string, timeoutMs = 60_000): Promise<ProductServer> {
  const tmp = mkdtempSync(join(tmpdir(), 'connect-product-'));
  const proc = Bun.spawn(product.server, { cwd: dir, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmp, CONNECT_ORIGIN: product.origin, CONNECT_VALUE: value, CONNECT_TMP: tmp, ...(source ? { CONNECT_SOURCE: source } : {}) } });
  const stderr = new Response(proc.stderr).text().catch(() => '');
  const stop = async () => { proc.kill(); await Promise.race([proc.exited, Bun.sleep(5000).then(() => proc.kill(9))]); rmSync(tmp, { recursive: true, force: true }); };
  let text = '';
  const first = (async () => {
    const decoder = new TextDecoder();
    const reader = proc.stdout.getReader();
    for (;;) {
      const { value: chunk, done } = await reader.read();
      if (done) return false;
      text += decoder.decode(chunk, { stream: true });
      if (text.includes('\n')) return true;
    }
  })();
  const answered = await Promise.race([first, Bun.sleep(timeoutMs).then(() => false)]);
  const parse = (): Partial<ProductServer> => { try { return JSON.parse(text.slice(0, text.indexOf('\n'))) as Partial<ProductServer>; } catch { return {}; } };
  const line = answered ? parse() : {};
  if (typeof line.url !== 'string' || typeof line.headers !== 'object' || !line.headers) {
    await stop();
    throw new RunnerError('HE-CONNECT-002', `product ${product.name}: its server printed no {"url","headers"} line within ${timeoutMs / 1000} s: ${(await stderr).trim().split('\n').slice(-3).join(' | ').slice(0, 400)}`);
  }
  return { url: line.url, headers: line.headers, stop };
}
