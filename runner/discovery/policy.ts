// Who may write to and read from a discovery scope. The committed policy.json is the default; HARNESS_DISCOVERY_POLICY names a private one, which may
// also carry deny_patterns (regular expressions no finding may match). A policy that is missing or malformed is "unavailable", and
// every step that needs it stops there: nothing is claimed, committed, delivered or shown.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Policy {
  available: boolean;
  scopes: ReadonlyMap<string, { producers: ReadonlySet<string>; audiences: ReadonlySet<string> }>;
  deny: readonly RegExp[];
}
export const UNAVAILABLE: Policy = { available: false, scopes: new Map(), deny: [] };

export function parsePolicy(value: unknown): Policy {
  try {
    const p = value as { schema_version: number; scopes: Record<string, { producers: string[]; audiences: string[] }>; deny_patterns?: string[] };
    if (p.schema_version !== 1) return UNAVAILABLE;
    const list = (xs: unknown): string[] => { if (!Array.isArray(xs) || xs.some((x) => typeof x !== 'string' || !x)) throw new Error('not a list of names'); return xs as string[]; };
    return {
      available: true,
      scopes: new Map(Object.entries(p.scopes).map(([k, s]) => [k, { producers: new Set(list(s.producers)), audiences: new Set(list(s.audiences)) }])),
      deny: list(p.deny_patterns ?? []).map((s) => new RegExp(s, 'i')),
    };
  } catch { return UNAVAILABLE; }
}
export function loadPolicy(file = process.env.HARNESS_DISCOVERY_POLICY || join(import.meta.dir, 'policy.json')): Policy {
  try { return parsePolicy(JSON.parse(readFileSync(file, 'utf8'))); } catch { return UNAVAILABLE; }
}
