import { describe, expect, it } from 'vitest';
import { estimateTokens } from '../src/internal/estimate.js';

describe('conservative token estimate', () => {
  it('keeps ASCII at roughly four characters per token', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('abcdefgh')).toBe(2);
    expect(estimateTokens('a'.repeat(1_600))).toBe(400);
  });

  it('charges non-ASCII text conservatively instead of using UTF-16 length', () => {
    expect(estimateTokens('你好')).toBe(2);
    expect(estimateTokens('🙂')).toBe(2);
    expect(estimateTokens('abc你好🙂')).toBe(5);
    expect(estimateTokens('中文ABC🙂')).toBe(5);
  });

  it('is not a precise tokenizer and overestimates wide text', () => {
    expect(estimateTokens('你好世界')).toBeGreaterThan(2);
    expect(estimateTokens('👩‍💻')).toBeGreaterThanOrEqual(2);
  });
});
