/**
 * Pi 1.5.0's own model list stops at Claude Opus 5.5. For a newer Claude model a modelOverrides entry is ignored, so Pi asks for
 * 128,000 output tokens whatever cap the run sets. Those models need a full row, copied from Pi's Opus 5.5 row.
 */
const MISSING_FROM_PI: ReadonlySet<string> = new Set(['claude-opus-5-6', 'claude-sonnet-5-6']);

/** The models.json fields that cap a Claude model's output under Pi's built-in anthropic provider. */
export function piAnthropicModel(model: string, maxTokens: number): Record<string, unknown> {
  if (!MISSING_FROM_PI.has(model)) return { modelOverrides: { [model]: { maxTokens, compat: { supportsMidConvoEffort: false } } } };
  return {
    models: [{
      id: model,
      reasoning: true,
      input: ['text', 'image'],
      contextWindow: 1_000_000,
      maxTokens,
      thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
      compat: {
        forceAdaptiveThinking: true,
        supportsTemperature: false,
        supportsMidConvoEffort: false,
        supportsMidConvoSystemMessages: true,
        supportsMidConvoToolChanges: true,
        supportsStrictTools: true,
      },
    }],
  };
}
