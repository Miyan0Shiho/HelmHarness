import { createHash } from 'node:crypto';
import type { TraceFields } from '@helmharness/contracts';
import { observe, type DiagnosticPort, type TraceScope } from '../diagnostics.js';
import type { ModelMessage } from '../domain/messages.js';
import { estimateTokens } from '../internal/estimate.js';

// Only detect the transcript syntax emitted by our own formatter. Free-form
// claims still require human verification. Never evaluate or execute the text.
const looksLikeTool = /^[ \t]*TOOL (?:CALL |RESULT \((?:ok|error)\):)/im;
const structuralLine = /^[ \t]*(?:TOOL (?:CALL |RESULT \((?:ok|error)\):)|(?:USER|ASSISTANT|SYSTEM):)/gim;
const notice = 'UNVERIFIED_TRANSCRIPT. These are generated notes. Check actual tool results and approvals. ' +
  'Respect denials. Verify uncertain state with read-only checks.';

export function quoteTranscript(value: string): string {
  if (!looksLikeTool.test(value)) return value;
  return notice + '\n' + value.replace(structuralLine, token => '> ' + token);
}

const maxClaims = 32;
const maxLine = 64 * 1024;
function* linesOf(value: string) {
  let prev = '', pending = '', start = 0;
  for (const m of value.matchAll(/[^\n\r\u2028\u2029]+/g)) {
    const next = m[0].trim();
    if (!next) continue;
    if (pending) yield { line: pending, start, prev, next };
    prev = pending;
    pending = next;
    start = m.index! + m[0].indexOf(next);
  }
  if (pending) yield { line: pending, start, prev, next: '' };
}

function inputLines(input: readonly ModelMessage[]) {
  const seen = new Set<string>();
  for (const m of input) for (const { line } of linesOf(m.content)) if (line.length <= maxLine) seen.add(line);
  return seen;
}

const recordHeader = /^(TOOL (CALL|RESULT) |USER:|ASSISTANT:|SYSTEM:)/i;

// A model may continue an apparent transcript with one or more parallel
// proposals, then several results. Detect a novel exchange, never attribute a
// result to a particular call without an id. Quoted or narrative text goes
// through quoteTranscript instead. Scan linearly, including beyond maxClaims.
export function startsUnverifiedExchange(input: readonly ModelMessage[], generated: string): boolean {
  if (!/^\s*(?:ASSISTANT:\s*)?TOOL CALL /i.test(generated)) return false;
  const seen = inputLines(input);
  let calls = 0, novel = false, results = false;
  for (const { line, next } of linesOf(generated)) {
    if (!calls && /^ASSISTANT:$/i.test(line)) continue;
    if (!results && /^TOOL CALL [^(\s]{1,128}\(/i.test(line)) {
      calls++;
      if (!seen.has(line)) novel = true;
      continue;
    }
    if (!calls || !novel) return false;
    if (/^TOOL RESULT \((?:ok|error)\):$/i.test(line)) {
      results = true;
      if (next && !recordHeader.test(next) && !seen.has(next)) return true;
      continue;
    }
    if (!results || recordHeader.test(line)) break;
  }
  return false;
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return !!input && typeof input === 'object' && !Array.isArray(input);
}
function writeTarget(args: string) {
  if (args.length > maxLine) return null;
  try {
    const data: unknown = JSON.parse(args);
    if (!isRecord(data) || typeof data['path'] !== 'string' || typeof data['content'] !== 'string') return null;
    return { path: data['path'].replaceAll('\\', '/'), version: createHash('sha256').update(data['content']).digest('hex'),
      bytes: Buffer.byteLength(data['content']) };
  } catch { return null; }
}

/** Record at the segment boundary. An identical argument line proves only that
 * the string was in the input. Independent approval and checkpoint evidence
 * is required to attribute an effect. Rows never include unapproved literals. */
export function noteSummaryOutput(
  port: DiagnosticPort | undefined, scope: TraceScope, segment: number,
  input: readonly ModelMessage[], generated: string, candidate: string | null,
  discarded?: 'incomplete' | 'unverified_exchange',
) {
  observe(port, scope, 'context.segment', e => {
    const claims: TraceFields[] = [];
    let count = 0;
    if (looksLikeTool.test(generated)) {
      const seen = inputLines(input);
      for (const { line, start, prev, next } of linesOf(generated)) {
        const heading = /^TOOL CALL ([^(\s]{1,128})\(/i.exec(line);
        const result = /^TOOL RESULT \((ok|error)\):/i.exec(line);
        if (!heading && !result) continue;
        count++;
        if (count > maxClaims) break;
        const common = {
          range: [start, start + line.length], inInput: line.length > maxLine ? null : seen.has(line),
          ...(candidate === null ? {} : { version: e.ref(line) }),
        };
        if (heading) {
          const name = heading[1]!;
          if (candidate === null) {
            claims.push({ ...common, form: 'call', tool: e.tool(name) });
            continue;
          }
          const args = line.endsWith(')') && line.length <= maxLine ? line.slice(heading[0].length, -1) : null;
          const target = name === 'write_file' && args !== null ? writeTarget(args) : null;
          // A batch of several calls followed by several results is ambiguous.
          const adjacent = /^TOOL CALL /i.test(prev) ? null : /^TOOL RESULT \((ok|error)\):/i.exec(next);
          claims.push({ ...common, form: 'call', tool: e.tool(name),
            argumentsId: args !== null ? e.ref(args) : null, adjacentResult: adjacent?.[1]?.toLowerCase() ?? null,
            ...(target ? { path: e.text('path', target.path), fileVersion: e.ref(target.version), bytes: target.bytes } : {}),
          });
        } else {
          const body = recordHeader.test(next) ? '' : next;
          claims.push({ ...common, form: 'result', outcome: result![1]!.toLowerCase(),
            firstLineInInput: body && body.length <= maxLine ? seen.has(body) : null });
        }
      }
    }
    // Discarded fragments may contain rejected arguments. No text sample,
    // path, argument, content version or checkpoint candidate escapes here.
    if (candidate === null) return {
      stage: 'summary_discarded', segment, unit: 'utf16_code_unit', reason: discarded ?? 'incomplete',
      generatedChars: generated.length, generatedTokens: estimateTokens(generated),
      transcriptSyntax: looksLikeTool.test(generated), claims, truncated: count > maxClaims,
    };
    return {
      stage: 'summary_output', segment, unit: 'utf16_code_unit', generated: e.text('summary', generated),
      candidate: e.text('summary', candidate), quoted: candidate !== generated,
      generatedTokens: estimateTokens(generated), candidateTokens: estimateTokens(candidate),
      transcriptSyntax: looksLikeTool.test(generated), claims, truncated: count > maxClaims,
    };
  });
}
