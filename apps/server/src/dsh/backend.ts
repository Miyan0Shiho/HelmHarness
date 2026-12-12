/**
 * Production FrontendBackend over the frozen HarnessService contract.
 *
 * This module owns no Runtime, SQLite handle, provider or tool registry: every
 * durable operation goes through HarnessService, so REST and DSH wire observe
 * one application service. It projects the persisted runtime log onto the DSH
 * wire (see session-state.ts) and serves the RPCs and streams the native Web UI
 * actually opens.
 */
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename } from 'node:path';
import type { ApprovalRequest, JsonObject, JsonValue, StoredRuntimeEvent } from '@helmharness/runtime';
import { ServiceFailure, type HarnessService, type ServiceNotification } from '../service-contract.ts';
import type { SessionRecord } from '../storage/index.ts';
import {
  addressSessionId,
  approveRequestSchema,
  cancelRequestSchema,
  createRequestSchema,
  emptyRequestSchema,
  eventResultSchema,
  followRequestSchema,
  listRequestSchema,
  pageRequestSchema,
  parsePayload,
  projectionsRequestSchema,
  promptRequestSchema,
  sessionReadMarkSchema,
  stateRequestSchema,
  waitRequestSchema,
  workspaceCreateRequestSchema,
} from './payload.ts';
import { WireSession, type ProjectionChange } from './session-state.ts';
import {
  DshBackendFailure,
  EVENT_PAGE_SIZE,
  type DshBackendOptions,
  type AssistantStreamFrame,
  type DshBackend,
  type DshCallOptions,
  type DshStreamOptions,
  type FollowSnapshot,
  type ProjectionBaseline,
  type WireEvent,
  type WireRecord,
  type WireStreamError,
  type WorkspaceView,
} from './wire-types.ts';

interface ApprovalFlow {
  readonly approval: ApprovalRequest;
  readonly eventId: string;
  readonly delivered: Set<string>;
  settled: boolean;
}

interface EventClient {
  readonly clientId: string;
  readonly emit: (value: JsonValue) => void;
  readonly signal: AbortSignal;
}

interface SessionReadingState {
  readonly sessionId: string;
  readonly completedTurn: number;
  readonly failed: boolean;
  readonly readTurn: number;
  readonly manualUnread: boolean;
}

interface ControlClient {
  readonly emit: (value: JsonValue) => void;
  ready: boolean;
  readonly buffer: JsonValue[];
}

interface WorkspaceClient {
  readonly emit: (value: JsonValue) => void;
  ready: boolean;
  readonly buffer: JsonValue[];
}

interface ObserveClient {
  readonly emit: (value: JsonValue) => void;
  readonly sessionId: string;
}

