export function toMillimeters(value: number, unit: 'mm' | 'in'): number {
  return unit === 'in' ? value * 25.0 : value;
}
