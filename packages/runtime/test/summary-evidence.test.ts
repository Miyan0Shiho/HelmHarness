import { describe, expect, it } from 'vitest';
import type { TraceFields } from '@helmharness/contracts';
import type { DiagnosticPort, EvidenceEncoder } from '../src/diagnostics.js';
import { buildModelMessages } from '../src/context/projection.js';
import { planCompaction, DEFAULT_COMPACTION_CONFIG } from '../src/context/compaction.js';
import type { HistoryMessage } from '../src/domain/messages.js';
import { noteSummaryOutput, quoteTranscript } from '../src/context/summary-evidence.js';

const mask = (s: string) => 'h_' + s.length;
const encoder: EvidenceEncoder = {
  ref: mask, tool: s => s === 'write_file' ? s : mask(s), model: mask, text: (_, s) => ({ version: mask(s) }),
};
const args = JSON.stringify({ path: 'PRIVATE-PATH', content: 'PRIVATE-CONTENT' });
const claim = 'TOOL CALL write_file(' + args + ')';
const result = 'TOOL RESULT (ok):\r\nWrote 15 bytes';
const transcript = '回顾😀\r\n  ' + claim + '\r\n\r\n' + result + '\r\nASSISTANT:\r\ndone';

function inspect(generated: string, input = result) {
  const rows: TraceFields[] = [];
  const port: DiagnosticPort = { record(scope, kind, fields) {
    expect(scope.purpose).toBe('summary');
    expect(kind).toBe('context.segment');
    rows.push(fields(encoder));
  } };
  noteSummaryOutput(port, { sessionId: 's', purpose: 'summary' }, 2,
    [{ role: 'user', content: input }], generated, quoteTranscript(generated));
  expect(rows).toHaveLength(1);
  expect(JSON.stringify(rows)).not.toContain('PRIVATE');
  return { claims: rows[0]!['claims'] as TraceFields[], row: rows[0]! };
}

describe('generated transcript boundaries', () => {
  it('distinguishes a new call from a repeated success line and aligns UTF-16 ranges', () => {
    const { claims, row } = inspect(transcript);
    expect(row).toMatchObject({ segment: 2, truncated: false, quoted: true, transcriptSyntax: true });
    expect(claims).toHaveLength(2);
    expect(claims[0]).toMatchObject({ tool: 'write_file', bytes: 15, adjacentResult: 'ok', inInput: false });
    expect(claims[1]).toMatchObject({ form: 'result', firstLineInInput: true, inInput: true });
    const [start, end] = claims[0]!['range'] as [number, number];
    expect(transcript.slice(start, end)).toBe(claim);
    expect(inspect(transcript, transcript).claims[0]!['inInput']).toBe(true);
  });

  it('does not pair parallel calls with the next result or trust malformed data', () => {
    const malformed = 'TOOL CALL PRIVATE-NAME({BROKEN)';
    const { claims } = inspect([malformed, claim, result, result].join('\n'));
    expect(claims[0]!['fileVersion']).toBeUndefined();
    expect(claims[1]!['adjacentResult']).toBeNull();
    expect(inspect('TOOL CALL write_file(' + 'x'.repeat(70_000) + ')').claims[0]!['argumentsId']).toBeNull();
    const many = inspect((malformed + '\n').repeat(100));
    expect(many.claims).toHaveLength(32);
    expect(many.row['truncated']).toBe(true);
  });

  it('labels historical checkpoints during projection and rolling without altering stored history', () => {
    const prior = { summary: transcript, checkpointId: 'cp', sessionId: 's', coveredMessages: 0,
      cutIndex: 0, createdAt: 1, estimatedTokensBefore: 100, estimatedTokensAfter: 50 };
    const history: HistoryMessage[] = [
      { role: 'user', content: 'question'.repeat(800) },
      { role: 'assistant', content: 'response', reasoning: '', toolCalls: [], finishReason: 'stop' },
    ];
    const rendered = buildModelMessages(history, prior);
    expect(rendered[0]!.content).toContain(quoteTranscript(transcript));
    expect(rendered.slice(1)).toEqual(history);
    const plan = planCompaction(history, prior, {
      ...DEFAULT_COMPACTION_CONFIG, minRecentMessages: 1, targetRecentTokens: 0,
    });
    expect(plan.ok && plan.priorSummary).toBe(quoteTranscript(transcript));
    expect(prior.summary).toBe(transcript);
  });

  it('quotes only transcript-like blocks once and never executes embedded text', () => {
    const safe = quoteTranscript(transcript);
    expect(safe).toContain('UNVERIFIED_TRANSCRIPT');
    expect(safe).not.toMatch(/^[ \t]*(TOOL (CALL|RESULT) |ASSISTANT:)/m);
    expect(quoteTranscript(safe)).toBe(safe);
    for (const normal of ['含有 TOOL CALL 的报告', 'USER: asked about clocks', 'fact only', '']) {
      expect(quoteTranscript(normal)).toBe(normal);
      expect(inspect(normal).claims).toEqual([]);
    }
  });
});
