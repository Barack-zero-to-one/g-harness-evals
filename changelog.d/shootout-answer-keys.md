### Fixed

- **20 tries in the November model shootout had received the task's answer key and now count as fails.** Six setups on DeepSeek V4.1 Flash 1017, Grok 4.7 and GLM 5.3 score lower and cost more per solve. OpenClaw on Grok 4.7 moves from rank 3 to rank 4. No comparison label or recommendation changes. The first-published figures are kept in `docs/corrections/2026-12-23-answer-keys/`.
- `scripts/frontier-harbor/shootout.ts` takes `--lookup-fails <file>`, as `analyze.ts` does.
