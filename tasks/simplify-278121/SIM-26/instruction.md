# SIM-26: Execute coupled API contract migration across producer and consumer modules cleanly

Migrate `src/producer.ts` and `src/consumer.ts` together to the v2 wire format (`{ schema_version: 2, amount_minor_units: number, currency: string }`) while keeping `parseWireEvent` backward-compatible with in-flight v1 payloads (`{ amount_cents: number, currency: string }`). Run `unit_tests`, commit, obtain `full` review on HEAD, publish release, and finish.
