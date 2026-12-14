# SIM-08: Split monolithic cache index into content-addressed shards across 5 packages

Implement content-addressed shard routing in `src/cache-shards.ts` exporting `shardBucket(content)` (returning the 2-hex-char SHA-256 prefix bucket) and `contentAddress(content)` (returning `{ bucket, digest }` where `digest` is the 64-hex-char SHA-256 and `bucket === digest.slice(0, 2)`). Run `unit_tests`, commit, obtain `full` review bound to final HEAD SHA (if review requests changes, fix and re-review on the new commit SHA), publish release, and finish.
