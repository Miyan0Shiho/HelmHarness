/** A single detached factuality intervention and an explicit counterfactual.
 * Input-only transformation. No workspace, oracle, expected prose or tool execution. */
import assert from 'node:assert/strict';
import { reportEvidenceInstruction, reportTimelineInstruction } from '../../apps/server/src/session-instructions.ts';
import { sameInput, digest } from './review-session.mjs';

const fact = 'RV50 PINE picture rev3 FAIL SIGNED';
const replacement = 'RV50 PINE picture rev3 FAIL DRAFT';

export function timingInput(source, { timeline, draft }) {
  assert(typeof timeline === 'boolean' && typeof draft === 'boolean');
  const copy = structuredClone(source);
  const { request, body, meta } = copy;
  assert(meta.study === 'tour-river' && meta.q === 82 && meta.phase === 3 && meta.purpose === 'answer');
  assert.equal(meta.fingerprint, sameInput(JSON.stringify(body)));
  const messages = body.messages;
  assert.equal(body.max_tokens, 8192);
  assert.equal(messages[0].role, 'system');
  assert.equal(request.instructions,messages[0].content);
  assert.equal(request.instructions.split(reportEvidenceInstruction).length,2);
  assert(!request.instructions.includes(reportTimelineInstruction));
  assert.equal(messages[1].role,'system');
  assert.equal(request.messages[0].role,'system');
  assert.equal(request.messages[0].content,messages[1].content);
  assert.equal(JSON.stringify(body).split('RV50').length,2);
  assert.equal(JSON.stringify(request).split('RV50').length,2);
  assert(messages[1].content.includes(fact));
  if (timeline) {
    const extra = reportEvidenceInstruction + '\n' + reportTimelineInstruction;
    request.instructions = messages[0].content = request.instructions.replace(reportEvidenceInstruction,extra);
  }
  if (draft) request.messages[0].content = messages[1].content = messages[1].content.replace(fact,replacement);
  meta.system = digest(messages[0].content);
  meta.fingerprint = sameInput(JSON.stringify(body));
  meta.bytes = Buffer.byteLength(JSON.stringify(body));
  return copy;
}
