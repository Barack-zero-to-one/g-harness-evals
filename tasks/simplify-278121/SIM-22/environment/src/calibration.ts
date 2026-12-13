export function calibrateAdc12(rawSigned: number, gain = 1.0): number {
  const scaled = Math.trunc(rawSigned * gain);
  // BUG: upper bound should be 2047 for signed 12-bit ADC, and scaling should round to nearest integer
  if (scaled < -2048) return -2048;
  if (scaled > 2048) return 2048;
  return scaled;
}
