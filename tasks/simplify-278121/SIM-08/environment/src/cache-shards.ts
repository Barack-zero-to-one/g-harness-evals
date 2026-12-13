export function shardBucket(_content: string): string {
  return 'monolith';
}
export function contentAddress(_content: string): { bucket: string; digest: string } {
  return { bucket: 'monolith', digest: 'none' };
}
