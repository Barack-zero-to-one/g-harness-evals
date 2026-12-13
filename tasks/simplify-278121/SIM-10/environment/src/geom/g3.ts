import { toMillimeters } from '../units.ts';
export function exportTol3(v: number, unit: 'mm' | 'in'): { mm: number; unit: 'mm' } {
  return { mm: Number(toMillimeters(v, unit).toFixed(4)), unit: 'mm' };
}
