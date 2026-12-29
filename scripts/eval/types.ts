export type EvalMode = 'controlled_provider' | 'real_model';

export type EvalScenarioStatus = 'passed' | 'failed' | 'pending_module';

export interface EvalScenarioResult {
  readonly id: string;
  readonly category:
    | 'tool_selection'
    | 'compaction'
    | 'memory'
    | 'code_mode'
    | 'long_task_recovery'
    | 'hooks'
    | 'file_artifacts'
    | 'checkpoint_restore';
  readonly description: string;
  readonly status: EvalScenarioStatus;
  readonly expectedBehavior: string;
  readonly actualOutcome: string;
  readonly durationMs: number;
  readonly metrics: {
    readonly modelCalls: number;
    readonly toolCalls: number;
    readonly toolFailures: number;
    readonly toolRetries: number;
    readonly estimatedInputTokens: number;
    readonly providerTotalTokens: number | null;
    readonly compactionCount: number;
    readonly memoryInjectedCount: number;
    readonly memoryCitations: number;
  };
  readonly failureSample: string | null;
}

export interface EvalComparisonVariant {
  readonly label: string;
  readonly succeeded: boolean;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly estimatedInputTokens: number;
  readonly extraAuxiliaryCalls: number;
  readonly durationMs: number;
  readonly notes: string;
}

export interface EvalComparisonResult {
  readonly id: string;
  readonly title: string;
  readonly hypothesis: string;
  readonly baseline: EvalComparisonVariant;
  readonly treatment: EvalComparisonVariant;
  readonly delta: {
    readonly estimatedInputTokens: number;
    readonly modelCalls: number;
    readonly extraAuxiliaryCalls: number;
  };
  readonly verdict: 'improved' | 'mixed_tradeoff' | 'degraded_or_overhead' | 'inconclusive';
  readonly takeaway: string;
}

export interface EvalReport {
  readonly schemaVersion: 1;
  /** Missing on archived fixtures that predate the stricter receipt checks. */
  readonly suiteRevision: 2;
  readonly generatedAt: string;
  readonly gitCommit: string;
  readonly version: string;
  readonly dirty: boolean;
  readonly platform: string;
  readonly nodeVersion: string;
  readonly mode: EvalMode;
  readonly modelConfig: {
    readonly providerId: string;
    readonly model: string;
    readonly reasoningEffort: string;
    readonly realPaidApiCalls: number;
  };
  readonly summary: {
    readonly total: number;
    readonly passed: number;
    readonly failed: number;
    readonly pendingModule: number;
    readonly comparisons: number;
    readonly allComparisonsVerified: boolean;
  };
  readonly scenarios: readonly EvalScenarioResult[];
  readonly comparisons: readonly EvalComparisonResult[];
}
