// The assistants a connect trial runs by itself, each with the model it is tried on, and where its newest version is read. An
// assistant that is only an app (Muse, Grok Bot, Claude, ChatGPT) is not here: a person goes through docs/connect-by-hand.md.
export interface ConnectHarnessConfig {
  model: string;
  /** The run's budget when --cap-usd names none (default 5). Grok's reasoning has no limit but its 500,000-token window, so each request sets aside over $3, and three can be out at once. */
  cap_usd?: number;
  /** The most output tokens one request may ask for: the run's budget must cover it before the request goes out. Claude Code and OpenClaw ask for 128,000. */
  max_output_tokens?: number;
  /** The npm package, or else the address that answers with the newest version. */
  npm?: string;
  channel?: string;
}

export const CONNECT_HARNESSES = {
  'claude-code': { model: 'anthropic:claude-opus-5-6', max_output_tokens: 128_000, npm: '@anthropic-ai/claude-code' },
  codex: { model: 'openai:gpt-6.3-astra', npm: '@openai/codex' },
  openclaw: { model: 'anthropic:claude-opus-5-6', max_output_tokens: 128_000, npm: 'openclaw' },
  'muse-code': { model: 'openrouter:meta/muse-wonder', channel: 'https://api.meta.ai/muse-code/channels/muse-stable' },
  'grok-build': { model: 'openrouter:x-ai/grok-4.7', cap_usd: 20, channel: 'https://x.ai/cli/stable' },
} as const satisfies Record<string, ConnectHarnessConfig>;
export type ConnectHarness = keyof typeof CONNECT_HARNESSES;
