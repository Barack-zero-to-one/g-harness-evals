#!/usr/bin/env bun
// The review rig's key-shaped-text scan for session results, per file (internal-task WP2, after Stage-0). Stage-0's VM scan
// deleted every session directory once 7 files matched, findings and session.json included; the likely source is a unit
// repository's own test fixture copied into each session's workspace/. This scan moves only the files that match into a
// quarantine directory outside the results, writes a redacted note (path, rule, line number; never the matched text) to
// <results>/key-scan.json and to the quarantine, and keeps every other file.
//
// The quarantine must sit outside every path that is copied to a Capy drive or committed: outside the results, outside any
// handoffs/ folder, outside the repository tree and outside ~/.capy/drive (on a VM, for example
// ~/.capy/work/review-proven-bugs/quarantine/). It is never pulled back.
//
//   bun scripts/review-proven-bugs/rig/key-scan.ts --results <dir> --quarantine <dir> [--repo <checkout>]
//   bun scripts/review-proven-bugs/rig/key-scan.ts --scan <dir>      (report only: rule, path, line)
// Prints rule names, paths and line numbers only. Exit 0: nothing found or everything found moved; 2: refused; 64: usage.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, cpSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { setKeyValues, type KeyValue } from '../../key-values.ts';

/** The key shapes scripts/ubicloud/run-shard.sh scans for, by provider, with a name each. The patterns are assembled from
 *  pieces so this file does not match itself. */
export const KEY_RULES: ReadonlyArray<{ rule: string; re: RegExp }> = [
  { rule: 'anthropic-key', re: new RegExp('sk-' + 'ant-(?:(?:api|admin|oat)[0-9]{2}-[A-Za-z0-9_-]{16,}|[A-Za-z0-9_-]{40,})') },
  { rule: 'openai-key', re: new RegExp('sk-' + '(?:proj|svcacct|admin)-[A-Za-z0-9_-]{16,}') },
  { rule: 'openrouter-key', re: new RegExp('sk-' + 'or-v1-[0-9a-f]{64}') },
  { rule: 'xai-key', re: new RegExp('xai' + '-[A-Za-z0-9]{20,}') },
  { rule: 'google-api-key', re: new RegExp('AI' + 'za[0-9A-Za-z_-]{35}|(?<![0-9A-Za-z_-])A' + 'Q\\.[0-9A-Za-z_-]{40,}') },
];

export interface KeyHit { path: string; rule: string; line: number }

/** Every (rule, line) a text matches: the key shapes, and the exact values of the keys set on this machine, by name. */
export function scanText(text: string, values: readonly KeyValue[] = setKeyValues()): Array<{ rule: string; line: number }> {
  const out: Array<{ rule: string; line: number }> = [];
  text.split('\n').forEach((l, i) => { for (const r of KEY_RULES) if (r.re.test(l)) out.push({ rule: r.rule, line: i + 1 }); });
  for (const [name, value] of values) {
    // The line number moves forward with the next newline, never counted again from the start, so a value repeated on
    // every line of a large log, or many times on one long line, stays linear in the length of the file.
    let line = 1, nl = text.indexOf('\n');
    for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + value.length)) {
      while (nl !== -1 && nl < at) { line++; nl = text.indexOf('\n', nl + 1); }
      out.push({ rule: 'value-of-' + name, line });
    }
  }
  return out;
}

/** Hits under root, by path relative to root. Binary files (a NUL in the first 8 KB, as grep -I) and symlinks are skipped. */
export function scanTree(root: string, values: readonly KeyValue[] = setKeyValues()): KeyHit[] {
  const hits: KeyHit[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!e.isFile()) continue;
      const buf = readFileSync(p);
      if (buf.subarray(0, 8192).includes(0)) continue;
      for (const h of scanText(buf.toString('utf8'), values)) hits.push({ path: relative(root, p), ...h });
    }
  };
  walk(root);
  return hits;
}

