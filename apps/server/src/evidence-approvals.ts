import { createHash, randomUUID } from 'node:crypto';
import { classifyToolName, type ApprovalResolutionBody } from '@helmharness/contracts';
import {
  isTerminalStatus, type ApprovalRequest, type ApprovalRequestedEvent, type RuntimeEvent,
} from '@helmharness/runtime';
import { ServiceFailure } from './service-contract.ts';
import type { SessionEvidence } from './session-evidence.ts';
import { canonicalJson } from './storage/index.ts';

export class EvidenceReviewRequired extends ServiceFailure {
  readonly detail: { reviewId: string };
  constructor(reviewId: string) {
    super('EVIDENCE_REVIEW_REQUIRED', '原件或授权已变化，或暂时无法核实。请核对拟写入的内容，再决定是否继续。', 409);
    this.detail = { reviewId };
  }
}

function digest(value: unknown) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function proposal(item: ApprovalRequest | ApprovalRequestedEvent) {
  return digest([item.sessionId, item.runId, item.approvalId, item.toolCallId, item.toolName, item.input]);
}

interface Pending {
  readonly proposal: string;
  readonly revision: string | undefined;
  warning?: { readonly id: string; readonly proof: string; readonly expires: number };
}

/**
 * Owned by one local runtime. Keep only opaque commitments for pending writes,
 * never the proposal, paths, source bytes or a durable confirmation. Capture
 * the run boundary too, so withdrawal during generation can't erase a warning.
 * The check precedes the vote. It does not lock the filesystem during dispatch.
 */
export class EvidenceApprovals {
  readonly #sources: SessionEvidence;
  readonly #notify: () => void;
  readonly #pending = new Map<string, Pending>();
  #run: { id: string; revision: string } | undefined;

  constructor(sources: SessionEvidence, notify: () => void) {
    this.#sources = sources;
    this.#notify = notify;
  }

  observe(event: RuntimeEvent): void {
    if (event.runId === null) return;
    if (this.#run?.id !== event.runId) {
      this.#pending.clear();
      this.#run = { id: event.runId, revision: this.#sources.revision };
    }
    if (event.type === 'run.status' && isTerminalStatus(event.status)) {
      this.#pending.clear();
      this.#run = undefined;
    } else if (event.type === 'approval.resolved') {
      this.#pending.delete(event.approvalId);
    } else if (event.type === 'approval.requested' && classifyToolName(event.toolName).category === 'write') {
      this.#remember(event.approvalId, { proposal: proposal(event), revision: this.#run.revision });
    }
  }

  #remember(id: string, pending: Pending): void {
    this.#pending.set(id, pending);
    if (this.#pending.size > 64) this.#pending.delete(this.#pending.keys().next().value!);
  }

  tracks(approval: ApprovalRequest): boolean {
    return this.#pending.has(approval.approvalId) || classifyToolName(approval.toolName).category === 'write';
  }

  check(approval: ApprovalRequest, input: ApprovalResolutionBody): void {
    const subject = proposal(approval);
    const pending = this.#pending.get(approval.approvalId);
    if (pending && pending.proposal !== subject) {
      throw new ServiceFailure('APPROVAL_CHANGED', '待审批内容已变化，请刷新后重新核对。', 409);
    }
    let state;
    try { state = this.#sources.approvalState(); }
    catch { /* A verification failure is never equivalent to a successful check. */ }
    if (state?.changed) this.#notify();
    if (input.evidenceReview === 'check' && state?.valid && pending?.revision === this.#sources.revision) return;

    const proof = digest([subject, input.decision, input.rulePattern ?? null, input.reason ?? null,
      this.#sources.revision, state?.fingerprint ?? null]);
    const warning = pending?.warning;
    if (warning && warning.id === input.evidenceReview && warning.proof === proof
      && performance.now() < warning.expires) {
      delete pending.warning;
      return;
    }
    const id = randomUUID();
    this.#remember(approval.approvalId, {
      proposal: subject, revision: pending?.revision, warning: { id, proof, expires: performance.now() + 5 * 60_000 },
    });
    throw new EvidenceReviewRequired(id);
  }
}

export function checkEvidenceReview(
  reviews: EvidenceApprovals | undefined, approval: ApprovalRequest, input: ApprovalResolutionBody,
): void {
  if (input.decision === 'deny' || input.evidenceReview === undefined) return;
  if (reviews?.tracks(approval)) {
    reviews.check(approval, input);
  } else if (input.evidenceReview !== 'check') {
    throw new ServiceFailure('EVIDENCE_REVIEW_EXPIRED', '本次复核已失效，请刷新待审批内容。', 409);
  }
}
