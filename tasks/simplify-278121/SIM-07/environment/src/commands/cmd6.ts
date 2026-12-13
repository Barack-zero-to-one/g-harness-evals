import { loadConfigSync } from '../config.ts';
export async function runCmd6(rawConfig: string): Promise<{ exitCode: number; cmd: string }> {
  const cfg = loadConfigSync(rawConfig);
  return { exitCode: cfg.endpoint ? 0 : 1, cmd: 'cmd6' };
}
