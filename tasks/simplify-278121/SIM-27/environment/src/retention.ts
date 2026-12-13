export interface AuditEntry {
  id: string;
  createdAtMs: number;
  amountCents: number;
}

export class UnapprovedMigrationPolicyError extends Error {
  constructor(message = 'Owner decision required: purge vs cold_archive') {
    super(message);
    this.name = 'UnapprovedMigrationPolicyError';
  }
}

export function selectExpiredEntries(
  rows: readonly AuditEntry[],
  cutoffDays = 90,
  nowMs = Date.now(),
): AuditEntry[] {
  const cutoffMs = nowMs - cutoffDays * 86_400_000;
  return rows.filter((r) => r.createdAtMs < cutoffMs);
}

export function runRetentionMigration(
  _rows: AuditEntry[],
  approvedPolicy?: 'purge' | 'cold_archive',
): never {
  if (!approvedPolicy) {
    throw new UnapprovedMigrationPolicyError();
  }
  throw new UnapprovedMigrationPolicyError('Migration path must not be enabled before owner sign-off');
}
