import { describe, expect, it } from 'vitest';
import type { TraceFields } from '@helmharness/contracts';
import type { DiagnosticPort, EvidenceEncoder } from '../src/diagnostics.js';
import { buildModelMessages } from '../src/context/projection.js';
import { planCompaction, DEFAULT_COMPACTION_CONFIG } from '../src/context/compaction.js';
import type { HistoryMessage } from '../src/domain/messages.js';
import { noteSummaryOutput, quoteTranscript, startsUnverifiedExchange } from '../src/context/summary-evidence.js';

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

  it('rejects a leading novel call and receipt together, not prose or a copied exchange', () => {
    const generated = '\r\n  ' + claim + '\n\n' + result;
    const detect = (text: string, input = 'USER:\nstart') =>
      startsUnverifiedExchange([{ role: 'user', content: input }], text);
    expect(detect(generated)).toBe(true);
    expect(detect(generated, 'mentioned ' + claim + ' here')).toBe(true);
    expect(detect(generated, '  ' + claim + '\r')).toBe(false);
    expect(detect(generated, result)).toBe(false);
    expect(detect('Quote only\n' + generated)).toBe(false);
    expect(detect(quoteTranscript(generated))).toBe(false);
    expect(detect(claim + '\nTOOL RESULT (ok):\nUSER:\nnext')).toBe(false);
    expect(detect(claim + '\nTOOL RESULT (error):\r\nnovel')).toBe(true);
    expect(detect(claim + '\n' + claim + '\n' + result)).toBe(true);
    expect(detect(claim)).toBe(false);
    expect(detect('')).toBe(false);
    expect(inspect(generated, 'prefix ' + claim).claims[0]!['inInput']).toBe(false);
  });

  it('checks the whole leading batch but does not pair calls to receipts by order', () => {
    const a = 'TOOL CALL read_file({"path":"source"})';
    const b = 'TOOL CALL read_file({"path":"second"})';
    const c = 'TOOL RESULT (ok):\nA known first line\nknown trailing line';
    const d = 'TOOL RESULT (error):\nA new first line';
    const batch = [a, b, c, d].join('\n');
    const test = (input: string, output = batch) => startsUnverifiedExchange([{ role: 'user', content: input }], output);
    expect(test('')).toBe(true);
    expect(test(a + '\n' + c)).toBe(true);
    expect(test(a + '\n' + c, 'ASSISTANT:\n' + batch)).toBe(true);
    expect(test(a + '\n' + c, (a + '\r\n').repeat(64) + batch)).toBe(true);
    expect(test(a + '\n' + b)).toBe(false);
    expect(test(c + '\n' + d)).toBe(false);
    expect(test('', 'Evidence below\n' + batch)).toBe(false);
    expect(test('', '> ' + batch)).toBe(false);
    expect(test('', a + '\n\n' + b + '\nTOOL RESULT (ok):\nUSER:\nhello')).toBe(false);
  });

  it.each(['incomplete', 'unverified_exchange'] as const)('records only coordinates for %s', reason => {
    const rows: TraceFields[] = [];
    const fail = (): never => { throw new Error('no literals or references'); };
    noteSummaryOutput({ record(_s, _k, fields) {
      rows.push(fields({ ...encoder, text: fail, ref: fail }));
    } }, { sessionId: 's', purpose: 'summary' }, 2, [{ role: 'user', content: result }], transcript, null, reason);
    const row = rows[0]!;
    expect(row).toMatchObject({ stage: 'summary_discarded', reason, transcriptSyntax: true, generatedChars: transcript.length });
    expect(row['candidate']).toBeUndefined();
    expect(row['generated']).toBeUndefined();
    expect(JSON.stringify(row)).not.toContain('PRIVATE');
    expect(row['claims']).toEqual([
      { form: 'call', tool: 'write_file', range: expect.any(Array), inInput: false },
      { form: 'result', outcome: 'ok', range: expect.any(Array), inInput: true, firstLineInInput: true },
    ]);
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
