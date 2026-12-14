import { randomUUID } from 'node:crypto';
import type {
  HookGateDecision,
  LifecycleHookPort,
  PostToolHookDecision,
} from '@helmharness/runtime';
import type { HookObservationEntry } from '../observability/index.ts';
import { executeHookCommand, matchesTool } from './executor.ts';
import { HooksStore } from './store.ts';
import type {
  DiscoveredProjectHooks,
  HookEventName,
  HookExecutionRecord,
  HooksConfig,
  HooksStatusView,
  HookRule,
} from './types.ts';

export interface HookManagementApi {
  status(cwd?: string): HooksStatusView;
  getConfig(): HooksConfig;
  updateConfig(patch: { readonly enabled?: boolean; readonly userRules?: readonly HookRule[] }): HooksConfig;
  discoverProject(cwd: string): DiscoveredProjectHooks;
  setProjectTrust(input: { readonly projectRoot: string; readonly fingerprint: string; readonly trusted: boolean }): HooksConfig;
  listLogs(filter?: { readonly sessionId?: string; readonly runId?: string; readonly limit?: number }): HookExecutionRecord[];
}

export class HookManager implements HookManagementApi {
  readonly #store: HooksStore;
  readonly #asyncControllers = new Set<AbortController>();
  readonly #asyncTasks = new Set<Promise<void>>();
  #closed = false;

  constructor(options: { readonly dataDir: string; readonly initialConfig?: Partial<HooksConfig> }) {
    this.#store = new HooksStore(options.dataDir, options.initialConfig);
  }

  status(cwd?: string): HooksStatusView {
    return {
      config: this.#store.getConfig(),
      project: cwd === undefined ? null : this.#store.discoverProjectHooks(cwd),
      recentLogs: this.#store.listLogs({ limit: 80 }),
    };
  }

  getConfig(): HooksConfig {
    return this.#store.getConfig();
  }

  updateConfig(patch: { readonly enabled?: boolean; readonly userRules?: readonly HookRule[] }): HooksConfig {
    return this.#store.updateConfig(patch);
  }

  discoverProject(cwd: string): DiscoveredProjectHooks {
    return this.#store.discoverProjectHooks(cwd);
  }

  setProjectTrust(input: { readonly projectRoot: string; readonly fingerprint: string; readonly trusted: boolean }): HooksConfig {
    return this.#store.setProjectTrust(input.projectRoot, input.fingerprint, input.trusted);
  }

  listLogs(filter?: { readonly sessionId?: string; readonly runId?: string; readonly limit?: number }): HookExecutionRecord[] {
    return this.#store.listLogs(filter);
  }

