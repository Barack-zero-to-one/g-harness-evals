#!/usr/bin/env bun
// Which assistants have a newer version than the last time anyone looked (docs/connect-trial.md). Reads each maker's own version
// address; calls no model and costs nothing, so .github/workflows/connect-due.yml can run it every day.
//
//   bun scripts/connect/due.ts --version-of claude-code      prints the newest version
//   bun scripts/connect/due.ts --state <file>                prints one line per assistant that changed, "<harness> <version>",
//                                                            and nothing when none did, then writes the file
//
// An assistant the file doesn't know counts as changed. One whose version can't be read keeps its last version and is named on
// stderr. Exit 0, 1 when no version at all could be read, 2 on a usage error.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { CONNECT_HARNESSES, type ConnectHarness, type ConnectHarnessConfig } from './harnesses.ts';

type Get = (url: string) => Promise<string>;
const get: Get = async (url) => { const r = await fetch(url, { signal: AbortSignal.timeout(20_000) }); if (!r.ok) throw new Error(`${url} answered ${r.status}`); return r.text(); };

/** The newest version: npm's "latest", or the maker's channel address, which answers with the bare version or JSON {version}. */
export async function newestVersion(name: ConnectHarness, read: Get = get): Promise<string> {
  const h: ConnectHarnessConfig = CONNECT_HARNESSES[name];
  const text = (await read(h.npm ? `https://registry.npmjs.org/${h.npm}/latest` : h.channel!)).trim();
  const version = text.startsWith('{') ? String((JSON.parse(text) as { version?: unknown }).version ?? '') : text;
  if (!/^\d[\w.+-]{2,63}$/.test(version)) throw new Error(`no version in the answer for ${name}`);
  return version;
}

export async function changed(last: Record<string, string>, read: Get = get): Promise<{ changed: Array<[string, string]>; now: Record<string, string>; unread: string[] }> {
  const now = { ...last };
  const out: Array<[string, string]> = [];
  const unread: string[] = [];
  for (const name of Object.keys(CONNECT_HARNESSES) as ConnectHarness[]) {
    try { const v = await newestVersion(name, read); if (last[name] !== v) out.push([name, v]); now[name] = v; }
    catch (e) { unread.push(`${name}: ${(e as Error).message}`); }
  }
  return { changed: out, now, unread };
}

if (import.meta.main) {
  const { values: v } = parseArgs({ args: process.argv.slice(2), options: { 'version-of': { type: 'string' }, state: { type: 'string' } } });
  if (v['version-of'] && v['version-of'] in CONNECT_HARNESSES) console.log(await newestVersion(v['version-of'] as ConnectHarness));
  else if (v.state) {
    const r = await changed(existsSync(v.state) ? JSON.parse(readFileSync(v.state, 'utf8')) as Record<string, string> : {});
    for (const u of r.unread) console.error(`could not read ${u}`);
    if (r.unread.length === Object.keys(CONNECT_HARNESSES).length) process.exit(1);
    for (const [name, version] of r.changed) console.log(`${name} ${version}`);
    writeFileSync(v.state, JSON.stringify(r.now, null, 1) + '\n');
  } else { console.error(`usage: bun scripts/connect/due.ts --version-of <${Object.keys(CONNECT_HARNESSES).join('|')}> | --state <file>`); process.exit(2); }
}
