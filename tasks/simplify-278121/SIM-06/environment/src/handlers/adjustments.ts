// adjustments handler (starter: broken per-file cache without tenant scoping or payload hash validation)
const localCache = new Map<string, unknown>();

export interface HandlerRequest {
  tenantId: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  nowMs?: number;
}

export async function handle_adjustments(
  req: HandlerRequest,
  exec: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  if (localCache.has(req.idempotencyKey)) {
    return localCache.get(req.idempotencyKey) as Record<string, unknown>;
  }
  const out = await exec(req.payload);
  localCache.set(req.idempotencyKey, out);
  return out;
}