  observationsForSession(sessionId: string): HookObservationEntry[] {
    return this.#store.listLogs({ sessionId, limit: 500 }).map(log => ({
      executionId: log.executionId,
      hookId: log.hookId,
      event: log.event,
      source: log.source,
      mode: log.mode,
      sessionId: log.sessionId,
      runId: log.runId,
      toolName: log.toolName,
      toolCallId: log.toolCallId,
      startedAt: log.startedAt,
      durationMs: log.durationMs,
      outcome: log.outcome,
      blocked: log.blocked,
      reason: log.reason,
      addedContextChars: log.addedContextChars,
      errorMessage: log.errorMessage,
    }));
  }

  async fireSessionStart(input: { readonly sessionId: string; readonly cwd: string }): Promise<void> {
    await this.#dispatch({
      event: 'SessionStart',
      sessionId: input.sessionId,
      runId: null,
      cwd: input.cwd,
      toolName: null,
      toolCallId: null,
      payload: { event: 'SessionStart', sessionId: input.sessionId, cwd: input.cwd, timestamp: Date.now() },
      allowBlock: false,
    });
  }

  async fireSessionEnd(input: { readonly sessionId: string; readonly cwd: string }): Promise<void> {
    await this.#dispatch({
      event: 'SessionEnd',
      sessionId: input.sessionId,
      runId: null,
      cwd: input.cwd,
      toolName: null,
      toolCallId: null,
      payload: { event: 'SessionEnd', sessionId: input.sessionId, cwd: input.cwd, timestamp: Date.now() },
      allowBlock: false,
    });
  }

  createRuntimeHooks(input: { readonly sessionId: string; readonly cwd: string }): LifecycleHookPort {
    return {
      beforeUserPrompt: async ctx => {
        const res = await this.#dispatch({
          event: 'UserPromptSubmit',
          sessionId: ctx.sessionId,
          runId: ctx.runId,
          cwd: input.cwd,
          toolName: null,
          toolCallId: null,
          signal: ctx.signal,
          allowBlock: true,
          payload: {
            event: 'UserPromptSubmit',
            sessionId: ctx.sessionId,
            runId: ctx.runId,
            requestId: ctx.requestId,
            cwd: input.cwd,
            prompt: ctx.text,
            timestamp: Date.now(),
          },
        });
        return {
          decision: res.blocked ? 'block' : 'allow',
          reason: res.blockReason,
          additionalContext: res.additionalContext,
        } satisfies HookGateDecision;
      },

      beforeToolUse: async ctx => {
        const res = await this.#dispatch({
          event: 'PreToolUse',
          sessionId: ctx.sessionId,
          runId: ctx.runId,
          cwd: input.cwd,
          toolName: ctx.toolName,
          toolCallId: ctx.toolCallId,
          signal: ctx.signal,
          allowBlock: true,
          payload: {
            event: 'PreToolUse',
            sessionId: ctx.sessionId,
            runId: ctx.runId,
            cwd: input.cwd,
            toolName: ctx.toolName,
            toolCallId: ctx.toolCallId,
            parentToolCallId: ctx.parentToolCallId,
            input: ctx.input,
            timestamp: Date.now(),
          },
        });
        return {
          decision: res.blocked ? 'block' : 'allow',
          reason: res.blockReason,
          additionalContext: res.additionalContext,
        } satisfies HookGateDecision;
      },

      afterToolUse: async ctx => {
        const event: HookEventName = ctx.result.isError ? 'PostToolUseFailure' : 'PostToolUse';
        const res = await this.#dispatch({
          event,
          sessionId: ctx.sessionId,
          runId: ctx.runId,
          cwd: input.cwd,
          toolName: ctx.toolName,
          toolCallId: ctx.toolCallId,
          signal: ctx.signal,
          allowBlock: false,
          payload: {
            event,
            sessionId: ctx.sessionId,
            runId: ctx.runId,
            cwd: input.cwd,
            toolName: ctx.toolName,
            toolCallId: ctx.toolCallId,
            parentToolCallId: ctx.parentToolCallId,
            input: ctx.input,
            result: {
              isError: ctx.result.isError,
              content: ctx.result.content.slice(0, 8192),
            },
            timestamp: Date.now(),
          },
        });
        return {
          additionalContext: res.additionalContext,
          feedback: res.feedback,
        } satisfies PostToolHookDecision;
      },

      beforeCompact: async ctx => {
        const res = await this.#dispatch({
          event: 'PreCompact',
          sessionId: ctx.sessionId,
          runId: ctx.runId,
          cwd: input.cwd,
          toolName: null,
          toolCallId: null,
          signal: ctx.signal,
          allowBlock: true,
          payload: {
            event: 'PreCompact',
            sessionId: ctx.sessionId,
            runId: ctx.runId,
            cwd: input.cwd,
            compactionId: ctx.compactionId,
            trigger: ctx.trigger,
            durableMessages: ctx.durableMessages,
            estimatedTokens: ctx.estimatedTokens,
            timestamp: Date.now(),
          },
        });
        return {
          decision: res.blocked ? 'block' : 'allow',
          reason: res.blockReason,
          additionalContext: res.additionalContext,
        } satisfies HookGateDecision;
      },

      afterCompact: async ctx => {
        await this.#dispatch({
          event: 'PostCompact',
          sessionId: ctx.sessionId,
          runId: ctx.runId,
          cwd: input.cwd,
          toolName: null,
          toolCallId: null,
          signal: ctx.signal,
          allowBlock: false,
          payload: {
            event: 'PostCompact',
            sessionId: ctx.sessionId,
            runId: ctx.runId,
            cwd: input.cwd,
            compactionId: ctx.compactionId,
            trigger: ctx.trigger,
            status: ctx.status,
            checkpoint: ctx.checkpoint ?? null,
            skipReason: ctx.skipReason ?? null,
            reason: ctx.reason ?? null,
            timestamp: Date.now(),
          },
        });
      },

      onStop: async ctx => {
        await this.#dispatch({
          event: 'Stop',
          sessionId: ctx.sessionId,
          runId: ctx.runId,
          cwd: input.cwd,
          toolName: null,
          toolCallId: null,
          allowBlock: false,
          payload: {
            event: 'Stop',
            sessionId: ctx.sessionId,
            runId: ctx.runId,
            cwd: input.cwd,
            status: ctx.status,
            reason: ctx.reason,
            finishReason: ctx.finishReason,
            timestamp: Date.now(),
          },
        });
      },

      onNotification: async ctx => {
        await this.#dispatch({
          event: 'Notification',
          sessionId: ctx.sessionId,
          runId: ctx.runId,
          cwd: input.cwd,
          toolName: null,
          toolCallId: null,
          allowBlock: false,
          payload: {
            event: 'Notification',
            sessionId: ctx.sessionId,
            runId: ctx.runId,
            cwd: input.cwd,
            kind: ctx.kind,
            message: ctx.message,
            detail: ctx.detail ?? null,
            timestamp: Date.now(),
          },
        });
      },
    };
  }

  async #dispatch(input: {
    readonly event: HookEventName;
    readonly sessionId: string;
    readonly runId: string | null;
    readonly cwd: string;
    readonly toolName: string | null;
    readonly toolCallId: string | null;
    readonly payload: Record<string, unknown>;
    readonly allowBlock: boolean;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly blocked: boolean;
    readonly blockReason: string | null;
    readonly additionalContext: string | null;
    readonly feedback: string | null;
  }> {
    if (this.#closed) return { blocked: false, blockReason: null, additionalContext: null, feedback: null };
    const config = this.#store.getConfig();
    if (!config.enabled) return { blocked: false, blockReason: null, additionalContext: null, feedback: null };

    const matching: Array<{ readonly rule: HookRule; readonly source: 'user' | 'project'; readonly trusted: boolean }> = [];
    for (const rule of config.userRules) {
      if (rule.enabled && rule.event === input.event && matchesTool(rule.toolMatcher, input.toolName)) {
        matching.push({ rule, source: 'user', trusted: true });
      }
    }

    const discovered = this.#store.discoverProjectHooks(input.cwd);
    if (discovered.exists && discovered.valid) {
      for (const rule of discovered.rules) {
        if (rule.enabled && rule.event === input.event && matchesTool(rule.toolMatcher, input.toolName)) {
          matching.push({ rule, source: 'project', trusted: discovered.trusted });
        }
      }
    }

    if (matching.length === 0) {
      return { blocked: false, blockReason: null, additionalContext: null, feedback: null };
    }

    let blocked = false;
    let blockReason: string | null = null;
    const contexts: string[] = [];
    const feedbacks: string[] = [];

    for (const item of matching) {
      if (input.signal?.aborted || this.#closed) break;

      if (!item.trusted) {
        this.#safeRecord({
          executionId: randomUUID(),
          hookId: item.rule.id,
          event: input.event,
          source: item.source,
          mode: item.rule.mode,
          sessionId: input.sessionId,
          runId: input.runId,
          toolName: input.toolName,
          toolCallId: input.toolCallId,
          startedAt: Date.now(),
          durationMs: 0,
          outcome: 'untrusted_skipped',
          blocked: false,
          reason: 'Project hooks file is not trusted for its current SHA-256 fingerprint.',
          addedContextChars: 0,
          stdoutPreview: '',
          stderrPreview: '',
          errorMessage: null,
        });
        continue;
      }

      if (item.rule.mode === 'async') {
        const controller = new AbortController();
        const combined = input.signal === undefined
          ? controller.signal
          : AbortSignal.any([controller.signal, input.signal]);
        this.#asyncControllers.add(controller);
        const startedAt = Date.now();
        const task = executeHookCommand({
          rule: item.rule,
          cwd: input.cwd,
          payload: input.payload,
          signal: combined,
        }).then(res => {
          this.#safeRecord({
            executionId: randomUUID(),
            hookId: item.rule.id,
            event: input.event,
            source: item.source,
            mode: 'async',
            sessionId: input.sessionId,
            runId: input.runId,
            toolName: input.toolName,
            toolCallId: input.toolCallId,
            startedAt,
            durationMs: res.durationMs,
            outcome: res.outcome,
            blocked: false,
            reason: res.reason,
            addedContextChars: 0,
            stdoutPreview: res.stdoutPreview,
            stderrPreview: res.stderrPreview,
            errorMessage: res.errorMessage,
          });
        }).finally(() => {
          this.#asyncControllers.delete(controller);
          this.#asyncTasks.delete(task);
        });
        this.#asyncTasks.add(task);
        continue;
      }

      // Synchronous execution
      const startedAt = Date.now();
      const res = await executeHookCommand({
        rule: item.rule,
        cwd: input.cwd,
        payload: input.payload,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });

      const effectiveBlocked = input.allowBlock && res.blocked;
      const addedChars = (res.additionalContext?.length ?? 0) + (res.feedback?.length ?? 0);
      this.#safeRecord({
        executionId: randomUUID(),
        hookId: item.rule.id,
        event: input.event,
        source: item.source,
        mode: 'sync',
        sessionId: input.sessionId,
        runId: input.runId,
        toolName: input.toolName,
        toolCallId: input.toolCallId,
        startedAt,
        durationMs: res.durationMs,
        outcome: res.outcome,
        blocked: effectiveBlocked,
        reason: res.reason,
        addedContextChars: addedChars,
        stdoutPreview: res.stdoutPreview,
        stderrPreview: res.stderrPreview,
        errorMessage: res.errorMessage,
      });

      if (res.additionalContext && res.additionalContext.trim() !== '') {
        contexts.push(res.additionalContext.trim());
      }
      if (res.feedback && res.feedback.trim() !== '') {
        feedbacks.push(res.feedback.trim());
      }
      if (effectiveBlocked) {
        blocked = true;
        blockReason = res.reason ?? `Blocked by hook ${item.rule.id}`;
        break;
      }
    }

    return {
      blocked,
      blockReason,
      additionalContext: contexts.length > 0 ? contexts.join('\n') : null,
      feedback: feedbacks.length > 0 ? feedbacks.join('\n') : null,
    };
  }

  #safeRecord(entry: HookExecutionRecord): void {
    if (this.#closed) return;
    try {
      this.#store.recordLog(entry);
    } catch { /* Never break execution on telemetry write failure. */ }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const controller of this.#asyncControllers) {
      controller.abort();
    }
    await Promise.allSettled([...this.#asyncTasks]);
    this.#asyncControllers.clear();
    this.#asyncTasks.clear();
    this.#store.close();
  }
}
