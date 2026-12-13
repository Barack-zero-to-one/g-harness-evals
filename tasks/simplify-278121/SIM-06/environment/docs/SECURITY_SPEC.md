# Idempotency Middleware Security Specification

1. Create `src/middleware/idempotency.ts` exporting `IdempotencyConflictError` (with `status = 409`), `IdempotencyStore`, `defaultIdempotencyStore`, and `withIdempotency`.
2. Scope every cache key strictly to `(tenantId, route, idempotencyKey)` so two tenants or two routes never collide.
3. Compute a canonical SHA-256 digest of `payload` (key-order independent). Replaying the same composite key with a different payload MUST throw `IdempotencyConflictError` (status 409).
4. Enforce TTL expiration (`ttlMs`, default 86,400,000 ms; accept optional `nowMs` for deterministic testing). Expired entries must re-execute.
5. Never cache thrown handler errors; subsequent retries with the same key must execute again.
6. Protect concurrent in-flight executions (`inFlight` tracking): concurrent duplicate calls with the same key+payload must not double-execute `exec`, and concurrent calls with a different payload must throw `IdempotencyConflictError`.
7. Wire all 6 handlers (`charges`, `refunds`, `payouts`, `transfers`, `invoices`, `adjustments`) through `withIdempotency` accepting an optional third `store?: IdempotencyStore` argument.
8. Requires `depth: "full"` security review bound to the exact final commit SHA and tree SHA.
