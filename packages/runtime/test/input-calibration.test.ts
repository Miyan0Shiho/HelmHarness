import { describe, expect, it } from 'vitest';
import { inputIdentity, InputCalibration, usablePromptCount } from '../src/context/input-calibration.js';
import { UsageReports } from '../src/domain/token-usage.js';
import type { AssistantMessage } from '../src/domain/messages.js';

const anchor: AssistantMessage = { role: 'assistant', content: 'done', finishReason: 'stop', reasoning: '', toolCalls: [] };
const budget = (total: number, fixed = 585) => ({
  inputTokens: total, projectionTokens: total - fixed, toolTokens: 220, instructionTokens: fixed - 220,
  baseSystemTokens: fixed - 220, additionalInstructionTokens: 0, contextWindowTokens: 15360,
  availableInputTokens: 6656, reservedOutputTokens: 8192, safetyMarginTokens: 512,
});
const identity = inputIdentity('A', null, 'rule', [], []);
function seed(actual: number | null = 5839) {
  const guard = new InputCalibration();
  guard.record('s', identity, 0, anchor, 'previous', budget(4417), 0, actual);
  return guard;
}

describe('prompt calibration using the preceding request', () => {
  it('detects the undercount before the next call, without reading its usage or touching a different session', () => {
    const guard = seed();
    expect(guard.take('sibling', identity, [anchor], budget(5080), 0)).toBeNull();
    const row = guard.take('s', identity, [anchor], budget(5080), 0)!;
    expect(row.previousRaw).toBe(4417);
    expect(row.previousHistory).toBe(3832);
    expect(5080 + row.correction).toBe(6749);
    expect(guard.take('s', identity, [anchor], budget(5080), 0)).toBeNull();
  });

  it('does not reuse a checkpoint, instruction, tool, model or hook change, or a rewritten anchor', () => {
    for (const changed of [
      inputIdentity('B', null, 'rule', [], []), inputIdentity('A', 'compact', 'rule', [], []),
      inputIdentity('A', null, 'other', [], []),
      inputIdentity('A', null, 'rule', [{ name: 'list', description: '', inputSchema: {}, requiresApproval: false }], []),
      inputIdentity('A', null, 'rule', [], [{ role: 'system', content: 'late hook' }]),
    ]) expect(seed().take('s', changed, [anchor], budget(5080), 0)).toBeNull();
    expect(seed().take('s', identity, [{ ...anchor, content: 'changed' }], budget(5080), 0)).toBeNull();
    expect(seed().take('s', identity, [anchor], budget(4300), 0)).toBeNull();
  });

  it('uses the total residual while excluding temporary advice from the growing prefix', () => {
    const guard = new InputCalibration();
    const raw = budget(4417);
    guard.record('s', identity, 0, anchor, 'added', raw, 32, 4517, 200);
    const result = guard.take('s', identity, [anchor], budget(5080), 32);
    expect(result).toMatchObject({ previousRaw: 4417, previousActual: 4517, previousHistory: 3600,
      previousTransient: 200, correction: Math.ceil(100 * (5080 - 585 - 32) / 3600) });
    for (const invalid of [-1, 9999, 0.2, NaN]) {
      guard.record('s', identity, 0, anchor, 'invalid', raw, 32, 4517, invalid);
      expect(guard.take('s', identity, [anchor], budget(5080), 32)).toBeNull();
    }
  });

  it('never reduces the static estimate or extrapolates an extreme mismatch', () => {
    for (const n of [null, -1, 4400, 4417, 9000, NaN]) {
      expect(seed(n).take('s', identity, [anchor], budget(5080), 0)).toBeNull();
    }
    expect(usablePromptCount(null)).toBeNull();
    const u = { promptTokens: 300, completionTokens: 20, totalTokens: 320 };
    expect(usablePromptCount(u)).toBe(300);
    const reports = new UsageReports();
    reports.add(u);
    reports.add({ ...u, cachedPromptTokens: 1 });
    expect(usablePromptCount(reports.value)).toBe(300);
    reports.add({ ...u, cachedPromptTokens: 2 });
    expect(reports.conflicting).toBe(true);
    expect(usablePromptCount(reports.value)).toBeNull();
    for (const bad of [{ totalTokens: 301 }, { cachedPromptTokens: 301 }, { reasoningTokens: 21 },
      { cachedPromptTokens: 180, cacheMissPromptTokens: 140 }]) expect(usablePromptCount({ ...u, ...bad })).toBeNull();
  });
});
