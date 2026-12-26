import type { ToolRegistry } from '@helmharness/runtime';
import { applyMemoryCitations } from './citations.ts';
import { MemoryConfigStore } from './config.ts';
import { runMemoryPipeline } from './pipeline.ts';
import { buildMemoryInjection, summaryState, type MemorySelection, type RenderedMemoryInjection } from './read-path.ts';
import { redactSecrets } from './redact.ts';
import { MemoryStore, type StoredSummary } from './store.ts';
import { createMemoryTools, loadUserQuotes } from './tools.ts';
import {
  DEFAULT_MEMORY_IDENTITY,
  GLOBAL_PROJECT_SCOPE,
  MemoryError,
  normalizeIdentity,
  resolveProjectScope,
  type MemoryConfig,
  type MemoryIdentity,
  type MemoryModel,
  type MemoryNote,
  type MemoryScope,
  type MemorySearchHit,
  type MemorySessionSource,
  type NoteKind,
  type PipelineReport,
  type ScopedSummaryRecord,
  type SessionMemoryAudit,
  type Stage1Output,
} from './types.ts';

export interface MemoryStatusView {
  readonly config: MemoryConfig;
  readonly identity: MemoryIdentity;
  readonly running: boolean;
  readonly counts: {
    readonly outputs: number;
    readonly notes: number;
    readonly scopes: number;
  };
  readonly lastReport: PipelineReport | null;
  readonly lastError: string | null;
}

export interface MemoryOutputDetail {
  readonly output: Stage1Output;
  readonly sourceQuotes: readonly { readonly messageIndex: number; readonly text: string }[];
}

export interface SessionMemoryView {
  readonly sessionId: string;
  readonly scope: MemoryScope;
  readonly flags: { readonly use: boolean; readonly generate: boolean };
  readonly summary: StoredSummary | null;
  readonly summaryState?: ReturnType<typeof summaryState>;
  readonly audit: SessionMemoryAudit;
}

export interface MemoryManagementApi {
  status(): MemoryStatusView;
  config(): MemoryConfig;
  updateConfig(patch: unknown): MemoryConfig;
  listScopes(): readonly MemoryScope[];
  listSummaries(): readonly ScopedSummaryRecord[];
  getSummary(scope: MemoryScope): StoredSummary | null;
  listOutputs(scope?: MemoryScope): readonly Stage1Output[];
  getOutputDetail(sessionId: string): Promise<MemoryOutputDetail | null>;
  editOutput(sessionId: string, summary: string): Stage1Output | null;
  deleteOutput(sessionId: string): Stage1Output | null;
  search(scope: MemoryScope, query: string, limit?: number): readonly MemorySearchHit[];
  listNotes(scope?: MemoryScope): readonly MemoryNote[];
  addNote(input: {
    readonly kind: NoteKind;
    readonly text: string;
    readonly userQuote?: string | null;
    readonly sessionId?: string | null;
    readonly scope?: MemoryScope;
  }): MemoryNote;
  retractNote(noteId: string): boolean;
  consolidate(options?: { readonly forceIdle?: boolean; readonly scope?: MemoryScope }): Promise<PipelineReport>;
  deleteAll(scope?: MemoryScope): void;
  sessionView(sessionId: string, cwd: string, identity?: MemoryIdentity): SessionMemoryView;
  updateSessionFlags(sessionId: string, flags: { readonly use?: boolean; readonly generate?: boolean }): { readonly use: boolean; readonly generate: boolean };
  scopeForCwd(cwd: string, identity?: MemoryIdentity): MemoryScope;
}

export interface MemoryManagerOptions {
  readonly diagnostics?: import('@helmharness/runtime').DiagnosticPort;
  readonly dataDir: string;
  readonly sessions: MemorySessionSource;
  readonly getModel: () => MemoryModel | null;
  readonly identity?: MemoryIdentity;
  readonly initialConfig?: Partial<MemoryConfig>;
  readonly environment?: NodeJS.ProcessEnv;
  readonly now?: () => number;
}

