export function computeTaxCents(subtotalCents: number, bps: number): number {
  return Math.floor((subtotalCents * bps) / 10_000);
}
