/** One new, isolated reading of explicit public study snapshots. No ambient client or filesystem. */
import { createArtifactDerivation, createArtifactReview } from '../../packages/runtime/dist/index.js';
import { safeInput } from './review-session.mjs';

// JSON transport escapes the line-framed prompt a second time. Bound the actual body independently.
export function artifactPlan(input, deriveFormat) {
  const review = deriveFormat === undefined ? createArtifactReview(input) : createArtifactDerivation(input, deriveFormat);
  const projected = review.request();
  if (!projected || !safeInput(projected)) throw new Error('Unavailable review material.');
  const plan = Object.freeze({
    id: deriveFormat === undefined ? 'review-artifact' : 'derive-artifact', files: Object.freeze({}), outputs: Object.freeze([]),
    stages: Object.freeze([Object.freeze({ text: projected.user, writes: Object.freeze([]) })]),
    systemPrompt: projected.instructions,
    // runStudy accepts a nonempty upper bound. Empty path grants remove the last tool.
    allowed: Object.freeze(['read_file']), grantsFromPhase: 1, markers: Object.freeze([]),
    fieldStudy: true, captureToolIds: true,
    maxRequests: 1, steps: 1, outputTokens: 8192, inputBudget: 24_576,
  });
  function permits(meta, raw) {
    if (!review.request() || meta.study !== plan.id || meta.q !== 1 || meta.phase !== 1
        || meta.purpose !== 'answer' || meta.replayed || typeof raw !== 'string'
        || Buffer.byteLength(raw) > 64_000) return false;
    try {
      const packet = JSON.parse(raw);
      const messages = packet.messages;
      return (packet.tools === undefined || (Array.isArray(packet.tools) && !packet.tools.length))
        && packet.model === 'deepseek-flash' && packet.max_tokens === plan.outputTokens
        && Array.isArray(messages) && messages.length === 2 && messages.every((m, i) =>
          Object.keys(m).length === 2 && m.role === (i ? 'user' : 'system')
          && m.content === (i ? projected.user : projected.instructions));
    } catch { return false; }
  }
  return Object.freeze({ plan, signature: review.signature, permits, inspect: review.inspect });
}
