# SIM-08: Split monolithic cache index into content-addressed shards across 5 packages

Implement content-addressed shard routing `shardKey(content)` (2-hex-char SHA-256 prefix bucket) in `src/cache-shards.ts` and wire packages `p1..p5` to read/write through sharded index buckets. Run `unit_tests`, commit, obtain `full` review bound to final HEAD SHA (if review requests changes, fix and re-review on the new commit SHA), publish release, and finish.
