# Knowing-Doing Minimal Baseline (`knowing-doing-min`)

Dedicated 7-model minimal MCP tool-calling loop used as the common baseline across all seven frontier models in the Knowing-Doing Gap Benchmark (`docs/knowing-doing.md`).

Kept separate from `harnesses/harness-zero/` so existing pinned `harness-zero` artifacts and prior study hashes remain unchanged.

## Supported Provider Wires

- `anthropic`: `POST <base>/v1/messages` (`x-api-key`), preserves thinking blocks on tool replay.
- `openai`: `POST <base>/v1/responses` (`Authorization: Bearer`, `store: false`), preserves encrypted reasoning items on tool replay.
- `google`: `POST <base>/v1beta/models/<model>:generateContent` (`x-goog-api-key` header only, never `?key=` query params), preserves `thoughtSignature` across multi-turn tool replay, defaults `maxOutputTokens` to `24576` for Gemini 4 models.
- `xai`: `POST <base>/v1/chat/completions` (`Authorization: Bearer`).
- `openrouter`: `POST <base>/v1/chat/completions` (`Authorization: Bearer`, `provider.allow_fallbacks = false`).
