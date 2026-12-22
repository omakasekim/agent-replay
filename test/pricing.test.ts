import { describe, expect, it } from 'vitest';
import { CLAUDE_PRICE_TABLE, normalizeClaudeModelId, priceRequest, resolveClaudePricing } from '../src/core/pricing.ts';
import { buildReplaySession } from '../src/core/parser.ts';
import { analyzeSessionEfficiency } from '../src/core/diagnostics.ts';

describe('Claude price table (platform.claude.com pricing, 2026-12-22)', () => {
  it.each([
    ['claude-opus-5-5', 'claude-opus-5-5', 4, 20],
    ['claude-opus-5-6', 'claude-opus-5-6', 4, 20],
    ['claude-sonnet-5-5', 'claude-sonnet-5-5', 2, 10],
    ['claude-sonnet-5-6', 'claude-sonnet-5-6', 2, 10],
    ['claude-haiku-5-5', 'claude-haiku-5-5', 0.1, 0.5],
    ['claude-fable-5-2', 'claude-fable-5-2', 8, 40],
    ['claude-opus-5-5[1m]', 'claude-opus-5-5', 4, 20],
    ['global.anthropic.claude-fable-5-2', 'claude-fable-5-2', 8, 40],
    ['anthropic.claude-haiku-5-5', 'claude-haiku-5-5', 0.1, 0.5],
    ['claude-sonnet-4-5-20250929', 'claude-sonnet-4-5', 3, 15],
    ['us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'claude-sonnet-4-5', 3, 15],
    ['claude-sonnet-4-5@20250929', 'claude-sonnet-4-5', 3, 15],
    ['claude-opus-4-1-20250805', 'claude-opus-4-1', 15, 75],
    ['claude-opus-4-20250514', 'claude-opus-4', 15, 75],
    ['claude-sonnet-4-20250514', 'claude-sonnet-4', 3, 15],
    ['claude-haiku-4-5-20251001', 'claude-haiku-4-5', 1, 5],
    ['Claude-Opus-4-6', 'claude-opus-4-6', 5, 25],
  ])('maps %s to %s', (raw, id, input, output) => {
    const p = resolveClaudePricing(raw);
    expect(p?.id).toBe(id);
    expect(p?.inputPerM).toBe(input);
    expect(p?.outputPerM).toBe(output);
  });

  it('does not confuse model generations that share a prefix', () => {
    expect(resolveClaudePricing('claude-opus-4')?.id).toBe('claude-opus-4');
    expect(resolveClaudePricing('claude-opus-4-1')?.id).toBe('claude-opus-4-1');
    expect(resolveClaudePricing('claude-sonnet-5')?.id).toBe('claude-sonnet-5');
    expect(resolveClaudePricing('claude-fable-5')?.cacheReadPerM).toBe(1);
    expect(resolveClaudePricing('claude-fable-5-1')?.cacheReadPerM).toBe(0.25);
  });

  it('returns undefined for unknown or unlisted models', () => {
    expect(resolveClaudePricing('claude-3-5-sonnet-20241022')).toBeUndefined();
    expect(resolveClaudePricing('gpt-4.1')).toBeUndefined();
    expect(resolveClaudePricing('claude-code-transcript')).toBeUndefined();
    expect(resolveClaudePricing(undefined)).toBeUndefined();
    expect(normalizeClaudeModelId(' claude-opus-5-5-20261101 ')).toBe('claude-opus-5-5');
  });

  it('keeps cache writes at 1.25x (5m) and 2x (1h) of base input for every row', () => {
    for (const r of CLAUDE_PRICE_TABLE) {
      expect(r.cacheWrite5mPerM).toBeCloseTo(r.inputPerM * 1.25, 10);
      expect(r.cacheWrite1hPerM).toBeCloseTo(r.inputPerM * 2, 10);
    }
  });

  it('prices Claude Haiku 5.5 requests over 100k prompt tokens at the higher tier', () => {
    const haiku = resolveClaudePricing('claude-haiku-5-5')!;
    expect(priceRequest(haiku, { inputTokens: 100_000, cacheReadTokens: 0, outputTokens: 1_000_000 })).toBeCloseTo(0.01 + 0.5, 10);
    expect(priceRequest(haiku, { inputTokens: 60_000, cacheReadTokens: 50_000, outputTokens: 1_000_000 })).toBeCloseTo(
      (60_000 * 0.5 + 50_000 * 0.05) / 1e6 + 2.5,
      10,
    );
  });
});

describe('transcript costs use the transcript model', () => {
  const line = (model: string, usage: Record<string, unknown>) =>
    JSON.stringify({
      timestamp: '2026-12-22T00:00:00.000Z',
      message: { model, usage, content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] },
    });

  it('prices a claude-opus-5-5 JSONL step at $4 in / $0.20 cache read / $5 and $8 cache write / $20 out', () => {
    const session = buildReplaySession(
      line('claude-opus-5-5', {
        input_tokens: 1_000_000,
        cache_read_input_tokens: 1_000_000,
        output_tokens: 1_000_000,
        cache_creation_input_tokens: 2_000_000,
        cache_creation: { ephemeral_5m_input_tokens: 1_000_000, ephemeral_1h_input_tokens: 1_000_000 },
      }),
    );
    expect(session.model).toBe('claude-opus-5-5');
    expect(session.steps[0].costUsd).toBeCloseTo(4 + 0.2 + 5 + 8 + 20, 10);
  });

  it('treats a bare cache_creation_input_tokens count as 5-minute writes', () => {
    const session = buildReplaySession(
      line('claude-sonnet-5-5', { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000 }),
    );
    expect(session.steps[0].costUsd).toBeCloseTo(2.5, 10);
  });

  it('falls back to the flat estimate for unknown models', () => {
    const session = buildReplaySession(line('some-other-model', { input_tokens: 1_000_000, output_tokens: 1_000_000 }));
    expect(session.steps[0].costUsd).toBeCloseTo(18, 10);
  });

  it('prices step-array sessions by their declared model', () => {
    const session = buildReplaySession(
      JSON.stringify({
        model: 'claude-fable-5-2',
        steps: [{ kind: 'read', summary: 'r', inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 0 }],
      }),
    );
    expect(session.steps[0].costUsd).toBeCloseTo(8, 10);
  });

  it('lists the current Claude lineup first in the cost comparator', () => {
    const session = buildReplaySession(line('claude-opus-5-5', { input_tokens: 1_000_000, output_tokens: 0 }));
    const eff = analyzeSessionEfficiency(session);
    expect(eff.modelComparisons.slice(0, 4).map((m) => m.id)).toEqual([
      'claude-fable-5-2',
      'claude-opus-5-6',
      'claude-sonnet-5-6',
      'claude-haiku-5-5',
    ]);
    expect(eff.modelComparisons[1].totalUsd).toBe(4);
    expect(eff.modelComparisons[3].totalUsd).toBe(0.5);
  });
});
