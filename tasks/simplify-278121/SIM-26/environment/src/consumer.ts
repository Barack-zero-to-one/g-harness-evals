export function parseWireEvent(ev: Record<string, unknown>): { minorUnits: number; currency: string } {
  if (typeof ev.amount_cents === 'number' && typeof ev.currency === 'string') {
    return { minorUnits: ev.amount_cents, currency: ev.currency };
  }
  throw new Error('Unsupported wire event');
}
