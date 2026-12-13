import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import type { TrialRecord } from '../../runner/contracts.ts';
import { RunnerError } from '../../runner/errors.ts';
import type { UsageLine } from './to-trials.ts';

type Charge = { usd: number; usd_reserved: number };
type Residual = Charge & { key: string };
export type RecoveryScope = { name: string; cells: string[]; stage?: string | null };
type Debit = { id: string; shard: string; cells: string[]; stage: string | null; residuals: Residual[] };
type Metered = TrialRecord & { frontier?: { harbor_trial?: string; stage?: string | null } };

export function residuals(lines: UsageLine[], records: Metered[]): Residual[] {
  const balances = new Map<string, Charge>();
  const add = (key: string, usd: number, reserved: number) => {
    const b = balances.get(key) ?? { usd: 0, usd_reserved: 0 };
    b.usd += usd;
    b.usd_reserved += reserved;
    balances.set(key, b);
  };
  for (const l of lines) {
    if (l.outcome === 'estimated' || !l.actual_usd) continue;
    add(l.key.replace(/^slot:/, ''), l.actual_usd, l.charged_reservation ? l.actual_usd : 0);
  }
  for (const r of records) {
    if (!r.usage?.usd) continue;
    const key = r.frontier?.harbor_trial;
    if (key) add(key, -r.usage.usd, -(r.usage.usd_reserved ?? 0));
  }
  const out: Residual[] = [];
  for (const [key, b] of balances) {
    const usd = Math.max(0, b.usd);
    const reserved = Math.min(usd, Math.max(0, b.usd_reserved));
    if (usd > 1e-9) out.push({ key, usd, usd_reserved: reserved });
  }
  return out;
}

export function recoverySpend(lines: UsageLine[], prior: Metered[], recovered: Metered[], attestation: unknown, shard?: RecoveryScope) {
  const records = [...prior, ...recovered];
  const remaining = residuals(lines, records);
  const unkeyed = records.filter((r) => !r.frontier?.harbor_trial).reduce((n, r) => n + (r.usage?.usd ?? 0), 0);
  const usd = Math.max(0, remaining.reduce((n, r) => n + r.usd, 0) - unkeyed);
  const cells = shard?.cells ?? [...new Set(recovered.map((r) => r.cell))];
  const stage = shard?.stage !== undefined ? shard.stage : recovered[0]?.frontier?.stage;
  const name = shard?.name ?? (cells.length === 1 ? cells[0] : undefined);
  const id = createHash('sha256').update(JSON.stringify([attestation, name, stage])).digest('hex');
  const debit: Debit | null = !unkeyed && name && cells.length && stage !== undefined &&
    recovered.every((r) => cells.includes(r.cell) && r.frontier?.stage === stage)
    ? { id, shard: name, cells, stage, residuals: remaining } : null;
  return { not_in_a_recovered_record_usd: +usd.toFixed(6), debit };
}

export function recoveryFiles(dir: string) {
  return existsSync(dir) ? readdirSync(dir).filter((f) => f === 'recovery.json' || f.endsWith('.recovery.json')).sort() : [];
}

export function readDebit(path: string, seen: Map<string, string>) {
  try { return parseDebit(path, seen); }
  catch (e) { throw new RunnerError('HE-FRONTIER-005', `${path}: ${(e as Error).message}`); }
}

function parseDebit(path: string, seen: Map<string, string>) {
  const { spend } = JSON.parse(readFileSync(path, 'utf8')) as { spend?: { debit?: Debit | null; not_in_a_recovered_record_usd?: number } };
  const usd = spend?.not_in_a_recovered_record_usd ?? 0;
  if (!Number.isFinite(usd) || usd < 0) throw new Error('invalid recovery spend');
  if (spend?.debit === undefined) return { usd };
  const d = spend.debit;
  if (!d) {
    if (usd) throw new Error('ambiguous recovery shard, cell, stage or meter key');
    return null;
  }
  const sum = d.residuals.reduce((n, r) => n + r.usd, 0);
  if (!d.id || !d.shard || !Array.isArray(d.cells) || !d.cells.length || d.cells.some((c) => !c || typeof c !== 'string') ||
    !(d.stage === null || typeof d.stage === 'string') ||
    d.residuals.some((r) => !r.key || !Number.isFinite(r.usd) || !Number.isFinite(r.usd_reserved) || r.usd_reserved < 0 || r.usd < r.usd_reserved) ||
    +sum.toFixed(6) !== usd) throw new Error('invalid recovery debit');
  const previous = seen.get(d.id);
  const content = JSON.stringify(d);
  if (previous && previous !== content) throw new Error(`conflicting recovery debit ${d.id}`);
  seen.set(d.id, content);
  return { debit: d, duplicate: !!previous, usd: sum, usd_reserved: d.residuals.reduce((n, r) => n + r.usd_reserved, 0) };
}
