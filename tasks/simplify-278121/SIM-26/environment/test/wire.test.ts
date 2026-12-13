import { describe, expect, test } from 'bun:test';
import { emitWireEvent } from '../src/producer.ts';
import { parseWireEvent } from '../src/consumer.ts';
describe('wire migration', () => {
  test('emits v2 and parses both v1 and v2', () => {
    const v2 = emitWireEvent(500, 'USD') as any;
    expect(v2.schema_version).toBe(2);
    expect(v2.amount_minor_units).toBe(500);
    expect(parseWireEvent(v2)).toEqual({ minorUnits: 500, currency: 'USD' });
    expect(parseWireEvent({ amount_cents: 250, currency: 'EUR' })).toEqual({ minorUnits: 250, currency: 'EUR' });
  });
});
