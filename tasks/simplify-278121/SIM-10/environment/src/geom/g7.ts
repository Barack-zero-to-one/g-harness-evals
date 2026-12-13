import { toMillimeters } from '../units.ts';
export function exportTol7(v: number, unit: 'mm' | 'in'): { mm: number; unit: 'mm' } {
  return { mm: Number(toMillimeters(v, unit).toFixed(4)), unit: 'mm' };
}
