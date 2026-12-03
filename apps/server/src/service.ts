import { realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  createDeepSeekProvider, createRuntime, type AgentRuntime, type CompactionHandle,
  type Provider, type RuntimeConfigOverrides,
} from '@helmharness/runtime';
import { createLocalTools } from './tools/index.ts';
import type { SqliteStore, SessionRecord } from './storage/index.ts';
import { CONTEXT_SAFETY_MARGIN_TOKENS, SettingsStore, type ProviderSettings } from './settings.ts';
import {
  ServiceFailure, type HarnessService, type ServiceNotification, type SessionView,
} from './service-contract.ts';

interface RuntimeEntry {
  readonly runtime: AgentRuntime;
  readonly revision: number;
  readonly unsubscribe: () => void;
  compaction: CompactionHandle | null;
}

export interface CreateServiceOptions {
  readonly store: SqliteStore;
  readonly settings: SettingsStore;
  readonly dataDir: string;
  readonly defaultWorkspace: string;
  readonly demo?: boolean;
  readonly protectedPaths?: readonly string[];
  readonly runtimeConfig?: RuntimeConfigOverrides;
  readonly providerFactory?: (configuration: {
    readonly provider: ProviderSettings; readonly apiKey: string | undefined;
  }) => Provider;
}

/** One runtime owns both runs and compaction in each session. Storage owns durable state. */
export function createHarnessService(options: CreateServiceOptions): HarnessService {
  const { store, settings } = options;
  const defaultWorkspace = workspacePath(options.defaultWorkspace);
  const entries = new Map<string, RuntimeEntry>();
  const locks = new Map<string, Promise<void>>();
  const listeners = new Set<(notification: ServiceNotification) => void>();
  let revision = 0;
  let closed = false;

  function ensureOpen(): void {
    if (closed) throw new ServiceFailure('SERVICE_CLOSED', 'Application is shutting down.', 503);
  }
  function notify(notification: ServiceNotification): void {
    for (const listener of listeners) {
      try { listener(notification); } catch { /* A disconnected view cannot fail a durable run. */ }
    }
  }
  async function session(sessionId: string): Promise<SessionRecord> {
    const record = await store.getSession(sessionId);
    if (record === null) throw new ServiceFailure('SESSION_NOT_FOUND', 'Session does not exist.', 404);
    return record;
  }
  async function locked<T>(id: string, operation: () => Promise<T>): Promise<T> {
    ensureOpen();
    const previous = locks.get(id) ?? Promise.resolve();
    let release = () => {};
    const pending = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => pending);
    locks.set(id, tail);
    await previous;
    try { ensureOpen(); return await operation(); }
    finally {
      release();
      if (locks.get(id) === tail) locks.delete(id);
    }
  }
  async function runtimeFor(id: string): Promise<RuntimeEntry> {
    const record = await session(id);
    const existing = entries.get(id);
    if (existing !== undefined) {
      const snapshot = await store.loadSession(id);
      // Never change provider/key or execution ownership underneath an active operation.
      if (existing.revision === revision || snapshot.activeRun !== null || existing.compaction !== null) return existing;
      await existing.runtime.close();
      existing.unsubscribe();
      entries.delete(id);
    }
    const view = settings.view();
    const apiKey = view.hasApiKey ? settings.credentials().apiKey : undefined;
    const provider = options.providerFactory?.({ provider: view.provider, apiKey })
      ?? (() => {
        const credentials = settings.credentials();
        return createDeepSeekProvider({
          apiKey: credentials.apiKey, baseURL: credentials.provider.baseUrl,
          reasoningEffort: credentials.provider.reasoningEffort,
          maxOutputTokens: credentials.provider.maxOutputTokens,
          maxRetries: 0,
        });
      })();
    const runtime = createRuntime({
      store, provider,
      tools: createLocalTools({
        workspace: record.cwd,
        protectedPaths: [resolve(options.dataDir), join(defaultWorkspace, '.env'),
          join(defaultWorkspace, '.helmharness'), ...(options.protectedPaths ?? [])],
      }),
      config: {
        ...options.runtimeConfig, model: view.provider.model,
        contextWindowTokens: view.provider.contextWindow,
        reservedOutputTokens: view.provider.maxOutputTokens,
        contextSafetyMarginTokens: CONTEXT_SAFETY_MARGIN_TOKENS,
      },
    });
    const entry: RuntimeEntry = {
      runtime, revision, compaction: null,
      unsubscribe: runtime.subscribe(record => { notify({ kind: 'event', record }); }),
    };
    entries.set(id, entry);
    return entry;
  }

  return {
    info: () => ({
      demo: options.demo ?? false, configured: (options.demo ?? false) || settings.view().hasApiKey,
      model: settings.view().provider.model, defaultWorkspace,
    }),
    settings: () => settings.view(),
    updateSettings(input) {
      ensureOpen();
      const next = settings.update(input);
      revision += 1;
      notify({ kind: 'settings-changed', settings: next });
      return next;
    },
    async createSession(input) {
      ensureOpen();
      const record = await store.createSession({
        ...input, cwd: workspacePath(input.cwd ?? defaultWorkspace),
      });
      notify({ kind: 'session-created', session: record });
      return record;
    },
    async listSessions() { ensureOpen(); return store.listSessions(); },
    async getSession({ sessionId }): Promise<SessionView> {
      ensureOpen();
      const record = await session(sessionId);
      const lastSeq = await store.lastEventSeq(sessionId);
      const snapshot = await store.loadSession(sessionId);
      const approvals = await store.listPendingApprovals(sessionId);
      const compaction = entries.get(sessionId)?.compaction;
      return {
        session: record, lastSeq, messages: snapshot.messages, checkpoint: snapshot.checkpoint, approvals,
        activity: snapshot.activeRun !== null ? { kind: 'run', run: snapshot.activeRun }
          : compaction != null ? { kind: 'compaction', compactionId: compaction.compactionId }
          : { kind: 'idle' },
      };
    },
    async events(input) { ensureOpen(); await session(input.sessionId); return store.listEvents(input); },
    async submit(input) {
      return locked(input.sessionId, async () => {
        const entry = await runtimeFor(input.sessionId);
        const handle = await entry.runtime.submit(input);
        const run = await store.getRun(handle.runId);
        if (run === null) throw new ServiceFailure('RUN_NOT_FOUND', 'Reserved run was not persisted.', 500);
        return { run, duplicate: handle.duplicate };
      });
    },
    async cancel({ sessionId }) {
      await locked(sessionId, async () => {
        await session(sessionId);
        const entry = entries.get(sessionId);
        if (entry?.compaction != null) {
          await entry.runtime.cancelCompaction(entry.compaction.compactionId);
          return;
        }
        const snapshot = await store.loadSession(sessionId);
        if (snapshot.activeRun === null) return;
        if (entry === undefined) throw new ServiceFailure('RUN_NOT_OWNED', 'Run needs recovery after restart.', 409);
        await entry.runtime.cancel(snapshot.activeRun.runId);
      });
    },
    async approve(input) {
      ensureOpen();
      const approval = (await store.listPendingApprovals()).find(item => item.approvalId === input.approvalId);
      if (approval === undefined) throw new ServiceFailure('APPROVAL_NOT_FOUND', 'Approval is no longer pending.', 409);
      const entry = entries.get(approval.sessionId);
      if (entry === undefined) throw new ServiceFailure('APPROVAL_NOT_OWNED', 'Approval expired after restart.', 409);
      await entry.runtime.resolveApproval(input);
    },
    async compact(input) {
      return locked(input.sessionId, async () => {
        const entry = await runtimeFor(input.sessionId);
        const handle = await entry.runtime.compact(input);
        entry.compaction = handle;
        void handle.done.finally(() => {
          if (entry.compaction === handle) entry.compaction = null;
        }).catch(() => {});
        return { compactionId: handle.compactionId };
      });
    },
    subscribe(listener) {
      ensureOpen(); listeners.add(listener); return () => { listeners.delete(listener); };
    },
    async close() {
      if (closed) return;
      closed = true;
      await Promise.all([...locks.values()]);
      await Promise.all([...entries.values()].map(async entry => {
        await entry.runtime.close(); entry.unsubscribe();
      }));
      entries.clear(); listeners.clear();
    },
  };
}

function workspacePath(path: string): string {
  try {
    const canonical = realpathSync(path);
    if (statSync(canonical).isDirectory()) return canonical;
  } catch { /* Return a stable public validation error. */ }
  throw new ServiceFailure('WORKSPACE_INVALID', 'Choose an existing workspace directory.', 400);
}
