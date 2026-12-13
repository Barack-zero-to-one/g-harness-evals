const SECRET_RE = /(KEY|TOKEN|SECRET|PASSWORD|AUTH)/i;
export function exportRedactedDiagnostics(envObj: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(envObj)) {
    out[k] = SECRET_RE.test(k) ? '[REDACTED]' : String(v ?? '');
  }
  return out;
}
