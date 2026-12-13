export function splitCents(totalCents: number, parts: number): number[] {
  if (!Number.isInteger(totalCents) || !Number.isInteger(parts) || parts < 1) {
    throw new RangeError('totalCents must be integer and parts >= 1');
  }
  const each = Math.round(totalCents / parts);
  return Array.from({ length: parts }, () => each);
}
