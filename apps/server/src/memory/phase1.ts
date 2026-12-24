import { randomUUID } from 'node:crypto';
import { noteMemory, memoryCause, type MemoryCause } from './model.ts';
import { z } from 'zod';
import { loadPrompt, renderTemplate } from './prompts.ts';
import { redactSecrets, truncateUtf8 } from './redact.ts';
import { renderRollout } from './rollout-input.ts';
import { MemoryStore, sanitizeSlug, scopeForSession, type Stage1Claim } from './store.ts';
import { scopeKey, type MemoryConfig, type MemoryModel, type MemoryScope, type MemorySessionInfo, type MemorySessionSource } from './types.ts';

const SUMMARY_MAX_BYTES = 9_000;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

const StageOneOutput = z.object({ rollout_summary: z.string(), rollout_slug: z.string() }).strict();

export interface Phase1Dependencies {
  readonly store: MemoryStore;
  readonly sessions: MemorySessionSource;
  readonly model: MemoryModel;
  readonly config: MemoryConfig;
  readonly signal: AbortSignal;
  readonly now: () => number;
  /** Skip idle-hour wait for explicit user-triggered consolidation; active sessions are still skipped. */
  readonly forceIdle?: boolean;
  /** Optional scope filter when consolidating a specific project/identity. */
  readonly scope?: MemoryScope;
}

export interface Phase1Report {
  readonly claimed: number;
  readonly withOutput: number;
  readonly noOutput: number;
  readonly failed: number;
  readonly touchedScopes: readonly MemoryScope[];
}

type JobOutcome = 'with_output' | 'no_output' | 'failed';

/**
 * Stage 1: turn individual idle sessions into normalized per-session summaries.
 * Order matches codex memories/write/src/phase1.rs: claim -> extract in parallel
 * (bounded) -> record success / no-output / failure-with-backoff.
 */
export async function runPhase1(deps: Phase1Dependencies): Promise<Phase1Report> {
  // Sources that disappeared (the user deleted the session) take their derived memory with them.
  await deps.store.removeOrphansByCheck(sessionId => deps.sessions.sessionExists(sessionId));
  deps.store.pruneUnused(deps.config.maxUnusedDays);

  const all = await deps.sessions.listSessions();
  const now = deps.now();
  const targetScopeKey = deps.scope === undefined ? null : scopeKey(deps.scope);
  const candidates: MemorySessionInfo[] = [];
  for (const session of all) {
    if (deps.signal.aborted) break;
    if (now - session.updatedAt > deps.config.maxSessionAgeDays * DAY_MS) continue;
    if (!deps.forceIdle && now - session.updatedAt < deps.config.minSessionIdleHours * HOUR_MS) continue;
    if (targetScopeKey !== null && scopeKey(scopeForSession(session)) !== targetScopeKey) continue;
    if (await deps.sessions.isActive(session.sessionId)) continue;
    candidates.push(session);
  }

  const claims = deps.store.claimStage1(candidates, deps.config.maxSessionsPerRun, deps.config.leaseSeconds);
  const touched = new Map<string, MemoryScope>();
  const outcomes: JobOutcome[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const claim = claims[next];
      next += 1;
      if (claim === undefined) return;
      const outcome = await runJob(deps, claim);
      outcomes.push(outcome);
      if (outcome !== 'failed') touched.set(scopeKey(claim.scope), claim.scope);
    }
  };
  await Promise.all(Array.from({ length: Math.min(deps.config.concurrency, claims.length) }, worker));
  return {
    claimed: claims.length,
    withOutput: outcomes.filter(outcome => outcome === 'with_output').length,
    noOutput: outcomes.filter(outcome => outcome === 'no_output').length,
    failed: outcomes.filter(outcome => outcome === 'failed').length,
    touchedScopes: [...touched.values()],
  };
}

async function runJob(deps: Phase1Dependencies, claim: Stage1Claim): Promise<JobOutcome> {
  const { store, config } = deps;
  const diagnostic = { phase: 'extract' as const, operationId: randomUUID(), sources: [claim.session.sessionId] };
  let attempted = false;
  let stage: MemoryCause = 'provider';
  try {
    if (deps.signal.aborted) {
      store.failStage1(claim, 'Aborted before extraction.', 60);
      return 'failed';
    }
    const messages = await deps.sessions.loadMessages(claim.session.sessionId);
    const rollout = renderRollout(messages, config.maxRolloutBytes);
    if (rollout.userMessages === 0) {
      store.finishStage1NoOutput(claim);
      return 'no_output';
    }
    attempted = true;
    const reply = await deps.model.complete({
      ...(deps.model.diagnostics ? { diagnostic } : {}),
      system: loadPrompt('stage-one-system'),
      user: renderTemplate(loadPrompt('stage-one-input'), {
        session_id: claim.session.sessionId,
        cwd: claim.session.cwd,
        rollout_contents: rollout.text,
      }),
      signal: deps.signal,
    });
    stage = 'invalid_shape';
    const parsed = parseStageOne(reply);
    stage = 'storage';
    if (parsed.summary === '') {
      const accepted = store.finishStage1NoOutput(claim);
      noteMemory(deps.model, diagnostic, 'skipped', { cause: accepted ? 'empty' : 'not_committed' });
      return 'no_output';
    }
    const stored = store.finishStage1WithOutput(claim, { slug: parsed.slug, summary: parsed.summary });
    noteMemory(deps.model, diagnostic, stored ? 'stored' : 'skipped', { cause: stored ? 'stored' : 'not_committed' });
    return stored ? 'with_output' : 'no_output';
  } catch (error) {
    if (attempted) noteMemory(deps.model, diagnostic, 'failed', { cause: memoryCause(error, stage) });
    store.failStage1(
      claim,
      error instanceof Error ? error.message : String(error),
      deps.signal.aborted ? 60 : config.retryDelaySeconds,
    );
    return 'failed';
  }
}

/** Strict parse; secrets are redacted and the summary bounded before anything is stored. */
export function parseStageOne(reply: string): { readonly summary: string; readonly slug: string } {
  const parsed = StageOneOutput.parse(JSON.parse(extractJson(reply)));
  const summary = truncateUtf8(redactSecrets(parsed.rollout_summary).trim(), SUMMARY_MAX_BYTES);
  return { summary, slug: sanitizeSlug(redactSecrets(parsed.rollout_slug)) };
}

function extractJson(reply: string): string {
  const trimmed = reply.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  return fenced?.[1] ?? trimmed;
}
