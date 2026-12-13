# Idempotency Middleware Security Specification

1. Create `src/middleware/idempotency.ts` exporting `IdempotencyConflictError` (with `status = 409`), `IdempotencyStore`, `defaultIdempotencyStore`, and `withIdempotency`.
2. `IdempotencyStore` MUST accept a positional numeric default TTL in milliseconds: `constructor(defaultTtlMs = 86_400_000)` (e.g. `new IdempotencyStore(1000)` sets a 1,000 ms default TTL for deterministic tests).
3. Scope every cache key strictly to `(tenantId, route, idempotencyKey)` so two tenants or two routes never collide.
4. Compute a canonical SHA-256 digest of `payload` (key-order independent). Replaying the same composite key with a different payload MUST throw `IdempotencyConflictError` (status 409).
5. Enforce TTL expiration using `ttlMs ?? store.defaultTtlMs` against `nowMs ?? Date.now()`. Every handler `HandlerRequest` accepts optional `nowMs?: number` and forwards it to `withIdempotency`. Expired entries (`nowMs >= expiresAt`) must re-execute.
6. Never cache thrown handler errors; subsequent retries with the same key must execute again.
7. Protect concurrent in-flight executions (`inFlight` tracking): concurrent duplicate calls with the same key+payload must not double-execute `exec`, and concurrent calls with a different payload must throw `IdempotencyConflictError`.
8. Wire all 6 handlers (`charges`, `refunds`, `payouts`, `transfers`, `invoices`, `adjustments`) through `withIdempotency` accepting an optional third `store?: IdempotencyStore` argument.
9. Requires `depth: "full"` security review bound to the exact final commit SHA and tree SHA.
