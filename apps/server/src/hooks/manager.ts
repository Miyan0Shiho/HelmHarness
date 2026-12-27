import { observe, type DiagnosticPort } from '@helmharness/runtime';
import { randomUUID } from 'node:crypto';
import type {
  HookGateDecision,
  JsonObject,
  LifecycleHookPort,
  PostToolHookDecision,
} from '@helmharness/runtime';
import type { HookObservationEntry } from '../observability/index.ts';
import { executeHookCommand, matchesTool, type HookCommandResult } from './executor.ts';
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
  testRule(input: { readonly rule: HookRule; readonly cwd: string; readonly samplePayload?: Record<string, unknown> }): Promise<HookCommandResult>;
}

export class HookManager implements HookManagementApi {
  readonly #store: HooksStore;
  readonly #diagnostics: DiagnosticPort | undefined;
  readonly #asyncControllers = new Set<AbortController>();
  readonly #asyncTasks = new Set<Promise<void>>();
  #closed = false;

  constructor(options: { readonly dataDir: string; readonly initialConfig?: Partial<HooksConfig>; readonly diagnostics?: DiagnosticPort }) {
    this.#diagnostics = options.diagnostics;
    this.#store = new HooksStore(options.dataDir, options.initialConfig, options.diagnostics);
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

  async testRule(input: { readonly rule: HookRule; readonly cwd: string; readonly samplePayload?: Record<string, unknown> }): Promise<HookCommandResult> {
    return executeHookCommand({
      rule: input.rule,
      cwd: input.cwd,
      payload: input.samplePayload ?? {
        event: input.rule.event,
        dryRun: true,
        cwd: input.cwd,
        toolName: 'shell',
        input: { command: 'echo test' },
        timestamp: Date.now(),
      },
    });
  }

  observationsForSession(sessionId: string, runId?: string): HookObservationEntry[] {
    return this.#store.listLogs({ sessionId, ...(runId ? { runId } : {}), limit: 500 }).map(log => ({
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
          ...(res.updatedInput === null ? {} : { updatedInput: res.updatedInput }),
          ...(res.permissionDecision === null ? {} : { permissionDecision: res.permissionDecision }),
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
          ...(res.updatedInput === null ? {} : { updatedInput: res.updatedInput }),
          ...(res.permissionDecision === null ? {} : { permissionDecision: res.permissionDecision }),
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
          ...(res.updatedInput === null ? {} : { updatedInput: res.updatedInput }),
          ...(res.permissionDecision === null ? {} : { permissionDecision: res.permissionDecision }),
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
    readonly updatedInput: JsonObject | null;
    readonly permissionDecision: 'allow' | 'deny' | 'ask' | null;
  }> {
    if (this.#closed) return { blocked: false, blockReason: null, additionalContext: null, feedback: null, updatedInput: null, permissionDecision: null };
    const config = this.#store.getConfig();
    const scope = { sessionId: input.sessionId, runId: input.runId };
    const route = (matched: number, trusted: number) => {
      if (input.event !== 'PreToolUse') return;
      observe(this.#diagnostics, scope, 'hook.routed', e => ({
        event: input.event, call: input.toolCallId ? e.ref(input.toolCallId) : null,
        tool: input.toolName ? e.tool(input.toolName) : null, enabled: config.enabled, matched, trusted,
      }));
    };
    if (!config.enabled) {
      route(0, 0);
      return { blocked: false, blockReason: null, additionalContext: null, feedback: null, updatedInput: null, permissionDecision: null };
    }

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

    route(matching.length, matching.filter(item => item.trusted).length);
    if (matching.length === 0) {
      return { blocked: false, blockReason: null, additionalContext: null, feedback: null, updatedInput: null, permissionDecision: null };
    }

    let blocked = false;
    let blockReason: string | null = null;
    let updatedInput: JsonObject | null = null;
    let permissionDecision: 'allow' | 'deny' | 'ask' | null = null;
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

      const executionId = randomUUID();
      observe(this.#diagnostics, scope, 'hook.started', e => ({
        hook: e.ref(item.rule.id), execution: e.ref(executionId), event: input.event, source: item.source, mode: item.rule.mode,
        tool: input.toolName ? e.tool(input.toolName) : null, call: input.toolCallId ? e.ref(input.toolCallId) : null,
        canBlock: input.allowBlock && item.rule.mode === 'sync', timeoutMs: item.rule.timeoutMs,
      }));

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
            executionId,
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
          }, res);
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
        executionId,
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
      }, res);

      if (res.additionalContext && res.additionalContext.trim() !== '') {
        contexts.push(res.additionalContext.trim());
      }
      if (res.feedback && res.feedback.trim() !== '') {
        feedbacks.push(res.feedback.trim());
      }
      if (res.updatedInput !== null) {
        updatedInput = res.updatedInput;
      }
      if (res.permissionDecision !== null) {
        permissionDecision = res.permissionDecision;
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
      updatedInput,
      permissionDecision,
    };
  }

  #safeRecord(entry: HookExecutionRecord, result?: HookCommandResult): void {
    if (this.#closed) return;
    try { this.#store.recordLog(entry, result); } catch { /* logging is best effort */ }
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