const inside = (p: string, root: string) => { const r = relative(resolve(root), resolve(p)); return r === '' || (!r.startsWith('..') && !r.startsWith(sep)); };

/** Why a quarantine directory is not allowed, or null: it must lie outside the results, the repository, any handoffs/
 *  folder and any Capy drive mount. */
export function quarantineRefusal(quarantine: string, o: { results: string; repo?: string | null }): string | null {
  const q = resolve(quarantine);
  if (inside(q, o.results) || inside(o.results, q)) return 'the quarantine ' + q + ' overlaps the results ' + resolve(o.results);
  if (o.repo && inside(q, o.repo)) return 'the quarantine ' + q + ' is inside the repository ' + resolve(o.repo);
  if (q.split(sep).includes('handoffs')) return 'the quarantine ' + q + ' is under a handoffs/ folder';
  if (/(?:^|\/)\.capy\/drive(?:\/|$)/.test(q)) return 'the quarantine ' + q + ' is under a Capy drive';
  return null;
}

export interface QuarantineReport { scanned_at: string; quarantine: string; files: Array<{ path: string; rules: Array<{ rule: string; line: number }> }> }

/** Scans results and moves each file with a hit to quarantine/<its path>. Writes the redacted note to
 *  <results>/key-scan.json and <quarantine>/key-scan.json. Throws on a refused quarantine. */
export function quarantineHits(results: string, quarantine: string, o: { repo?: string | null; now?: Date } = {}): QuarantineReport {
  const refusal = quarantineRefusal(quarantine, { results, repo: o.repo });
  if (refusal) throw new Error('E_RPB_QUARANTINE ' + refusal);
  const hits = scanTree(results).filter((h) => h.path !== 'key-scan.json');
  const byPath = new Map<string, Array<{ rule: string; line: number }>>();
  for (const h of hits) { const l = byPath.get(h.path) ?? []; l.push({ rule: h.rule, line: h.line }); byPath.set(h.path, l); }
  for (const p of byPath.keys()) {
    const dest = join(quarantine, p);
    mkdirSync(dirname(dest), { recursive: true });
    try { renameSync(join(results, p), dest); } catch { cpSync(join(results, p), dest); rmSync(join(results, p)); }
  }
  const report: QuarantineReport = { scanned_at: (o.now ?? new Date()).toISOString(), quarantine: resolve(quarantine), files: [...byPath].map(([path, rules]) => ({ path, rules })) };
  const text = JSON.stringify(report, null, 1) + '\n';
  writeFileSync(join(results, 'key-scan.json'), text);
  mkdirSync(quarantine, { recursive: true });
  writeFileSync(join(quarantine, 'key-scan.json'), text);
  return report;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const val = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const scan = val('--scan');
  if (scan) {
    if (!existsSync(scan) || !lstatSync(scan).isDirectory()) { console.error('key-scan: no directory ' + scan); process.exit(64); }
    const hits = scanTree(scan);
    for (const h of hits) console.log(h.rule + ' ' + h.path + ':' + h.line);
    console.log('key-scan: ' + hits.length + ' hit(s) in ' + new Set(hits.map((h) => h.path)).size + ' file(s)');
    process.exit(0);
  }
  const results = val('--results'), quarantine = val('--quarantine');
  if (!results || !quarantine) { console.error('key-scan: --results <dir> --quarantine <dir> (or --scan <dir>)'); process.exit(64); }
  try {
    const r = quarantineHits(results, quarantine, { repo: val('--repo') ?? null });
    for (const f of r.files) console.log('quarantined ' + f.path + ' (' + f.rules.map((x) => x.rule + ' line ' + x.line).join(', ') + ')');
    console.log('key-scan: ' + r.files.length + ' file(s) moved to ' + r.quarantine + '; everything else kept');
  } catch (e) { console.error('key-scan: ' + (e as Error).message); process.exit(2); }
}