/**
 * Application-level owner of HelmHarness long-term memory.
 *
 * Coordinates `memories.sqlite`, `memory-config.json`, scoped instruction
 * injection, memory tools, citation accounting, and bounded background
 * consolidation without coupling `@helmharness/runtime` to storage or UI.
 */
export class MemoryManager implements MemoryManagementApi {
  readonly #store: MemoryStore;
  readonly #configStore: MemoryConfigStore;
  readonly #sessions: MemorySessionSource;
  readonly #getModel: () => MemoryModel | null;
  readonly #identity: MemoryIdentity;
  readonly #now: () => number;
  readonly #injectedRuns = new Set<string>();
  #running: Promise<PipelineReport> | null = null;
  #activeAbort: AbortController | null = null;
  #pendingBackground = false;
  #idleTimer: NodeJS.Timeout | null = null;
  #lastReport: PipelineReport | null = null;
  #lastError: string | null = null;
  #closed = false;

  constructor(options: MemoryManagerOptions) {
    this.#now = options.now ?? Date.now;
    this.#store = MemoryStore.open({ dataDir: options.dataDir, now: this.#now,
      ...(options.diagnostics ? { diagnostics: options.diagnostics } : {}) });
    this.#configStore = new MemoryConfigStore({
      dataDir: options.dataDir,
      ...(options.initialConfig === undefined ? {} : { initialConfig: options.initialConfig }),
      ...(options.environment === undefined ? {} : { environment: options.environment }),
    });
    this.#sessions = options.sessions;
    this.#getModel = options.getModel;
    this.#identity = normalizeIdentity(options.identity ?? DEFAULT_MEMORY_IDENTITY);
    // Periodic idle scheduler so automatic memory extraction runs once sessions cross the idle threshold.
    this.#idleTimer = setInterval(() => {
      if (!this.#closed) this.scheduleBackgroundConsolidation();
    }, 60_000);
    this.#idleTimer.unref();
  }

  #assertOpen(): void {
    if (this.#closed) throw new MemoryError('MEMORY_CLOSED', 'Memory manager is closed.');
  }

  scopeForCwd(cwd: string, identity?: MemoryIdentity): MemoryScope {
    const effective = normalizeIdentity(identity ?? this.#identity);
    return {
      userId: effective.userId,
      agentId: effective.agentId,
      projectScope: resolveProjectScope(cwd),
    };
  }

  status(): MemoryStatusView {
    this.#assertOpen();
    return {
      config: this.#configStore.get(),
      identity: this.#identity,
      running: this.#running !== null,
      counts: {
        outputs: this.#store.listOutputs().length,
        notes: this.#store.activeNotes().length,
        scopes: this.#store.listKnownScopes().length,
      },
      lastReport: this.#lastReport,
      lastError: this.#lastError,
    };
  }

  config(): MemoryConfig {
    this.#assertOpen();
    return this.#configStore.get();
  }

  updateConfig(patch: unknown): MemoryConfig {
    this.#assertOpen();
    return this.#configStore.update(patch);
  }

  listScopes(): readonly MemoryScope[] {
    this.#assertOpen();
    return this.#store.listKnownScopes();
  }

  listSummaries(): readonly ScopedSummaryRecord[] {
    this.#assertOpen();
    return this.#store.listSummaries();
  }

  getSummary(scope: MemoryScope): StoredSummary | null {
    this.#assertOpen();
    return this.#store.summary(scope);
  }

  listOutputs(scope?: MemoryScope): readonly Stage1Output[] {
    this.#assertOpen();
    return this.#store.listOutputs(scope);
  }

  async getOutputDetail(sessionId: string): Promise<MemoryOutputDetail | null> {
    this.#assertOpen();
    const output = this.#store.outputBySessionId(sessionId);
    if (output === null) return null;
    const sourceQuotes = await loadUserQuotes(this.#sessions, sessionId);
    return { output, sourceQuotes };
  }

  editOutput(sessionId: string, summary: string): Stage1Output | null {
    this.#assertOpen();
    const clean = redactSecrets(summary).trim();
    if (clean === '') throw new MemoryError('MEMORY_INPUT_INVALID', 'Summary cannot be empty.');
    return this.#store.editOutput(sessionId, clean);
  }

  deleteOutput(sessionId: string): Stage1Output | null {
    this.#assertOpen();
    return this.#store.deleteOutput(sessionId);
  }

  search(scope: MemoryScope, query: string, limit?: number): readonly MemorySearchHit[] {
    this.#assertOpen();
    return this.#store.search(scope, query, limit ?? this.#configStore.get().maxSearchResults);
  }

  listNotes(scope?: MemoryScope): readonly MemoryNote[] {
    this.#assertOpen();
    return this.#store.activeNotes(scope);
  }

  addNote(input: {
    readonly kind: NoteKind;
    readonly text: string;
    readonly userQuote?: string | null;
    readonly sessionId?: string | null;
    readonly scope?: MemoryScope;
  }): MemoryNote {
    this.#assertOpen();
    const text = redactSecrets(input.text).trim();
    if (text === '') throw new MemoryError('MEMORY_INPUT_INVALID', 'Note text cannot be empty.');
    const userQuote = input.userQuote == null ? null : redactSecrets(input.userQuote).trim() || null;
    const scope = input.scope ?? { ...this.#identity, projectScope: GLOBAL_PROJECT_SCOPE };
    return this.#store.addNote({
      kind: input.kind,
      text,
      userQuote,
      sessionId: input.sessionId ?? null,
      scope,
      provenance: 'user_note',
    });
  }

  retractNote(noteId: string): boolean {
    this.#assertOpen();
    return this.#store.retractNote(noteId);
  }

  deleteAll(scope?: MemoryScope): void {
    this.#assertOpen();
    this.#store.deleteAll(scope);
  }

  sessionView(sessionId: string, cwd: string, identity?: MemoryIdentity, runId?: string): SessionMemoryView {
    this.#assertOpen();
    const scope = this.scopeForCwd(cwd, identity);
    const entries = this.#store.listAudit(sessionId, runId);
    const audit: SessionMemoryAudit = {
      injections: entries.filter(e => e.kind === 'injected'),
      reads: entries.filter(e => e.kind === 'read'),
      citations: entries.filter(e => e.kind === 'cited'),
      searches: entries.filter(e => e.kind === 'search'),
      notes: entries.filter(e => e.kind === 'note'),
    };
    const summary = this.#store.summary(scope);
    const state = summaryState(this.#store, summary);
    return {
      sessionId,
      scope,
      flags: this.#store.sessionFlags(sessionId),
      summary: state === 'stale' || state === 'source_missing' ? null : summary,
      summaryState: state,
      audit,
    };
  }

  updateSessionFlags(
    sessionId: string,
    flags: { readonly use?: boolean; readonly generate?: boolean },
  ): { readonly use: boolean; readonly generate: boolean } {
    this.#assertOpen();
    this.#store.setSessionFlags(sessionId, flags);
    return this.#store.sessionFlags(sessionId);
  }

  // ---- Runtime integration hooks --------------------------------------------

  instructionForSession(input: {
    readonly sessionId: string;
    readonly runId: string;
    readonly cwd: string;
    readonly identity?: MemoryIdentity;
    readonly onSelection?: (selection: MemorySelection) => void;
    readonly availableTools?: readonly string[];
  }): RenderedMemoryInjection | null {
    if (this.#closed) return null;
    const scope = this.scopeForCwd(input.cwd, input.identity);
    const rendered = buildMemoryInjection({
      store: this.#store,
      config: this.#configStore.get(),
      sessionId: input.sessionId,
      scope,
      ...(input.onSelection ? { onSelection: input.onSelection } : {}),
      ...(input.availableTools ? { availableTools: input.availableTools } : {}),
    });
    if (rendered !== null) {
      const dedupeKey = input.sessionId + ':' + input.runId + ':' + rendered.summaryHash;
      if (!this.#injectedRuns.has(dedupeKey)) {
        this.#injectedRuns.add(dedupeKey);
        if (this.#injectedRuns.size > 2_000) this.#injectedRuns.clear();
        this.#store.recordAudit({
          sessionId: input.sessionId,
          runId: input.runId,
          scope,
          kind: 'injected',
          detail: {
            summaryHash: rendered.summaryHash,
            bytes: rendered.bytes,
            generatedAt: rendered.generatedAt,
          },
        });
      }
    }
    return rendered;
  }

  toolsForSession(input: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly identity?: MemoryIdentity;
  }): ToolRegistry {
    const scope = this.scopeForCwd(input.cwd, input.identity);
    return createMemoryTools({
      store: this.#store,
      sessions: this.#sessions,
      getConfig: () => this.#configStore.get(),
      sessionId: input.sessionId,
      scope,
    });
  }

  onAssistantMessage(input: {
    readonly sessionId: string;
    readonly runId: string | null;
    readonly cwd: string;
    readonly text: string;
    readonly identity?: MemoryIdentity;
  }): void {
    if (this.#closed || !this.#configStore.get().enabled) return;
    if (!input.text.includes('<helm-mem-citation>')) return;
    const scope = this.scopeForCwd(input.cwd, input.identity);
    try {
      applyMemoryCitations({
        store: this.#store,
        sessionId: input.sessionId,
        runId: input.runId,
        scope,
        assistantText: input.text,
      });
    } catch {
      // Citation accounting must never break a completed run.
    }
  }

  scheduleBackgroundConsolidation(): void {
    if (this.#closed) return;
    const config = this.#configStore.get();
    if (!config.enabled || !config.generate) return;
    if (this.#running !== null) {
      this.#pendingBackground = true;
      return;
    }
    void this.consolidate({ forceIdle: false }).catch(() => {});
  }

  async consolidate(options: { readonly forceIdle?: boolean; readonly scope?: MemoryScope } = {}): Promise<PipelineReport> {
    this.#assertOpen();
    if (this.#running !== null) {
      if (options.forceIdle !== true && options.scope === undefined) {
        return this.#running;
      }
      try { await this.#running; } catch { /* previous run failed; proceed with explicit request */ }
      this.#assertOpen();
      if (this.#running !== null) return this.#running;
    }
    const abort = new AbortController();
    this.#activeAbort = abort;
    const run = (async (): Promise<PipelineReport> => {
      try {
        const model = this.#getModel();
        const report = await runMemoryPipeline({
          store: this.#store,
          sessions: this.#sessions,
          model,
          config: this.#configStore.get(),
          signal: abort.signal,
          now: this.#now,
          ...(options.forceIdle === undefined ? {} : { forceIdle: options.forceIdle }),
          ...(options.scope === undefined ? {} : { scope: options.scope }),
        });
        this.#lastReport = report;
        this.#lastError = null;
        return report;
      } catch (error) {
        this.#lastError = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        this.#running = null;
        this.#activeAbort = null;
        if (this.#pendingBackground && !this.#closed) {
          this.#pendingBackground = false;
          this.scheduleBackgroundConsolidation();
        }
      }
    })();
    this.#running = run;
    return run;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#pendingBackground = false;
    if (this.#idleTimer !== null) {
      clearInterval(this.#idleTimer);
      this.#idleTimer = null;
    }
    this.#activeAbort?.abort();
    if (this.#running !== null) {
      try { await this.#running; } catch { /* ignore shutdown abort */ }
    }
    this.#store.close();
  }
}
