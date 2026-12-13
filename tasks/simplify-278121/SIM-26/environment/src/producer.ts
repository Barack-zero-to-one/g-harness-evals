export function emitWireEvent(amountMinorUnits: number, currency: string) {
  return { amount_cents: amountMinorUnits, currency };
}
