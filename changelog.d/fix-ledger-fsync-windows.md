### Fixed

- The budget ledger works on Windows: `fsyncPath` in `runner/ledger/budget-ledger.ts` opened files read-only and fsynced directories, which Windows refuses with `EPERM: operation not permitted, fsync`, so every ledger user stopped there, including the keyless `bun run quick-eval --mock` smoke. On Windows it now opens files read-write and skips directories; other systems are unchanged. Contributed by @Barack-zero-to-one.
