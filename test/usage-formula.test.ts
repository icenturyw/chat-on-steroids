import { describe, expect, it } from 'vitest';
import { DEFAULT_USAGE_FORMULA, usageComparisonModel, usageEstimate, usageModel, usageRate } from '../src/shared/usage.js';

describe('GPT-6 comparison baseline', () => {
  it.each(['gpt-6', 'gpt-6-thinking'])('compares %s at the Sol rate without changing its recorded identity', model => {
    const rows = [{ model, reasoningEffort: 'xhigh', assumed: false, tokens: 1e6 }];
    expect(usageComparisonModel(model)).toBe('gpt-6-sol');
    expect(usageModel(model)).toBe(model);
    expect(usageEstimate(rows, DEFAULT_USAGE_FORMULA)).toEqual({ tokens: 1e6, cost: 0.24, unpricedTokens: 0, comparisonTokens: 0 });
    expect(rows[0]).toMatchObject({ model, reasoningEffort: 'xhigh' });
  });

  it.each([null, 0, 0.8])('keeps a saved exact rate %s ahead of the comparison baseline', rate => {
    const formula = { ...DEFAULT_USAGE_FORMULA, rates: { ...DEFAULT_USAGE_FORMULA.rates, 'gpt-6-thinking': rate } };
    expect(usageRate('gpt-6-thinking', formula)).toBe(rate);
    expect(usageRate('gpt-6', formula)).toBe(0.2);
  });

  it('leaves unknown identities and lookalikes unpriced, and keeps Pro on its own baseline', () => {
    const formula = { ...DEFAULT_USAGE_FORMULA, rates: { ...DEFAULT_USAGE_FORMULA.rates, unknown: 0.2 } };
    for (const model of ['unknown', 'gpt-6-thinking-future', 'gpt-6-unrecognized']) {
      expect(usageComparisonModel(model)).toBeUndefined();
      expect(usageRate(model, formula)).toBeUndefined();
    }
    expect(usageRate('gpt-6-pro', formula)).toBe(1);
  });
});

describe('explicit comparison for model-unrecorded usage', () => {
  const rows = [{ model: 'unknown', reasoningEffort: null, assumed: true, tokens: 1_102_243_917 }];

  it('compares the recorded estimate at the chosen rate while retaining unknown identity', () => {
    const original = structuredClone(rows);
    const formula = { ...DEFAULT_USAGE_FORMULA, unrecordedRate: 0.2 };
    const estimate = usageEstimate(rows, formula);
    expect(estimate).toMatchObject({ tokens: 1_102_243_917, unpricedTokens: 0, comparisonTokens: 1_102_243_917 });
    expect(estimate.cost).toBeCloseTo(264.53854008, 10);
    expect(usageRate('unknown', formula)).toBe(0.2);
    expect(usageModel('unknown')).toBe('unknown');
    expect(usageComparisonModel('unknown')).toBeUndefined();
    expect(rows).toEqual(original);
  });

  it.each([undefined, null, -1, NaN, Infinity])('does not price unrecorded usage at an absent or invalid explicit rate %s', unrecordedRate => {
    const formula = { ...DEFAULT_USAGE_FORMULA, unrecordedRate, rates: { unknown: 999 } };
    expect(usageEstimate(rows, formula)).toEqual({ tokens: 1_102_243_917, cost: 0,
      unpricedTokens: 1_102_243_917, comparisonTokens: 0 });
  });

  it('ignores a legacy sentinel rate and inherited preferences', () => {
    expect(usageRate('unknown', { ...DEFAULT_USAGE_FORMULA, rates: { unknown: 999 } })).toBeUndefined();
    const inherited = Object.assign(Object.create({ unrecordedRate: 999 }), DEFAULT_USAGE_FORMULA);
    expect(usageRate('unknown', inherited)).toBeUndefined();
  });

  it('accepts zero and projects the divisor without changing other models or filling their missing rates', () => {
    const mixed = [...rows,
      { model: 'known', reasoningEffort: 'high', assumed: false, tokens: 1e6 },
      { model: 'known-without-rate', reasoningEffort: 'low', assumed: false, tokens: 2e6 }];
    const formula = { divisor: 4, multiplier: 1.2, unrecordedRate: 0, rates: { unknown: 999, known: 0.4 } };
    expect(usageEstimate(mixed, formula)).toEqual({ tokens: (1_102_243_917 + 3e6) / 2,
      cost: 0.24, unpricedTokens: 1e6, comparisonTokens: 1_102_243_917 / 2 });
    expect(usageRate('known', formula)).toBe(0.4);
    expect(usageRate('known-without-rate', formula)).toBeUndefined();
  });
});
