export function chamferArea(w: number, h: number): number {
  return w * h; // BUG: missing / 2
}
