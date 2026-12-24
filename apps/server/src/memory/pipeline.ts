import { runPhase1 } from './phase1.ts';
import { runPhase2 } from './phase2.ts';
import type { MemoryStore } from './store.ts';
import {
  scopeKey,
  type MemoryConfig,
  type MemoryModel,
  type MemoryScope,
  type MemorySessionSource,
  type Phase2Status,
  type PipelineReport,
} from './types.ts';

export interface PipelineDependencies {
  readonly store: MemoryStore;
  readonly sessions: MemorySessionSource;
  readonly model: MemoryModel | null;
  readonly config: MemoryConfig;
  readonly signal: AbortSignal;
  readonly now?: () => number;
  readonly forceIdle?: boolean;
  readonly scope?: MemoryScope;
}

/**
 * Full two-phase memory pipeline:
 * 1. Phase 1 extracts bounded idle sessions in parallel (with lease & backoff).
 * 2. Phase 2 consolidates each affected `(userId, agentId, projectScope)` serially.
 */
export async function runMemoryPipeline(deps: PipelineDependencies): Promise<PipelineReport> {
  if (!deps.config.enabled || !deps.config.generate) {
    return {
      skipped: 'disabled',
      claimed: 0,
      withOutput: 0,
      noOutput: 0,
      failed: 0,
      phase2: 'not_run',
      scopesUpdated: 0,
      scopeReports: {},
    };
  }
  if (deps.model === null) {
    return {
      skipped: 'no_model',
      claimed: 0,
      withOutput: 0,
      noOutput: 0,
      failed: 0,
      phase2: 'not_run',
      scopesUpdated: 0,
      scopeReports: {},
    };
  }
  if (deps.signal.aborted) {
    return {
      skipped: 'aborted',
      claimed: 0,
      withOutput: 0,
      noOutput: 0,
      failed: 0,
      phase2: 'not_run',
      scopesUpdated: 0,
      scopeReports: {},
    };
  }

  const now = deps.now ?? Date.now;
  const phase1 = await runPhase1({
    store: deps.store,
    sessions: deps.sessions,
    model: deps.model,
    config: deps.config,
    signal: deps.signal,
    now,
    ...(deps.forceIdle === undefined ? {} : { forceIdle: deps.forceIdle }),
    ...(deps.scope === undefined ? {} : { scope: deps.scope }),
  });

  if (deps.signal.aborted) {
    return {
      skipped: 'aborted',
      claimed: phase1.claimed,
      withOutput: phase1.withOutput,
      noOutput: phase1.noOutput,
      failed: phase1.failed,
      phase2: 'not_run',
      scopesUpdated: 0,
      scopeReports: {},
    };
  }

  const scopes = collectTargetScopes(deps.store, phase1.touchedScopes, deps.scope);
  const scopeReports: Record<string, Phase2Status> = {};
  let scopesUpdated = 0;

  for (const scope of scopes) {
    if (deps.signal.aborted) break;
    const status = await runPhase2({
      store: deps.store,
      model: deps.model,
      config: deps.config,
      scope,
      signal: deps.signal,
    });
    scopeReports[scope.projectScope + '@' + scope.userId + '/' + scope.agentId] = status;
    if (status === 'updated') scopesUpdated += 1;
  }

  const phase2 = aggregatePhase2Status(Object.values(scopeReports));
  return {
    claimed: phase1.claimed,
    withOutput: phase1.withOutput,
    noOutput: phase1.noOutput,
    failed: phase1.failed,
    phase2,
    scopesUpdated,
    scopeReports,
  };
}

function collectTargetScopes(
  store: MemoryStore,
  touched: readonly MemoryScope[],
  explicitScope?: MemoryScope,
): MemoryScope[] {
  if (explicitScope !== undefined) return [explicitScope];
  const merged = new Map<string, MemoryScope>();
  for (const scope of store.listKnownScopes()) merged.set(scopeKey(scope), scope);
  for (const scope of touched) merged.set(scopeKey(scope), scope);
  return [...merged.values()];
}

function aggregatePhase2Status(statuses: readonly Phase2Status[]): Phase2Status {
  if (statuses.length === 0) return 'skipped_no_input';
  if (statuses.includes('updated')) return 'updated';
  if (statuses.includes('failed')) return 'failed';
  if (statuses.includes('superseded')) return 'superseded';
  if (statuses.includes('busy')) return 'busy';
  if (statuses.includes('unchanged')) return 'unchanged';
  return 'skipped_no_input';
}