type SessionSummary = JsonObject;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCodeOf(error: unknown): string | null {
  if (!isRecord(error)) return null;
  const code = Reflect.get(error, 'code');
  return typeof code === 'string' ? code : null;
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Map one application-service failure to the closest DSH wire error. */
export function toWireFailure(error: unknown): DshBackendFailure {
  if (error instanceof DshBackendFailure) return error;
  if (error instanceof ServiceFailure) {
    return new DshBackendFailure(serviceCode(error.code), error.message, {
      serviceCode: error.code,
      status: error.status,
    });
  }
  const code = errorCodeOf(error);
  if (code !== null) {
    return new DshBackendFailure(serviceCode(code), errorMessageOf(error), { serviceCode: code });
  }
  return new DshBackendFailure('gateway/internal', errorMessageOf(error), {});
}

function serviceCode(code: string): string {
  switch (code) {
    case 'SESSION_NOT_FOUND':
      return 'session/not-found';
    case 'WORKSPACE_INVALID':
      return 'workspace/invalid-path';
    case 'SERVICE_CLOSED':
      return 'gateway/service-unavailable';
    case 'SESSION_BUSY':
      return 'session/agent-busy';
    case 'MODEL_NOT_CONFIGURED':
      return 'session/provider-credentials-unavailable';
    case 'APPROVAL_NOT_FOUND':
      return 'session/approval-unavailable';
    case 'APPROVAL_NOT_OWNED':
      return 'session/approval-unavailable';
    case 'RUN_NOT_OWNED':
      return 'session/agent-busy';
    default:
      return 'gateway/internal';
  }
}

function workspaceIdOf(path: string): string {
  return 'ws-' + createHash('sha1').update(path).digest('hex').slice(0, 16);
}

function accessGrants(record: SessionRecord): JsonValue[] {
  return [
    { resource: { kind: 'session', id: record.sessionId }, actions: [
      'session/prompt', 'session/cancel', 'session/page', 'session/events', 'session/follow',
      'session/state', 'session/wait', 'session/control', 'session/projections',
      'session/observeEvent', 'session/observeState', 'session/observeProjections',
      'session/modelCatalog', 'sessionStatus/mark',
    ] },
    { resource: { kind: 'workspace', id: workspaceIdOf(record.cwd) }, actions: ['session/create'] },
  ];
}

function approvalDescription(approval: ApprovalRequest): string {
  const input = approval.input;
  const lines = ['请求执行工具 ' + approval.toolName + '。'];
  if (isRecord(input)) {
    if (typeof input['path'] === 'string') lines.push('路径：' + input['path'].slice(0, 180));
    if (typeof input['command'] === 'string') lines.push('命令摘要：' + input['command'].slice(0, 180));
    if (typeof input['content'] === 'string') lines.push('写入内容：' + Buffer.byteLength(input['content']) + ' 字节');
  }
  return lines.join('\n');
}

function isoTime(value: number): string {
  return new Date(value).toISOString();
}

/** Create the DSH wire backend over one HarnessService. */
export function createDshBackend(service: HarnessService, options: DshBackendOptions = {}): DshBackend {
  return new DshBackendImpl(service, options);
}

class DshBackendImpl implements DshBackend {
  private readonly service: HarnessService;
  private readonly options: DshBackendOptions;
  private readonly states = new Map<string, WireSession>();
  private readonly eventClients = new Map<string, EventClient>();
  private readonly controlClients = new Set<ControlClient>();
  private readonly workspaceClients = new Set<WorkspaceClient>();
  private readonly projectionClients = new Set<ObserveClient>();
  private readonly stateClients = new Set<ObserveClient>();
  private readonly eventObserverClients = new Set<ObserveClient>();
  private readonly approvalFlows = new Map<string, ApprovalFlow>();
  private readonly readingStates = new Map<string, SessionReadingState>();
  private readonly readingClients = new Set<DshStreamOptions>();
  private readonly accessClients = new Set<ControlClient>();
  private readonly streamCleanups = new Set<() => void>();
  private readonly unsubscribeService: () => void;
  private readonly startedAt = new Date();
  private disposed = false;

  constructor(service: HarnessService, options: DshBackendOptions) {
    this.service = service;
    this.options = options;
    this.unsubscribeService = service.subscribe(notification => {
      void this.handleNotification(notification);
    });
  }

  async call(method: string, payload: unknown, options: DshCallOptions): Promise<JsonValue> {
    if (this.disposed) throw new DshBackendFailure('gateway/service-unavailable', 'Backend is disposed.', {});
    if (options.signal.aborted) throw new DshBackendFailure('gateway/cancelled', 'Request was cancelled.', {});
    try {
      switch (method) {
        case 'session/list':
          return await this.sessionList(payload);
        case 'session/create':
          return await this.sessionCreate(payload);
        case 'session/prompt':
          return await this.sessionPrompt(payload);
        case 'session/cancel':
          return await this.sessionCancel(payload);
        case 'session/page':
        case 'session/events':
          return await this.sessionPage(payload);
        case 'session/projections':
          return await this.sessionProjections(payload);
        case 'session/state':
          return await this.sessionState(payload, options.signal);
        case 'session/wait':
          return await this.sessionWait(payload, options.signal);
        case 'session/modelCatalog':
          return this.modelCatalog(payload);
        case 'session/approve':
          return await this.sessionApprove(payload);
        case 'workspace/list':
          return await this.workspaceList(payload);
        case 'workspace/create':
          return await this.workspaceCreate(payload);
        case '$events/result':
          return await this.eventResult(payload);
        case 'settings/describe':
          parsePayload(emptyRequestSchema, payload, 'settings/describe');
          return { writable: false, hasDocument: false, namespaces: [] };
        case 'sessionStatus/mark':
          return await this.markReading(payload);
        default:
          throw new DshBackendFailure(
            'gateway/unimplemented',
            'DSH wire backend does not implement unary endpoint ' + method,
            { method },
          );
      }
    } catch (error) {
      throw this.failureOf(error);
    }
  }

  private failureOf(error: unknown): Error {
    const failure = toWireFailure(error);
    return this.options.failure === undefined
      ? failure
      : this.options.failure(failure.code, failure.message, failure.details);
  }

  openStream(method: string, payload: unknown, options: DshStreamOptions): () => void {
    if (this.disposed) {
      options.end({ code: 'gateway/service-unavailable', message: 'Backend is disposed.' });
      return () => {};
    }
    let cleanup: () => void;
    try {
      switch (method) {
        case '$events':
          cleanup = this.openEvents(payload, options);
          break;
        case 'remoteAccess/follow':
          cleanup = this.openAccess(payload, options);
          break;
        case 'sessionStatus/follow':
          parsePayload(emptyRequestSchema, payload, method);
          options.emit({ type: 'baseline', items: [...this.readingStates.values()].map(state => ({ ...state })) });
          this.readingClients.add(options);
          cleanup = () => { this.readingClients.delete(options); };
          break;
        case 'session/follow':
          cleanup = this.openFollow(payload, options);
          break;
        case 'session/control':
          cleanup = this.openControl(payload, options);
          break;
        case 'workspace/follow':
          cleanup = this.openWorkspaceFollow(payload, options);
          break;
        case 'session/observeState':
          cleanup = this.openObserveState(payload, options);
          break;
        case 'session/observeEvent':
          cleanup = this.openObserveEvent(payload, options);
          break;
        case 'session/observeProjections':
          cleanup = this.openObserveProjections(payload, options);
          break;
        default:
          throw new DshBackendFailure(
            'gateway/unimplemented',
            'DSH wire backend does not implement stream ' + method,
            { method },
          );
      }
    } catch (error) {
      const failure = toWireFailure(error);
      options.end({ code: failure.code, message: failure.message });
      return () => {};
    }
    let closed = false;
    const once = (): void => {
      if (closed) return;
      closed = true;
      this.streamCleanups.delete(once);
      try {
        cleanup();
      } catch {
        // Stream disposal is best effort.
      }
    };
    this.streamCleanups.add(once);
    options.signal.addEventListener('abort', once, { once: true });
    return once;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeService();
    for (const cleanup of [...this.streamCleanups]) cleanup();
    this.streamCleanups.clear();
    this.eventClients.clear();
    this.controlClients.clear();
    this.workspaceClients.clear();
    this.projectionClients.clear();
    this.stateClients.clear();
    this.eventObserverClients.clear();
    this.approvalFlows.clear();
    this.readingStates.clear();
    this.readingClients.clear();
    this.accessClients.clear();
  }

  // -------------------------------------------------------------------------
  // Session RPCs

  private async sessionList(payload: unknown): Promise<JsonValue> {
    parsePayload(listRequestSchema, payload, 'session/list');
    const records = await this.service.listSessions();
    const states: WireSession[] = [];
    for (const record of records) states.push(await this.stateForRecord(record));
    for (const state of states) await state.ready();
    return { items: states.map(state => this.summaryOf(state)) };
  }

  private async sessionCreate(payload: unknown): Promise<JsonValue> {
    const request = parsePayload(createRequestSchema, payload, 'session/create');
    const requested = request.request;
    if (requested.cwd !== undefined && requested.workspaceId !== undefined) {
      throw new DshBackendFailure(
        'gateway/bad-request',
        'cwd and workspaceId are exclusive in session/create.',
        {},
      );
    }
    if (requested.agentPreset !== undefined && requested.agentPreset !== 'standard') {
      throw new DshBackendFailure(
        'agent-preset/conflict',
        'This runtime exposes only the built-in standard preset.',
        { requestedPreset: requested.agentPreset },
      );
    }
    if (requested.sessionId !== undefined) {
      const existing = await this.findSession(requested.sessionId);
      if (existing !== null) return { sessionId: existing.sessionId };
    }
    let cwd = requested.cwd;
    if (cwd === undefined && requested.workspaceId !== undefined) {
      cwd = await this.workspacePathOf(requested.workspaceId);
    }
    const record = await this.service.createSession({
      ...(requested.sessionId === undefined ? {} : { sessionId: requested.sessionId }),
      ...(cwd === undefined ? {} : { cwd }),
    });
    const state = await this.stateForRecord(record);
    await state.ready();
    return { sessionId: record.sessionId };
  }

  private async sessionPrompt(payload: unknown): Promise<JsonValue> {
    const request = parsePayload(promptRequestSchema, payload, 'session/prompt').request;
    if (request.mode === 'steer') {
      if (request.content.some(part => part.type !== 'text')) {
        throw new DshBackendFailure('session/attachment-invalid', 'Steering accepts text only.', {});
      }
      const view = await this.service.getSession({ sessionId: request.sessionId });
      if (view.activity.kind !== 'run') throw new DshBackendFailure('session/steer-unavailable', 'No active run to steer.', {});
      await this.service.steer({ sessionId: request.sessionId, runId: view.activity.run.runId,
        requestId: request.requestId, text: request.content.map(part => part.type === 'text' ? part.text : '').join('') });
      return { accepted: true };
    }
    for (const part of request.content) {
      if (part.type !== 'text') {
        throw new DshBackendFailure(
          'session/attachment-invalid',
          'This backend accepts text prompts only.',
          { reason: 'ATTACHMENT_UNSUPPORTED', partType: part.type },
        );
      }
    }
    const text = request.content
      .map(part => (part.type === 'text' ? part.text : ''))
      .join('');
    if (text.trim() === '') {
      throw new DshBackendFailure('gateway/bad-request', 'prompt content is empty.', {});
    }
    const state = await this.stateFor(request.sessionId);
    await state.ready();
    state.expectRequestId(request.requestId);
    try {
      const result = await this.service.submit({
        sessionId: request.sessionId,
        requestId: request.requestId,
        text,
      });
      state.bindRequestId(result.run.runId, request.requestId);
      return { accepted: true };
    } catch (error) {
      state.clearPendingRequest();
      throw error;
    }
  }

  private async sessionCancel(payload: unknown): Promise<JsonValue> {
    const request = parsePayload(cancelRequestSchema, payload, 'session/cancel').request;
    await this.service.cancel({ sessionId: request.sessionId });
    return { accepted: true };
  }

  private async sessionApprove(payload: unknown): Promise<JsonValue> {
    const request = parsePayload(approveRequestSchema, payload, 'session/approve').request;
    await this.service.approve({ approvalId: request.approvalId, decision: request.decision });
    return null;
  }

  private async sessionPage(payload: unknown): Promise<JsonValue> {
    const request = parsePayload(pageRequestSchema, payload, 'session/page').request;
    const state = await this.stateFor(addressSessionId(request));
    await state.ready();
    const records = state.allRecords();
    const lastSeq = records.length - 1;
    const through = request.throughSeq === undefined ? lastSeq : Math.min(request.throughSeq, lastSeq);
    const page = paginate(records, through, request.beforeSeq, request.maxMessages ?? 50, request.turnWindow);
    return {
      records: page.records,
      hasMore: page.hasMore,
      cursor: through,
    };
  }

  private async sessionProjections(payload: unknown): Promise<JsonValue> {
    const request = parsePayload(projectionsRequestSchema, payload, 'session/projections').request;
    const state = await this.stateFor(request.sessionId);
    await state.ready();
    return { kind: 'sequenced', ...state.projectionBaseline() };
  }

  private async sessionState(payload: unknown, signal: AbortSignal): Promise<JsonValue> {
    signal.throwIfAborted();
    const request = parsePayload(stateRequestSchema, payload, 'session/state').request;
    return await this.stateValue(request.sessionId);
  }

  private async sessionWait(payload: unknown, signal: AbortSignal): Promise<JsonValue> {
    const request = parsePayload(waitRequestSchema, payload, 'session/wait').request;
    const timeout = request.timeoutMs ?? 30_000;
    const deadline = Date.now() + timeout;
    for (;;) {
      if (signal.aborted) throw new DshBackendFailure('gateway/cancelled', 'Wait was cancelled.', {});
      const view = await this.service.getSession({ sessionId: request.sessionId });
      const running = view.activity.kind === 'run'
        && (view.activity.run.status === 'running' || view.activity.run.status === 'awaiting_approval');
      const state = await this.stateFor(request.sessionId);
      await state.ready();
      if (!running && view.approvals.length === 0) {
        return {
          reason: 'idle',
          state: await this.stateValue(request.sessionId),
          output: this.waitOutput(state, request.afterSeq ?? -1, request.maxMessages ?? 50),
        };
      }
      if (view.approvals.length > 0) {
        return {
          reason: 'input-required',
          state: await this.stateValue(request.sessionId),
          output: this.waitOutput(state, request.afterSeq ?? -1, request.maxMessages ?? 50),
        };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return {
          reason: 'timeout',
          state: await this.stateValue(request.sessionId),
          output: this.waitOutput(state, request.afterSeq ?? -1, request.maxMessages ?? 50),
        };
      }
      await delay(Math.min(100, remaining), signal);
    }
  }

  private modelCatalog(payload: unknown): JsonValue {
    parsePayload(emptyRequestSchema, payload, 'session/modelCatalog');
    const view = this.service.settings();
    if (!this.service.info().configured) {
      throw new DshBackendFailure(
        'session/provider-credentials-unavailable',
        'No API key is configured for the selected provider. Configure one before selecting a model.',
        {},
      );
    }
    const model = view.provider.model;
    return {
      default: { provider: 'deepseek', model },
      routableProviders: ['deepseek'],
      groups: [{
        id: 'deepseek',
        name: 'DeepSeek',
        models: [{
          id: model,
          name: model,
          description: 'The model configured for this local provider route.',
          reasoning: {
            efforts: [
              { id: 'low', name: 'Low', description: 'Low reasoning effort.' },
              { id: 'high', name: 'High', description: 'High reasoning effort.' },
              { id: 'max', name: 'Max', description: 'Maximum reasoning effort.' },
            ],
            defaultEffort: view.provider.reasoningEffort,
          },
        }],
      }],
      failures: [],
    };
  }

  private async workspaceList(payload: unknown): Promise<JsonValue> {
    parsePayload(emptyRequestSchema, payload, 'workspace/list');
    const items = await this.workspaceRows();
    return { items, archivedSessionIds: [], pinnedSessionIds: [] };
  }

  private async workspaceCreate(payload: unknown): Promise<JsonValue> {
    parsePayload(workspaceCreateRequestSchema, payload, 'workspace/create');
    throw new DshBackendFailure(
      'gateway/unimplemented',
      'Workspaces are derived from Session working directories; this runtime has no separate Workspace registry to create into.',
      {},
    );
  }

  // -------------------------------------------------------------------------
  // Streams

  private openEvents(payload: unknown, options: DshStreamOptions): () => void {
    parsePayload(emptyRequestSchema, payload, '$events');
    const clientId = randomUUID();
    const client: EventClient = {
      clientId,
      emit: value => {
        if (!options.signal.aborted) options.emit(value);
      },
      signal: options.signal,
    };
    this.eventClients.set(clientId, client);
    options.emit({ type: 'ready', clientId, host: { home: homedir() } });
    for (const flow of this.approvalFlows.values()) {
      if (!flow.settled) this.deliverApproval(flow, client);
    }
    void this.hydrateApprovals();
    return () => {
      this.eventClients.delete(clientId);
      for (const flow of this.approvalFlows.values()) flow.delivered.delete(clientId);
    };
  }

  private async hydrateApprovals(): Promise<void> {
    try {
      const records = await this.service.listSessions();
      for (const record of records) {
        const view = await this.service.getSession({ sessionId: record.sessionId });
        for (const approval of view.approvals) {
          if (!this.approvalFlows.has(approval.approvalId)) this.startApprovalFlow(approval);
        }
      }
    } catch {
      // Approval hydration is best effort; a later event can still start a flow.
    }
  }

  private openFollow(payload: unknown, options: DshStreamOptions): () => void {
    const request = parsePayload(followRequestSchema, payload, 'session/follow').request;
    if (request.address.kind !== 'session') {
      throw new DshBackendFailure(
        'subagent/not-found',
        'This backend does not expose subagent Session logs over the wire.',
        { sessionId: request.address.childSessionId },
      );
    }
    const sessionId = request.address.sessionId;
    const bufferEvents: WireRecord[] = [];
    const bufferFrames: AssistantStreamFrame[] = [];
    let phase: 'buffering' | 'live' | 'closed' = 'buffering';
    let ended = false;
    const finish = (error?: WireStreamError): void => {
      if (ended) return;
      ended = true;
      phase = 'closed';
      try {
        options.end(error);
      } catch {
        // The transport may already be gone.
      }
    };
    const emitEvent = (record: WireRecord): void => {
      if (phase === 'buffering') {
        bufferEvents.push(record);
        return;
      }
      if (phase !== 'live' || options.signal.aborted) return;
      options.emit(record);
    };
    const emitFrame = (frame: AssistantStreamFrame): void => {
      if (phase === 'buffering') {
        bufferFrames.push(frame);
        return;
      }
      if (phase !== 'live' || options.signal.aborted) return;
      options.emit({ type: 'assistant-stream', frame });
    };
    let unsubscribe: (() => void) | null = null;
    void (async () => {
      try {
        const state = await this.stateFor(sessionId);
        unsubscribe = state.subscribe({ onEvent: emitEvent, onFrame: emitFrame });
        await state.ready();
        if (ended || options.signal.aborted) return;
        const snapshot: FollowSnapshot = state.snapshot();
        options.emit(snapshot);
        const revision = snapshot.assistantStream?.revision ?? 0;
        for (const record of state.recordsAfter(snapshot.cursor)) emitEvent(record);
        for (const frame of bufferFrames) {
          if (frame.revision > revision) options.emit({ type: 'assistant-stream', frame });
        }
        bufferEvents.length = 0;
        bufferFrames.length = 0;
        phase = 'live';
      } catch (error) {
        finish(toWireFailure(error));
      }
    })();
    return () => {
      if (unsubscribe !== null) unsubscribe();
      finish();
    };
  }

  private openControl(payload: unknown, options: DshStreamOptions): () => void {
    parsePayload(emptyRequestSchema, payload, 'session/control');
    const client: ControlClient = { emit: options.emit, ready: false, buffer: [] };
    this.controlClients.add(client);
    let ended = false;
    const finish = (): void => {
      if (ended) return;
      ended = true;
      this.controlClients.delete(client);
    };
    void (async () => {
      try {
        const records = await this.service.listSessions();
        const projections: Record<string, ProjectionBaseline> = {};
        const approvals: JsonValue[] = [];
        for (const record of records) {
          const state = await this.stateForRecord(record);
          await state.ready();
          projections[record.sessionId] = state.projectionBaseline();
          for (const approval of state.pendingApprovals) approvals.push(approvalJson(approval));
        }
        if (options.signal.aborted || ended) return;
        options.emit({
          type: 'baseline',
          value: { projections, approvals },
        });
        client.ready = true;
        for (const frame of client.buffer.splice(0)) options.emit(frame);
      } catch (error) {
        const failure = toWireFailure(error);
        options.end({ code: failure.code, message: failure.message });
        finish();
      }
    })();
    options.signal.addEventListener('abort', finish, { once: true });
    return finish;
  }

  private openWorkspaceFollow(payload: unknown, options: DshStreamOptions): () => void {
    parsePayload(emptyRequestSchema, payload, 'workspace/follow');
    const client: WorkspaceClient = { emit: options.emit, ready: false, buffer: [] };
    this.workspaceClients.add(client);
    let ended = false;
    const finish = (): void => {
      if (ended) return;
      ended = true;
      this.workspaceClients.delete(client);
    };
    void (async () => {
      try {
        const items = await this.workspaceRows();
        if (options.signal.aborted || ended) return;
        options.emit({
          type: 'baseline',
          value: { items, archivedSessionIds: [], pinnedSessionIds: [] },
        });
        client.ready = true;
        for (const frame of client.buffer.splice(0)) options.emit(frame);
      } catch (error) {
        const failure = toWireFailure(error);
        options.end({ code: failure.code, message: failure.message });
        finish();
      }
    })();
    options.signal.addEventListener('abort', finish, { once: true });
    return finish;
  }

  private openObserveState(payload: unknown, options: DshStreamOptions): () => void {
    const request = parsePayload(stateRequestSchema, payload, 'session/observeState').request;
    const client: ObserveClient = { emit: options.emit, sessionId: request.sessionId };
    this.stateClients.add(client);
    let ended = false;
    let unsubscribe: (() => void) | null = null;
    let scheduled = false;
    const send = (): void => {
      if (ended || options.signal.aborted) return;
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        void this.stateValue(request.sessionId).then(value => {
          if (!ended && !options.signal.aborted) options.emit(value);
        }).catch(() => undefined);
      });
    };
    void (async () => {
      try {
        const state = await this.stateFor(request.sessionId);
        unsubscribe = state.subscribe({ onEvent: () => send(), onFrame: () => undefined });
        await state.ready();
        options.emit(await this.stateValue(request.sessionId));
      } catch (error) {
        const failure = toWireFailure(error);
        options.end({ code: failure.code, message: failure.message });
      }
    })();
    const finish = (): void => {
      if (ended) return;
      ended = true;
      unsubscribe?.();
      this.stateClients.delete(client);
    };
    options.signal.addEventListener('abort', finish, { once: true });
    return finish;
  }

  private openObserveEvent(payload: unknown, options: DshStreamOptions): () => void {
    const request = parsePayload(stateRequestSchema, payload, 'session/observeEvent').request;
    const client: ObserveClient = { emit: options.emit, sessionId: request.sessionId };
    this.eventObserverClients.add(client);
    let unsubscribe: (() => void) | null = null;
    let ready = false;
    const buffered: WireRecord[] = [];
    const emitRecord = (record: WireRecord): void => {
      if (!ready) buffered.push(record);
      else if (!options.signal.aborted) options.emit(record);
    };
    void (async () => {
      try {
        const state = await this.stateFor(request.sessionId);
        unsubscribe = state.subscribe({ onEvent: emitRecord, onFrame: () => undefined });
        await state.ready();
        if (options.signal.aborted) return;
        options.emit({ type: 'ready' });
        ready = true;
        for (const record of buffered.splice(0)) options.emit(record);
      } catch (error) {
        const failure = toWireFailure(error);
        options.end({ code: failure.code, message: failure.message });
      }
    })();
    return () => {
      unsubscribe?.();
      this.eventObserverClients.delete(client);
    };
  }

  private openObserveProjections(payload: unknown, options: DshStreamOptions): () => void {
    const request = parsePayload(stateRequestSchema, payload, 'session/observeProjections').request;
    const client: ObserveClient = { emit: options.emit, sessionId: request.sessionId };
    this.projectionClients.add(client);
    options.emit({ type: 'ready' });
    return () => {
      this.projectionClients.delete(client);
    };
  }

  // -------------------------------------------------------------------------
  // Notifications and projection side effects

  private async handleNotification(notification: ServiceNotification): Promise<void> {
    if (this.disposed) return;
    try {
      if (notification.kind === 'event') {
        await this.ingestEvent(notification.record);
        return;
      }
      if (notification.kind === 'session-created') {
        await this.sessionAdded(notification.session);
      }
    } catch {
      // A broken transport consumer must not block durable subscriptions.
    }
  }

  private async ingestEvent(record: StoredRuntimeEvent): Promise<void> {
    const state = await this.stateFor(record.event.sessionId);
    await state.ready();
    if (record.event.type !== 'run.status'
      || record.event.status === 'running' || record.event.status === 'awaiting_approval') return;
    const completed = state.snapshot().records.findLast(item => item.event.type === 'turn/end');
    const data = completed?.event.data;
    if (!isRecord(data)) return;
    const turn = data['turn'];
    if (typeof turn !== 'number') return;
    const previous = this.readingState(record.event.sessionId);
    if (turn <= previous.completedTurn) return;
    const reason = data['reason'];
    this.publishReading({ ...previous, completedTurn: turn, failed: isRecord(reason) && reason['kind'] === 'error' });
  }

  private readingState(sessionId: string): SessionReadingState {
    return this.readingStates.get(sessionId) ?? {
      sessionId, completedTurn: 0, failed: false, readTurn: 0, manualUnread: false,
    };
  }

  private async markReading(payload: unknown): Promise<JsonValue> {
    const { sessionId, action } = parsePayload(sessionReadMarkSchema, payload, 'sessionStatus/mark');
    await this.service.getSession({ sessionId });
    const previous = this.readingState(sessionId);
    this.publishReading({
      ...previous,
      manualUnread: action.type === 'acknowledge' ? previous.manualUnread : action.type === 'unread',
      readTurn: action.type === 'unread' ? previous.readTurn
        : Math.max(previous.readTurn, Math.min(action.throughTurn, previous.completedTurn)),
    });
    return null;
  }

  private publishReading(state: SessionReadingState): void {
    this.readingStates.set(state.sessionId, state);
    for (const client of this.readingClients) {
      if (client.signal.aborted) continue;
      try { client.emit({ type: 'changed', state: { ...state } }); }
      catch { /* A disconnected view cannot block another reader. */ }
    }
  }

  private async sessionAdded(record: SessionRecord): Promise<void> {
    for (const grant of accessGrants(record)) {
      for (const client of this.accessClients) {
        const frame: JsonValue = { type: 'upsert', grant };
        if (client.ready) client.emit(frame);
        else client.buffer.push(frame);
      }
    }
    const state = await this.stateForRecord(record);
    await state.ready();
    this.emitEvent('api-session/added', [this.summaryOf(state)]);
    void this.broadcastWorkspace(record.cwd);
  }

  private openAccess(payload: unknown, options: DshStreamOptions): () => void {
    parsePayload(emptyRequestSchema, payload, 'remoteAccess/follow');
    const client: ControlClient = { emit: options.emit, ready: false, buffer: [] };
    this.accessClients.add(client);
    void (async () => {
      try {
        const sessions = await this.service.listSessions();
        if (options.signal.aborted || !this.accessClients.has(client)) return;
        options.emit({ type: 'baseline', owner: false, grants: [
          { resource: { kind: 'global' }, actions: [
            'settings/describe', 'session/create', 'session/list', 'workspace/list',
          ] },
          { resource: { kind: 'workspace', id: workspaceIdOf(this.service.info().defaultWorkspace) }, actions: ['session/create'] },
          ...sessions.flatMap(accessGrants),
        ] });
        client.ready = true;
        for (const frame of client.buffer.splice(0)) options.emit(frame);
      } catch {
        options.end({ code: 'gateway/service-unavailable', message: 'Access snapshot is unavailable.' });
        this.accessClients.delete(client);
      }
    })();
    return () => { this.accessClients.delete(client); };
  }

  private hooks(): {
    onActivity: (sessionId: string, at: number) => void;
    onRunStatus: (sessionId: string, running: boolean, error: string | null) => void;
    onApprovalRequested: (approval: ApprovalRequest) => void;
    onApprovalResolved: (approvalId: string) => void;
    onProjectionChange: (sessionId: string, seq: number, changes: readonly ProjectionChange[]) => void;
  } {
    return {
      onActivity: (sessionId, at) => {
        this.emitEvent('api-session/activity', [sessionId, at]);
        void this.broadcastWorkspaceForSession(sessionId);
      },
      onRunStatus: (sessionId, running, error) => {
        this.emitEvent('api-session/status', [sessionId, running]);
        if (error !== null) this.emitEvent('api-session/error', [sessionId, error]);
      },
      onApprovalRequested: approval => { this.startApprovalFlow(approval); },
      onApprovalResolved: approvalId => { this.settleApprovalFlow(approvalId); },
      onProjectionChange: (sessionId, seq, changes) => {
        const frame: JsonValue = {
          type: 'projection',
          sessionId,
          seq,
          changes: changes.map(change => ({ key: change.key, val: change.val })),
        };
        for (const client of this.controlClients) {
          if (client.ready) client.emit(frame);
          else client.buffer.push(frame);
        }
        for (const client of this.projectionClients) {
          if (client.sessionId === sessionId) client.emit({
            type: 'projection',
            seq,
            changes: changes.map(change => ({ key: change.key, val: change.val })),
          });
        }
      },
    };
  }

  private emitEvent(event: string, args: readonly JsonValue[]): void {
    const frame: JsonValue = { type: 'emit', event, args: [...args] };
    for (const client of this.eventClients.values()) {
      if (client.signal.aborted) continue;
      try {
        client.emit(frame);
      } catch {
        // One broken event client cannot block the others.
      }
    }
  }

  private startApprovalFlow(approval: ApprovalRequest): void {
    if (this.options.approvalTransport !== 'waterfall') return;
    if (this.approvalFlows.has(approval.approvalId)) return;
    const flow: ApprovalFlow = {
      approval,
      eventId: randomUUID(),
      delivered: new Set(),
      settled: false,
    };
    this.approvalFlows.set(approval.approvalId, flow);
    for (const client of this.eventClients.values()) this.deliverApproval(flow, client);
  }

  private deliverApproval(flow: ApprovalFlow, client: EventClient): void {
    if (flow.settled || client.signal.aborted) return;
    try {
      client.emit({
      type: 'waterfall',
      event: 'approval/request',
      eventId: flow.eventId,
      agentId: flow.approval.sessionId,
      request: {
        toolName: flow.approval.toolName,
        callId: flow.approval.toolCallId,
        reason: approvalDescription(flow.approval),
      },
    });
    } catch {
      return;
    }
    flow.delivered.add(client.clientId);
  }

  private settleApprovalFlow(approvalId: string): void {
    const flow = this.approvalFlows.get(approvalId);
    if (flow === undefined) return;
    flow.settled = true;
    for (const clientId of flow.delivered) {
      const client = this.eventClients.get(clientId);
      if (client === undefined) continue;
      try {
        client.emit({ type: 'cancel', eventId: flow.eventId });
      } catch {
        // The client is already gone.
      }
    }
    this.approvalFlows.delete(approvalId);
  }

  private async eventResult(payload: unknown): Promise<JsonValue> {
    const result = parsePayload(eventResultSchema, payload, '$events/result');
    const flow = [...this.approvalFlows.values()].find(candidate => candidate.eventId === result.eventId);
    if (flow === undefined || flow.settled) return null;
    if (!flow.delivered.has(result.clientId)) {
      throw new DshBackendFailure(
        'gateway/interactions-forbidden',
        'Remote event result belongs to a client that did not receive the request.',
        {},
      );
    }
    const outcome = result.outcome;
    if (outcome.kind === 'next' || outcome.kind === 'rejected') {
      // A view can detach or lack a consumer; only an explicit user answer resolves approval.
      flow.delivered.delete(result.clientId);
      return null;
    }
    const value: unknown = outcome.value;
    if (value === 'allowed-once') {
      await this.decideApproval(flow, 'approve');
      return null;
    }
    if (value === 'rejected') {
      await this.decideApproval(flow, 'deny');
      return null;
    }
    if (value === undefined) {
      flow.delivered.delete(result.clientId);
      return null;
    }
    throw new DshBackendFailure('gateway/bad-request', 'Unknown approval outcome.', {
      outcome: 'result',
      valueType: typeof value,
    });
  }

  private async decideApproval(flow: ApprovalFlow, decision: 'approve' | 'deny'): Promise<void> {
    if (flow.settled) return;
    flow.settled = true;
    try {
      await this.service.approve({ approvalId: flow.approval.approvalId, decision });
    } catch (error) {
      const failure = toWireFailure(error);
      if (failure.code === 'session/approval-unavailable') {
        this.settleApprovalFlow(flow.approval.approvalId);
        return;
      }
      flow.settled = false;
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // Workspace projection

  private async workspaceRows(): Promise<WorkspaceView[]> {
    const records = await this.service.listSessions();
    return this.groupWorkspaces(records);
  }

  private groupWorkspaces(records: readonly SessionRecord[]): WorkspaceView[] {
    const groups = new Map<string, SessionRecord[]>();
    const defaultPath = this.service.info().defaultWorkspace;
    groups.set(defaultPath, []);
    for (const record of records) {
      const list = groups.get(record.cwd);
      if (list === undefined) groups.set(record.cwd, [record]);
      else list.push(record);
    }
    const views: WorkspaceView[] = [];
    for (const [path, sessions] of groups) {
      const sorted = [...sessions].sort((left, right) =>
        right.updatedAt - left.updatedAt || left.sessionId.localeCompare(right.sessionId));
      const created = sorted.length === 0
        ? this.startedAt.getTime()
        : Math.min(...sorted.map(session => session.createdAt));
      const updated = sorted.length === 0
        ? this.startedAt.getTime()
        : Math.max(...sorted.map(session => session.updatedAt));
      views.push({
        workspaceId: workspaceIdOf(path),
        path,
        title: basename(path) === '' ? path : basename(path),
        sessionIds: sorted.map(session => session.sessionId),
        createdAt: isoTime(created),
        updatedAt: isoTime(updated),
      });
    }
    views.sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
    return views;
  }

  private async workspacePathOf(workspaceId: string): Promise<string> {
    const rows = await this.workspaceRows();
    const row = rows.find(candidate => candidate.workspaceId === workspaceId);
    if (row === undefined) {
      throw new DshBackendFailure('workspace/invalid-path', 'Unknown workspace id.', { workspaceId });
    }
    return row.path;
  }

  private async broadcastWorkspaceForSession(sessionId: string): Promise<void> {
    const state = this.states.get(sessionId);
    if (state === undefined) return;
    await this.broadcastWorkspace(state.record.cwd);
  }

  private async broadcastWorkspace(path: string): Promise<void> {
    if (this.workspaceClients.size === 0) return;
    try {
      const rows = await this.workspaceRows();
      const row = rows.find(candidate => candidate.path === path);
      if (row === undefined) return;
      const frame: JsonValue = { type: 'upsert', workspace: row };
      for (const client of this.workspaceClients) {
        if (client.ready) client.emit(frame);
        else client.buffer.push(frame);
      }
    } catch {
      // A later baseline or activity can repair the Workspace view.
    }
  }

  // -------------------------------------------------------------------------
  // State, summaries and helpers

  private async stateValue(sessionId: string): Promise<JsonValue> {
    const view = await this.service.getSession({ sessionId });
    const state = await this.stateFor(sessionId);
    await state.ready();
    const active = view.activity.kind === 'run' || view.activity.kind === 'compaction';
    const running = view.activity.kind === 'run'
      && (view.activity.run.status === 'running' || view.activity.run.status === 'awaiting_approval');
    const pendingInput: JsonValue[] = view.approvals.length > 0 ? ['approval'] : [];
    return {
      cursor: state.lastWireSeq,
      active,
      running,
      queue: active ? [] : null,
      pendingInput,
    };
  }

  private waitOutput(state: WireSession, afterSeq: number, maxMessages: number): JsonValue {
    const records = state.allRecords()
      .filter(record => record.event.seq > afterSeq && record.event.type === 'assistant/message')
      .reverse();
    const bounded = records.slice(0, maxMessages);
    return { records: bounded, truncated: records.length > bounded.length };
  }

  private summaryOf(state: WireSession): SessionSummary {
    const record = state.record;
    return {
      agentAvailable: state.isRunning || state.pendingApprovals.length > 0,
      sessionId: record.sessionId,
      updatedAt: record.updatedAt,
      running: state.isRunning,
      blank: state.lastWireSeq < 0,
      cwd: record.cwd,
      projections: {
        kind: 'sequenced',
        asOfSeq: state.lastWireSeq,
        values: state.summaryValues(),
      },
    };
  }

  private async findSession(sessionId: string): Promise<SessionRecord | null> {
    try {
      const view = await this.service.getSession({ sessionId });
      return view.session;
    } catch (error) {
      if (errorCodeOf(error) === 'SESSION_NOT_FOUND') return null;
      throw error;
    }
  }

  private async stateFor(sessionId: string): Promise<WireSession> {
    const existing = this.states.get(sessionId);
    if (existing !== undefined) return existing;
    const view = await this.service.getSession({ sessionId });
    return this.stateForRecord(view.session);
  }

  private async stateForRecord(record: SessionRecord): Promise<WireSession> {
    const existing = this.states.get(record.sessionId);
    if (existing !== undefined) {
      existing.updateRecord(record);
      return existing;
    }
    const state = new WireSession(
      record,
      afterSeq => this.loadEvents(record.sessionId, afterSeq),
      this.hooks(),
    );
    this.states.set(record.sessionId, state);
    return state;
  }

  private async loadEvents(sessionId: string, afterSeq: number): Promise<readonly StoredRuntimeEvent[]> {
    return await this.service.events({ sessionId, afterSeq, limit: EVENT_PAGE_SIZE });
  }
}

function approvalJson(approval: ApprovalRequest): JsonObject {
  return {
    approvalId: approval.approvalId,
    sessionId: approval.sessionId,
    runId: approval.runId,
    toolCallId: approval.toolCallId,
    toolName: approval.toolName,
    input: approval.input,
    createdAt: approval.createdAt,
  };
}

function paginate(
  records: readonly WireRecord[],
  throughSeq: number,
  beforeSeq: number | undefined,
  maxMessages: number,
  turnWindow: { readonly minMessages: number; readonly minTurns: number } | undefined,
): { readonly records: WireRecord[]; readonly hasMore: boolean } {
  const end = Math.min(throughSeq + 1, beforeSeq ?? throughSeq + 1);
  let count = 0;
  let turns = 0;
  let cut = 0;
  for (let index = end - 1; index >= 0; index -= 1) {
    const event = records[index]?.event;
    if (event === undefined) continue;
    if (turnWindow !== undefined && event.type === 'turn/start') {
      turns += 1;
      if (count >= turnWindow.minMessages && turns >= turnWindow.minTurns) {
        cut = event.seq;
        break;
      }
    }
    if (event.type !== 'user/message' && event.type !== 'assistant/message') continue;
    if (event.surfaceOp !== 'append') continue;
    count += 1;
    if (count >= maxMessages) {
      cut = event.seq;
      break;
    }
  }
  return { records: records.slice(cut, end), hasMore: cut > 0 };
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DshBackendFailure('gateway/cancelled', 'Wait was cancelled.', {}));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    const abort = (): void => {
      clearTimeout(timer);
      reject(new DshBackendFailure('gateway/cancelled', 'Wait was cancelled.', {}));
    };
    signal.addEventListener('abort', abort, { once: true });
  });
}
