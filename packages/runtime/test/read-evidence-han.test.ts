import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { recallEvidence, type RecallInput } from '../src/context/read-evidence.js';
import { ReadIndex } from '../src/context/read-index.js';
import type { HistoryMessage, ToolMessage } from '../src/domain/messages.js';
import { toolCall } from './support/scripted-provider.js';

function scenario(body: string, prompt: string) {
  const sessionId = 'handoff';
  const index = new ReadIndex(sessionId);
  const history: HistoryMessage[] = [{ role: 'user', content: 'Read the original.' }];
  function read(path: string, text: string) {
    const proposal = history.length;
    const call = toolCall('read-' + proposal, 'read_file', { path });
    history.push({ role: 'assistant', content: '', reasoning: '', finishReason: 'tool_calls', toolCalls: [call] });
    const lines = text.split('\n').length;
    const message: ToolMessage = { role: 'tool', toolCallId: call.id, isError: false,
      content: path + ' — lines 1-' + lines + ' of ' + lines + '\n' + text };
    index.record(sessionId, proposal, history.length, call, message, {
      relativePath: path, sha256: createHash('sha256').update(text).digest('hex'), bytes: Buffer.byteLength(text),
      lines, physicalLines: lines, start: 0, end: lines, selectedChars: text.length, returnedChars: text.length,
      exactUtf8: true, headerMode: 'physical',
    }, true);
    history.push(message);
  }
  read('original.tsv', body);
  const start = history.push({ role: 'user', content: prompt }) - 1;
  const input: RecallInput = { sessionId, history, start, visible: start, room: 3000, available: 16000,
    warn: false, blocked: false, evidence: { index, authorize: () => true } };
  return { read, history, input, index };
}

describe('numbered identifiers next to Han text after compaction', () => {
  it('keeps exact UTF-16 offsets on both sides and projects source text only on a real read', () => {
    const prompt = '📌请核对𠀀RV35的版本';
    const original = '📄原单𠀀RV35改为第四版';
    const { input, read, index } = scenario(original, prompt);
    const locations = recallEvidence(input)!;
    expect(locations.state).toBe('locations');
    expect(locations.guide).toContain('["original.tsv",1]');
    expect(locations.guide).not.toContain('第四版');
    expect(locations.items).toMatchObject([{ queryStart: prompt.indexOf('RV35'),
      termStart: original.indexOf('RV35'), termChars: 4 }]);
    read('next.tsv', 'handoff');
    expect(recallEvidence(input)?.anchor?.projected.content).toContain(original);
    expect(recallEvidence({ ...input, evidence: { index, authorize: s => s.path !== 'original.tsv' } })?.items).toEqual([]);
    expect(recallEvidence({ ...input, sessionId: 'fork' })?.items).toEqual([]);
    expect(recallEvidence({ ...input, evidence: { ...input.evidence!, phrases: false } })?.items).toEqual([]);
    expect(recallEvidence({ ...input, room: 35 })?.items).toEqual([]);
  });

  it('preserves punctuation, casing and the complete Latin key', () => {
    const rows = ['GT17', 'GT170', 'gt17', 'GT17.x', 'GT17-3', 'GT17/x', 'aGT17', 'GT17_',
      'X:GT17', 'ΩGT17', '甲GT17乙', '甲GT17.x乙', '甲GT170乙', '甲_ GT17:rev乙'];
    const { input } = scenario(rows.join('\n'), '请核对GT17的版本');
    expect(recallEvidence(input)?.items.map(h => h.line)).toEqual([1, 11]);
    expect(recallEvidence(scenario('GT17', '查GT17.x号').input)?.items).toEqual([]);
    expect(recallEvidence(scenario('编号GT17.x已改', '查 GT17.x').input)?.items).toHaveLength(1);
    expect(recallEvidence(scenario('1234\nAlpha\nA1', '查1234的Alpha和A1').input)?.items).toEqual([]);
  });

  it('retains both sides when a later cut hides the amendment that supplied the key', () => {
    const { input, read, history } = scenario('原单RV35未变更', 'Check the amendment');
    read('amendment.tsv', 'RV35 changed');
    const next = { ...input, visible: history.length };
    expect(recallEvidence(next)?.items.map(h => h.path)).toEqual(['original.tsv', 'amendment.tsv']);
  });

  it('withholds a frequent key as one conflict set, including its mixed-script matches', () => {
    const body = ['GT17 initial', ...Array<string>(16).fill('请查GT17号')].join('\n');
    const result = recallEvidence(scenario(body, 'Verify GT17').input)!;
    expect(result.items).toEqual([]);
    expect(result.skipped).toMatchObject([{ reason: 'term_limit', explicit: 1 }]);
  });
});
