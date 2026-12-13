export interface CobaltConfig {
  endpoint: string;
  timeoutMs: number;
}
export function loadConfigSync(raw: string): CobaltConfig {
  return JSON.parse(raw) as CobaltConfig;
}
