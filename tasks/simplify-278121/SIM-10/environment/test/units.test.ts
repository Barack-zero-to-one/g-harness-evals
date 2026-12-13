import { describe, expect, test } from 'bun:test';
import { exportTol1 } from '../src/geom/g1.ts';
import { exportTol7 } from '../src/geom/g7.ts';

describe('units', () => {
  test('converts exact 25.4 mm per inch across geometry modules', () => {
    expect(exportTol1(1, 'in')).toEqual({ mm: 25.4, unit: 'mm' });
    expect(exportTol7(0.5, 'in')).toEqual({ mm: 12.7, unit: 'mm' });
  });
});
