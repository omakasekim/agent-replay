/**
 * Anthropic Claude API list prices, USD per million tokens (MTok).
 *
 * Source: https://platform.claude.com/docs/en/about-claude/pricing ("Model pricing"),
 * retrieved 2026-12-22. Standard (global) first-party rates: no Batch API discount,
 * fast mode, or `inference_geo: "us"` multiplier. Model IDs from
 * https://platform.claude.com/docs/en/models/overview (same date).
 *
 * Retired models stay in the table while the page still lists their prices, so old
 * transcripts keep pricing correctly.
 */
export interface ClaudePriceRow {
  /** Claude API model ID without a date suffix, e.g. `claude-opus-5-5`. */
  id: string;
  label: string;
  inputPerM: number;
  cacheWrite5mPerM: number;
  cacheWrite1hPerM: number;
  cacheReadPerM: number;
  outputPerM: number;
  /** Higher per-request prices once a request's prompt exceeds `aboveTokens` (Claude Haiku 5.5). */
  longContext?: {
    aboveTokens: number;
    inputPerM: number;
    cacheWrite5mPerM: number;
    cacheWrite1hPerM: number;
    cacheReadPerM: number;
    outputPerM: number;
  };
}

const row = (
  id: string,
  label: string,
  inputPerM: number,
  cacheWrite5mPerM: number,
  cacheWrite1hPerM: number,
  cacheReadPerM: number,
  outputPerM: number,
): ClaudePriceRow => ({ id, label, inputPerM, cacheWrite5mPerM, cacheWrite1hPerM, cacheReadPerM, outputPerM });

export const CLAUDE_PRICING_SOURCE = 'https://platform.claude.com/docs/en/about-claude/pricing';
export const CLAUDE_PRICING_RETRIEVED = '2026-12-22';

export const CLAUDE_PRICE_TABLE: ClaudePriceRow[] = [
  row('claude-fable-5-2', 'Claude Fable 5.2', 8, 10, 16, 0.2, 40),
  row('claude-mythos-5-2', 'Claude Mythos 5.2', 8, 10, 16, 0.2, 40),
  row('claude-fable-5-1', 'Claude Fable 5.1', 10, 12.5, 20, 0.25, 50),
  row('claude-mythos-5-1', 'Claude Mythos 5.1', 10, 12.5, 20, 0.25, 50),
  row('claude-fable-5', 'Claude Fable 5', 10, 12.5, 20, 1, 50),
  row('claude-mythos-5', 'Claude Mythos 5', 10, 12.5, 20, 1, 50),
  row('claude-opus-5-6', 'Claude Opus 5.6', 4, 5, 8, 0.2, 20),
  row('claude-opus-5-5', 'Claude Opus 5.5', 4, 5, 8, 0.2, 20),
  row('claude-opus-5', 'Claude Opus 5', 5, 6.25, 10, 0.5, 25),
  row('claude-opus-4-8', 'Claude Opus 4.8', 5, 6.25, 10, 0.5, 25),
  row('claude-opus-4-7', 'Claude Opus 4.7', 5, 6.25, 10, 0.5, 25),
  row('claude-opus-4-6', 'Claude Opus 4.6', 5, 6.25, 10, 0.5, 25),
  row('claude-opus-4-5', 'Claude Opus 4.5', 5, 6.25, 10, 0.5, 25),
  row('claude-opus-4-1', 'Claude Opus 4.1', 15, 18.75, 30, 1.5, 75),
  row('claude-opus-4', 'Claude Opus 4', 15, 18.75, 30, 1.5, 75),
  row('claude-sonnet-5-6', 'Claude Sonnet 5.6', 2, 2.5, 4, 0.1, 10),
  row('claude-sonnet-5-5', 'Claude Sonnet 5.5', 2, 2.5, 4, 0.1, 10),
  row('claude-sonnet-5', 'Claude Sonnet 5', 2, 2.5, 4, 0.2, 10),
  row('claude-sonnet-4-6', 'Claude Sonnet 4.6', 3, 3.75, 6, 0.3, 15),
  row('claude-sonnet-4-5', 'Claude Sonnet 4.5', 3, 3.75, 6, 0.3, 15),
  row('claude-sonnet-4', 'Claude Sonnet 4', 3, 3.75, 6, 0.3, 15),
  {
    ...row('claude-haiku-5-5', 'Claude Haiku 5.5', 0.1, 0.125, 0.2, 0.01, 0.5),
    longContext: {
      aboveTokens: 100_000,
      inputPerM: 0.5,
      cacheWrite5mPerM: 0.625,
      cacheWrite1hPerM: 1,
      cacheReadPerM: 0.05,
      outputPerM: 2.5,
    },
  },
  row('claude-haiku-4-5', 'Claude Haiku 4.5', 1, 1.25, 2, 0.1, 5),
];

const BY_ID = new Map(CLAUDE_PRICE_TABLE.map((r) => [r.id, r]));

/**
 * Reduces a model ID as it appears in transcripts to its table key:
 * drops cloud prefixes (`anthropic.`, `global.anthropic.`, `us.anthropic.`), context
 * suffixes (`[1m]`), Bedrock version tags (`-v1:0`), and snapshot dates
 * (`-20250929`, `@20250929`).
 */
export function normalizeClaudeModelId(modelId: string): string {
  let id = modelId.trim().toLowerCase();
  id = id.replace(/\[[^\]]*\]$/, '');
  const at = id.lastIndexOf('claude-');
  if (at > 0) id = id.slice(at);
  id = id.replace(/-v\d+(:\d+)?$/, '');
  id = id.replace(/[-@]\d{8}$/, '');
  return id;
}

/** Price row for a transcript model ID, or `undefined` if the model is not in the table. */
export function resolveClaudePricing(modelId: string | undefined): ClaudePriceRow | undefined {
  if (!modelId) return undefined;
  return BY_ID.get(normalizeClaudeModelId(modelId));
}

export interface RequestUsage {
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
}

/** USD cost of one API request. Tiered models are priced on that request's total prompt length. */
export function priceRequest(pricing: ClaudePriceRow, usage: RequestUsage): number {
  const w5 = usage.cacheWrite5mTokens ?? 0;
  const w1 = usage.cacheWrite1hTokens ?? 0;
  const prompt = usage.inputTokens + usage.cacheReadTokens + w5 + w1;
  const p = pricing.longContext && prompt > pricing.longContext.aboveTokens ? pricing.longContext : pricing;
  return (
    (usage.inputTokens * p.inputPerM +
      usage.cacheReadTokens * p.cacheReadPerM +
      w5 * p.cacheWrite5mPerM +
      w1 * p.cacheWrite1hPerM +
      usage.outputTokens * p.outputPerM) /
    1_000_000
  );
}
