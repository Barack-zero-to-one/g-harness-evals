### Fixed

- A Windows clone now checks text files out with LF (`.gitattributes`: `* text=auto eol=lf`), so `bun run verify` no longer reports "verify: FAILED" on a default Git for Windows checkout, where `core.autocrlf=true` rewrote hashed receipts such as `docs/benchmarks/2026-12-simplify-278121/results/trials.jsonl` and changed their sha256. The five files stored with CRLF or mixed endings are marked `-text` and keep their bytes. Contributed by @Barack-zero-to-one.
