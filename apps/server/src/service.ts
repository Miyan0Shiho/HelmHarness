import { existsSync, realpathSync, statSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { isNativeError } from 'node:util/types';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  ApprovalResolutionBodySchema, DEEPSEEK_MODELS, EvidenceMutationSchema, UpdateSessionPermissionBodySchema,
  findDeepSeekModelSpec, getApprovalRuleScope, type EvidenceMutation, type TraceBundle, type TraceQuery,
} from '@helmharness/contracts';
import {
  TOOL_CONTENT_LIMITS, createDeepSeekProvider, createRuntime, isTerminalStatus, isToolImageMediaType,
  linkJournal, type AgentRuntime, type CompactionHandle, type InstructionSource, type Provider,
  type ReadEvidence, type RuntimeConfigOverrides, type ToolContentBlock, type ToolRegistry,
} from '@helmharness/runtime';
import { createCompositeTools, createImageTools, createLocalTools } from './tools/index.ts';
import { FileGrantPolicy, type FileGrants } from './tools/file-grants.ts';
import type { ProcessTaskManager } from './tools/process-tasks.ts';
import { stripAnsi } from './tools/process-tasks.ts';
import { createLspTools } from './lsp/index.ts';
import { createCodeModeTools } from './code-mode/index.ts';
import { ManagedWorktrees, collectReview, reviewInstructions, readonlyReviewTools } from './workflows/index.ts';
import { WorkflowProfiles } from './workflow-profile.ts';
import { sandboxAvailable, type ExecutionPolicy } from './execution/index.ts';
import { createWebTools } from './web/index.ts';
import { McpConfigStore, McpManagement, McpManagementError } from './mcp-management/index.ts';
import {
  MemoryManager,
  providerMemoryModel,
  type MemoryConfig,
  type MemoryIdentity,
  type MemoryModel,
} from './memory/index.ts';
import { buildSessionObservability } from './observability/index.ts';
import { TraceStore, type TraceOptions } from './observability/trace-store.ts';
import { MEMORY_BACKGROUND } from './memory/model.ts';
import { HookManager, type HooksConfig } from './hooks/index.ts';
import { FileArtifactManager, createFileTools } from './files/index.ts';
import { CheckpointManager, wrapToolsWithCheckpoints } from './checkpoints/index.ts';
import { QuestionManager, createQuestionTools } from './questions/index.ts';
import { PermissionManager } from './permissions/index.ts';
import { BrowserSessionManager, type BrowserSessionManagerOptions } from './browser/index.ts';
import { DesktopManager, type DesktopManagerOptions } from './desktop/index.ts';
import { GoalDriver, GoalStore, createDriverGoalControl, createGoalTools, createServiceGoalHost } from './goals/index.ts';
import { AgentsResolver, SkillLibrary, createInstructionSource, createSkillToolRegistry } from './instructions/index.ts';
import { attachmentGuide, sessionBase, restoreSessionSkills } from './session-instructions.ts';
import { SessionEvidence } from './session-evidence.ts';
import { EvidenceApprovals, checkEvidenceReview } from './evidence-approvals.ts';
import { canonicalJson, type SqliteStore, type SessionRecord } from './storage/index.ts';
import { CONTEXT_SAFETY_MARGIN_TOKENS, SettingsStore, type ProviderSettings } from './settings.ts';
import { probeModelConnection } from './model-connection.ts';
import {
  ServiceFailure, type HarnessService, type InstructionsView, type ServiceNotification, type SessionView,
} from './service-contract.ts';

interface RuntimeEntry {
  readonly runtime: AgentRuntime;
  readonly readIndex: ReadEvidence['index'] | undefined;
  readonly reviews: EvidenceApprovals | undefined;
  readonly skills: SkillLibrary;
  readonly revision: number;
  readonly unsubscribe: () => void;
  compaction: CompactionHandle | null;
}

interface SessionResources {
  createTools(): ToolRegistry;
  acceptsEvidencePath(relative: string): boolean;
  readonly instructions: InstructionSource;
  readonly agents: AgentsResolver;
  readonly skills: SkillLibrary;
  readonly tasks: ProcessTaskManager;
  close(): Promise<void>;
}

export interface CreateServiceOptions {
  readonly store: SqliteStore;
  readonly trace?: TraceOptions;
  readonly settings: SettingsStore;
  readonly dataDir: string;
  readonly defaultWorkspace: string;
  readonly demo?: boolean;
  readonly protectedPaths?: readonly string[];
  readonly runtimeConfig?: RuntimeConfigOverrides;
  /** Host-only authority for immutable, non-private source versions. Not a file access grant. */
  readonly readEvidence?: ReadEvidence;
  /** Enable explicit user consent only on an authenticated local application. */
  readonly localEvidence?: boolean;
  /** Frozen offline studies only. Independent of tool definitions and instructions. */
  readonly legacyReadHeader?: boolean;
  /** Opt in to read_file/write_file only. Names are public, exact and never bypass other checks. */
  readonly fileGrants?: FileGrants;
  /** Optional host restriction. An empty list exposes no tools. Never overrides review or approval policy. */
  readonly toolAllowlist?: readonly string[];
  /** Optional additional restriction by name, e.g. a read-only stage of a local study. */
  readonly toolAvailable?: (name: string) => boolean;
  /** Optional host restriction on effective arguments. Pure, synchronous and deny-only. */
  readonly toolInputAllowed?: (name: string, input: unknown) => boolean;
  /** Local host only. Excludes background memory, sibling sessions and ordinary exports. */
  readonly localRecording?: {
    readonly sessionId: string;
    readonly wrap: (provider: Provider) => Provider;
    /** Last read after normal cancellation. Only the granted session remains addressable. */
    readonly beforeTraceClose?: (
      read: (range: Pick<TraceQuery, 'after' | 'through'>) => Promise<TraceBundle>, signal: AbortSignal,
    ) => Promise<void>;
  };
  readonly executionPolicy?: ExecutionPolicy;
  readonly worktreeRoot?: string;
  readonly browser?: Omit<BrowserSessionManagerOptions, 'artifactsRoot'>;
  readonly desktop?: Omit<DesktopManagerOptions, 'artifactsRoot' | 'defaultWorkspace'>;
  /** Explicit user locations; project rules and skills are discovered in the session's project. */
  readonly instructions?: {
    readonly userInstructionFiles?: readonly string[];
    /** Compatibility for exact offline input replays. Does not grant tool access. */
    readonly legacyToolHints?: boolean;
    readonly userSkillDirectories?: readonly string[];
  };
  readonly memory?: {
    readonly identity?: MemoryIdentity;
    readonly initialConfig?: Partial<MemoryConfig>;
    readonly environment?: NodeJS.ProcessEnv;
    readonly modelFactory?: () => MemoryModel | null;
    readonly now?: () => number;
  };
  readonly hooks?: {
    readonly initialConfig?: Partial<HooksConfig>;
  };
  readonly providerFactory?: (configuration: {
    readonly provider: ProviderSettings; readonly apiKey: string | undefined;
  }) => Provider;
}

// Exporting through the public service is no longer possible once close() has
// fenced new requests. Keep this final read scoped, bounded and best effort.
async function finishRecording(local: NonNullable<CreateServiceOptions['localRecording']>, store: SqliteStore, traces: TraceStore) {
  if (!local.beforeTraceClose) return;
  const { sessionId } = local;
  const controller = new AbortController();
  const { signal } = controller;
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(); }, 2500);
    });
    const finished = local.beforeTraceClose(async ({ after, through }) => {
      signal.throwIfAborted();
      const journal = await store.lastEventSeq(sessionId);
      signal.throwIfAborted();
      return traces.export({ sessionId, ...(after === undefined ? {} : { after }),
        ...(through === undefined ? {} : { through }) }, journal);
    }, signal);
    await Promise.race([finished, timeout]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** One runtime owns both runs and compaction in each session. Storage owns durable state. */
export function createHarnessService(options: CreateServiceOptions): HarnessService {
  const { store, settings } = options;
  const grants = options.fileGrants === undefined ? null : new FileGrantPolicy(options.fileGrants);
  const allowed = options.toolAllowlist === undefined ? null : new Set(options.toolAllowlist);
  // Every service session protects at least the data directory. Even full-access
  // therefore requires an OS sandbox. The launcher still rechecks at execution.
  const commandSandbox = sandboxAvailable();
  const permitted = (name: string) => (!grants || grants.hasTool(name)) && (!allowed || allowed.has(name)) &&
    (commandSandbox || (name !== 'shell' && !name.startsWith('task_'))) &&
    (!options.toolAvailable || options.toolAvailable(name) === true);
  const checkTool = (name: string, input: unknown) => {
    if (!permitted(name)) throw new Error('Tool unavailable in this session.');
    if (options.toolInputAllowed && options.toolInputAllowed(name, input) !== true) {
      throw new Error('Tool input not permitted in this session.');
    }
  };
  const defaultWorkspace = workspacePath(options.defaultWorkspace);
  const permissions = new PermissionManager(options.dataDir, { sandboxAvailable: commandSandbox });
  const entries = new Map<string, RuntimeEntry>();
  const localSources = new Map<string, SessionEvidence>();
  // Session extensions outlive a provider/configuration replacement. In
  // particular a model settings update must not silently deactivate a skill.
  const resources = new Map<string, SessionResources>();
  const locks = new Map<string, Promise<void>>();
  const listeners = new Set<(notification: ServiceNotification) => void>();
  const traces = new TraceStore(options.dataDir, options.trace);
  const diagnostics = traces.port;
  // The business store has already recovered. Never infer a successful
  // external effect, re-issue a tool or synthesize provider usage here.
  const resumed = new Set<string>();
  const compensation = () => {
    try { return store.takeRecoveredEvents(!!diagnostics); }
    catch { return []; } // The durable journal cursor still exposes the missing diagnostic links.
  };
  for (const recovered of compensation()) {
    const { sessionId, runId } = recovered.event;
    if (!resumed.has(sessionId)) {
      diagnostics?.record({ sessionId, runId }, 'session.resume', () => ({
        reason: 'startup_recovery', replayed: false, externalEffect: 'unknown',
      }));
      resumed.add(sessionId);
    }
    linkJournal(diagnostics, recovered, {}, true);
  }
  const goals = GoalStore.open({ dataDir: options.dataDir, legacyRunJournal: store });
  const profiles = new WorkflowProfiles(join(options.dataDir, 'workflow-profiles'));
  const worktrees = new ManagedWorktrees({ root: options.worktreeRoot ?? resolve(options.dataDir) + '-worktrees' });
  let goalDriver: GoalDriver;
  let revision = 0;
  let closed = false;
  let admissions = 0;
  let changingCapabilities = false;
  const browsers = new BrowserSessionManager({ ...options.browser, artifactsRoot: join(options.dataDir, 'artifacts', 'browser') });
  const desktops = new DesktopManager({ ...options.desktop, artifactsRoot: join(options.dataDir, 'artifacts', 'desktop'), defaultWorkspace });
  const hooks = new HookManager({
    ...(diagnostics ? { diagnostics } : {}),
    dataDir: options.dataDir,
    ...(options.hooks?.initialConfig === undefined ? {} : { initialConfig: options.hooks.initialConfig }),
  });
  const serviceProtectedPaths = [
    resolve(options.dataDir),
    join(defaultWorkspace, '.env'),
    join(defaultWorkspace, '.helmharness'),
    ...(options.protectedPaths ?? []),
  ];
  const files = new FileArtifactManager({
    dataDir: options.dataDir,
    protectedPaths: serviceProtectedPaths,
  });
  const checkpoints = new CheckpointManager({
    ...(diagnostics ? { diagnostics } : {}),
    dataDir: options.dataDir,
    protectedPaths: serviceProtectedPaths,
  });
  const questions = new QuestionManager();
  const mcp = new McpManagement({
    store: new McpConfigStore({ dataDir: options.dataDir }),
    sessionExists: async id => (await store.getSession(id)) !== null,
    isSessionIdle: async id => statusFor(id).activeRun === null && entries.get(id)?.compaction == null,
  });
  const memory = new MemoryManager({
    dataDir: options.dataDir,
    ...(diagnostics ? { diagnostics } : {}),
    ...(options.memory?.identity === undefined ? {} : { identity: options.memory.identity }),
    ...(options.memory?.initialConfig === undefined ? {} : { initialConfig: options.memory.initialConfig }),
    ...(options.memory?.environment === undefined ? {} : { environment: options.memory.environment }),
    ...(options.memory?.now === undefined ? {} : { now: options.memory.now }),
    sessions: {
      async listSessions() {
        const list = await store.listSessions({ limit: 500 });
        return Promise.all(list.map(async record => {
          const lineage = await store.getSessionLineage(record.sessionId);
          return {
            sessionId: record.sessionId,
            cwd: record.cwd,
            title: record.title,
            updatedAt: record.updatedAt,
            ...(options.memory?.identity === undefined ? {} : { identity: options.memory.identity }),
            sourceSessionId: lineage?.sourceSessionId ?? null,
          };
        }));
      },
      async sessionExists(id) {
        return (await store.getSession(id)) !== null;
      },
      async loadMessages(id) {
        return (await store.loadSession(id)).messages;
      },
      async isActive(id) {
        return statusFor(id).activeRun !== null || entries.get(id)?.compaction != null;
      },
    },
    getModel() {
      if (options.memory?.modelFactory !== undefined) return options.memory.modelFactory();
      const view = settings.view();
      const memoryModel = view.provider.fastModel || view.provider.model;
      if (options.providerFactory !== undefined) {
        const apiKey = view.hasApiKey ? settings.credentials().apiKey : undefined;
        return providerMemoryModel(options.providerFactory({ provider: view.provider, apiKey }), memoryModel, diagnostics);
      }
      if (!view.hasApiKey) return null;
      const credentials = settings.credentials();
      return providerMemoryModel(createDeepSeekProvider({
        legacyErrorBrand: isNativeError,
        apiKey: credentials.apiKey,
        baseURL: credentials.provider.baseUrl,
        reasoningEffort: credentials.provider.reasoningEffort,
        maxOutputTokens: Math.min(credentials.provider.maxOutputTokens, 4096),
        maxRetries: 0,
      }), credentials.provider.fastModel || credentials.provider.model, diagnostics);
    },
  });

  async function admitted<T>(operation: () => Promise<T>): Promise<T> {
    ensureOpen();
    if (changingCapabilities) throw new ServiceFailure('SESSION_BUSY', 'Tool connections are being updated. Try again when the update finishes.', 409);
    admissions += 1;
    try { return await operation(); }
    finally { admissions -= 1; }
  }

  async function changeCapabilities<T>(operation: () => Promise<T>): Promise<T> {
    ensureOpen();
    if (changingCapabilities || admissions > 0) {
      throw new McpManagementError('MCP_SESSION_BUSY', 'A session or another tool update is being admitted. Try again after it finishes.');
    }
    changingCapabilities = true;
    try { return await operation(); }
    finally { changingCapabilities = false; }
  }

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
  function statusFor(id: string) {
    const snapshot = store.sessionStatus(id);
    if (!snapshot) throw new ServiceFailure('SESSION_NOT_FOUND', 'Session does not exist.', 404);
    return snapshot;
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
  async function resourcesFor(record: SessionRecord): Promise<SessionResources> {
    const id = record.sessionId;
    let extensions = resources.get(id);
    if (extensions === undefined) {
      const root = projectRoot(record.cwd);
      const agents = new AgentsResolver({
        workspaceRoot: root, cwd: record.cwd,
        userInstructionFiles: options.instructions?.userInstructionFiles ?? [],
      });
      const projectDirectories = [root, ...(root === record.cwd ? [] : [record.cwd])];
      const skills = new SkillLibrary({ workspaceRoot: root, directories: [
        ...(options.instructions?.userSkillDirectories ?? []).map(path => ({ path, source: 'user' as const })),
        ...projectDirectories.flatMap(path => [
          { path: join(path, '.agent', 'skills'), source: 'project' as const },
          { path: join(path, '.agents', 'skills'), source: 'project' as const },
          { path: join(path, '.claude', 'skills'), source: 'project' as const },
        ]),
      ] });
      const unavailableSkills = restoreSessionSkills((await store.loadSession(id)).messages, skills);
      const instructions = createInstructionSource({ agents, skills });
      const protectedPaths = [resolve(options.dataDir), join(defaultWorkspace, '.env'),
        join(defaultWorkspace, '.helmharness'), ...(options.protectedPaths ?? [])];
      const local = createLocalTools({ workspace: record.cwd, protectedPaths, dataDir: resolve(options.dataDir),
        ...(grants ? { fileGrants: grants } : {}),
        legacyReadHeader: options.legacyReadHeader === true,
        ...(options.executionPolicy === undefined ? {} : { executionPolicy: options.executionPolicy }) });
      const images = createImageTools({ workspace: record.cwd, protectedPaths });
      const lsp = createLspTools({ workspace: record.cwd, protectedPaths });
      const desktop = desktops.session(record);
      const mcpTools = mcp.toolsForSession(id);
      const memoryTools = memory.toolsForSession({ sessionId: id, cwd: record.cwd });
      const fileTools = createFileTools({ manager: files, sessionId: id, cwd: record.cwd });
      const questionTools = createQuestionTools(questions, { sessionId: id });
      extensions = {
        agents,
        skills,
        tasks: local.tasks,
        acceptsEvidencePath: path => local.acceptsEvidencePath(path),
        createTools() {
          // A new Runtime gets the current endpoint, while durable session
          // resources remain alive. Pending approvals keep their old registry.
          const baseUrl = settings.view().provider.baseUrl;
          const origin = new URL(baseUrl).origin;
          const web = options.demo ? [] : [createWebTools({ baseUrl, credentials() {
            if (!settings.view().hasApiKey) return null;
            const current = settings.credentials();
            if (new URL(current.provider.baseUrl).origin !== origin) return null;
            return { apiKey: current.apiKey, origin };
          } })];
          const dynamicMcpTools: ToolRegistry = {
            list: () => (mcp.serversView().servers.length === 0 ? [] : mcpTools.list()),
            prepare: (call, input) => mcpTools.prepare(call, input),
            execute: (prepared, context) => mcpTools.execute(prepared, context),
          };
          const includeDesktop = process.platform === 'darwin';
          // Under file grants there is no secondary route, including run_code.
          const combined = createCompositeTools(grants ? [local] : [
            local, createSkillToolRegistry({ skills, activationResult: 'receipt' }), lsp,
            createGoalTools(goals, createDriverGoalControl(goalDriver), diagnostics), images, ...web,
            dynamicMcpTools,
            browsers.tools(id),
            ...(includeDesktop ? [desktop.tools] : []),
            createCodeModeTools(), memoryTools, fileTools, questionTools,
          ]);
          const selected = profiles.get(id).kind === 'review'
            ? readonlyReviewTools(combined)
            : wrapToolsWithCheckpoints(combined, checkpoints, { sessionId: id, cwd: record.cwd });
          return {
            // Runtime calls list once, after reserving a genuinely new run.
            // This publishes only a fully staged local snapshot: no discovery
            // wait before run admission, and no change on duplicate submissions.
            list() {
              if (!grants) mcp.publishReadyTurn(id);
              const tools = selected.list();
              return commandSandbox && allowed === null && !options.toolAvailable ? tools : tools.filter(tool => permitted(tool.name));
            },
            async prepare(call, input) {
              checkTool(call.name, input);
              return selected.prepare(call, input);
            },
            async execute(prepared, context) {
              checkTool(prepared.call.name, prepared.input);
              if (grants) local.checkFileGrant(prepared.call.name, prepared.input);
              return selected.execute(prepared, context);
            },
          };
        },
        async close() {
          const results = await Promise.allSettled([local.close(), lsp.close()]);
          if (results.some(result => result.status === 'rejected')) {
            throw new ServiceFailure('RESOURCE_CLOSE_FAILED', 'Session tools could not all be closed.', 500);
          }
        },
        instructions: {
          ...(options.runtimeConfig?.systemPrompt !== undefined ? {} : {
            base: (names: readonly string[]) => sessionBase(record.cwd, options.instructions?.legacyToolHints ? undefined : names),
          }),
          async load(context) {
            const availableTools = options.instructions?.legacyToolHints ? undefined : context.availableTools;
            const text = await instructions.load(context);
            const active = skills.activated();
            const unavailable = unavailableSkills.filter(previous => !active.some(current =>
              current.name === previous.name && (previous.source === undefined || current.source === previous.source)));
            const notice = unavailable.length === 0 ? ''
              : 'Previously activated skills are unavailable in the current configuration: '
                + unavailable.map(skill => skill.name).join(', ') + '. Their instructions are not loaded.';
            let selection: import('./memory/read-path.ts').MemorySelection | undefined;
            const injected = memory.instructionForSession({
              ...(availableTools ? { availableTools } : {}),
              ...(context.report ? { onSelection: value => { selection = value; } } : {}),
              sessionId: id,
              runId: context.runId,
              cwd: record.cwd,
            });
            const memoryBlock = injected?.text ?? '';
            const uploadedFiles = files.listFiles(id);
            const guide = attachmentGuide(availableTools);
            const filesBlock = uploadedFiles.length === 0
              ? ''
              : [
                  '<session_files>',
                  guide.text,
                  ...uploadedFiles.map(f =>
                    `- fileId=${f.fileId} name="${f.originalName}" format=${f.format} mime=${f.mimeType} size=${f.sizeBytes}B${f.workspaceRelPath ? ` path="${f.workspaceRelPath}"` : ''}`,
                  ),
                  '</session_files>',
                ].join('\n');
            context.report?.({
              kind: 'skill_notice', text: notice,
              items: unavailable.map(skill => ({ id: skill.name })),
            });
            context.report?.({
              kind: 'files', text: filesBlock, toolHints: guide.toolHints,
              items: uploadedFiles.map(file => ({ id: file.fileId, bytes: file.sizeBytes })),
            });
            context.report?.({
              kind: 'memory', text: memoryBlock, selection: injected ? 'included'
                : selection?.state === 'disabled' || selection?.state === 'session_disabled' ? 'disabled' : 'absent',
              ...(selection ? { memory: selection } : {}),
              ...(injected ? { toolHints: injected.toolHints } : {}),
              items: injected ? [{ id: injected.summaryHash, bytes: injected.bytes }] : [],
            });
            return [text, notice, filesBlock, memoryBlock].filter(Boolean).join('\n\n');
          },
        },
      };
      resources.set(id, extensions);
    }
    return extensions;
  }
  function noteBoundary(sessionId: string, stage: 'open' | 'closed' | 'duplicate' | 'replacement') {
    diagnostics?.record({ sessionId }, 'control.changed', e => {
      const point = store.diagnosticAnchor(sessionId);
      if (!point) throw new Error('Missing anchor');
      return {
        control: 'runtime', stage, cursor: point.cursor, lastPosition: point.position,
        checkpoint: point.checkpoint ? e.ref(point.checkpoint) : null,
      };
    });
  }

  function stageSkills(id: string, library: SkillLibrary, names?: readonly string[]): (() => void) | undefined {
    if (!names?.length) return;
    try {
      const publish = library.prepareActivation(names);
      return () => {
        publish();
        for (const name of new Set(names)) diagnostics?.record({ sessionId: id }, 'control.changed', e => ({
          control: 'skill', action: 'activate', skill: e.ref(name),
        }));
      };
    } catch (err) {
      throw new ServiceFailure('SKILL_ACTIVATE_FAILED', err instanceof Error ? err.message : 'Unable to activate skill.', 400);
    }
  }

  function canReuseEvidence(id: string, path: string): boolean {
    if (!permitted('read_file') || (grants && !grants.allows('read_file', path))) return false;
    // A sliced permission, approval prompt or active hook cannot authorize this reuse.
    const policy = hooks.getConfig();
    if (policy.enabled && (policy.userRules.some(rule => rule.enabled)
      || Object.keys(policy.trustedProjects).length)) return false;
    for (const input of [{ path }, { path, offset: 0, limit: 2000 }]) {
      checkTool('read_file', input);
      if (permissions.evaluate({ sessionId: id, toolName: 'read_file', input, definitionRequiresApproval: false })
        .kind !== 'allow') return false;
    }
    return true;
  }

  function sourceGrants(record: SessionRecord): SessionEvidence {
    const id = record.sessionId;
    const existing = localSources.get(id);
    if (existing) return existing;
    const mode = options.runtimeConfig?.contextEvidence;
    const managed = options.readEvidence || options.localRecording || options.legacyReadHeader
      || grants || (mode !== undefined && mode !== 'recover');
    const state = new SessionEvidence(id, record.cwd, {
      reason: options.demo ? 'demo' : managed ? 'host' : !options.localEvidence ? 'unauthenticated' : null,
      protectedPaths: [...serviceProtectedPaths, ...(options.executionPolicy?.protectedPaths ?? [])],
      canRead: path => canReuseEvidence(id, path),
      wasEdited: file => files.hasWorkspaceArtifact(file)
        || checkpoints.hasFileChanges(file, (owner, root) => store.sessionUsesWorkspace(owner, root)),
    });
    localSources.set(id, state);
    return state;
  }

  function sessionEvidence(id: string, change?: EvidenceMutation) {
    return locked(id, async () => {
      const state = sourceGrants(statusFor(id).session);
      const granting = change?.action === 'grant';
      // Validate history before changing any grant. Without history, still
      // list and revoke existing permissions, but never attest to a receipt.
      const snapshot = state.active || granting ? await store.loadSession(id).catch(error => {
        if (granting) throw error;
        return null;
      }) : null;
      if (change) {
        state.mutate(change, statusFor(id).activeRun !== null || entries.get(id)?.compaction != null);
        // Other tabs need invalidation even if the mutating client loses its response.
        notify({ kind: 'evidence-changed', sessionId: id });
      }
      return state.view(snapshot?.messages ?? []);
    });
  }

  async function runtimeFor(id: string): Promise<RuntimeEntry> {
    const record = await session(id);
    // A grant for another session must not switch this runtime into recovery mode.
    const local = localSources.get(id);
    const evidence: ReadEvidence | undefined = options.readEvidence?.index.belongsTo(id)
      ? options.readEvidence : local?.active ? local : undefined;
    const existing = entries.get(id);
    if (existing !== undefined) {
      // Never change provider/key or execution ownership underneath an active operation.
      if ((existing.revision === revision && existing.readIndex === evidence?.index)
        || existing.compaction !== null || statusFor(id).activeRun !== null) return existing;
      await existing.runtime.close();
      existing.unsubscribe();
      entries.delete(id);
    }
    const view = settings.view();
    const apiKey = view.hasApiKey ? settings.credentials().apiKey : undefined;
    const baseProvider = options.providerFactory?.({ provider: view.provider, apiKey })
      ?? (() => {
        const credentials = settings.credentials();
        return createDeepSeekProvider({
          legacyErrorBrand: isNativeError,
          apiKey: credentials.apiKey, baseURL: credentials.provider.baseUrl,
          reasoningEffort: credentials.provider.reasoningEffort,
          maxOutputTokens: credentials.provider.maxOutputTokens,
          maxRetries: 0,
        });
      })();
    const provider = diagnostics && options.localRecording?.sessionId === id
      ? options.localRecording.wrap(baseProvider) : baseProvider;
    const extensions = await resourcesFor(record);
    const isReview = profiles.get(id).kind === 'review';
    const runtime = createRuntime({
      ...(evidence ? { readEvidence: { index: evidence.index, ...(evidence.phrases === false ? { phrases: false } : {}),
        ...(evidence.handoffReads === false ? { handoffReads: false } : {}),
        ...(evidence.allowExtraUserGroup === true ? { allowExtraUserGroup: true } : {}),
        authorize(source) {
          if (source.sessionId !== id) return false;
          // Local grants check this policy inside their synchronous version check.
          if (evidence !== local && !canReuseEvidence(id, source.path)) return false;
          return evidence.authorize(source) === true && extensions.acceptsEvidencePath(source.path);
        },
      } } : {}),
      ...(diagnostics ? { diagnostics } : {}),
      store, provider, tools: extensions.createTools(), instructions: extensions.instructions,
      ...(isReview ? {} : { hooks: hooks.createRuntimeHooks({ sessionId: id, cwd: record.cwd }) }),
      permissions: permissions.createRuntimeGate(id, diagnostics),
      config: {
        // No event from the model does not prove a request was never sent.
        // Keep retries opt-in for controlled hosts, including for ordinary chat.
        maxProviderRetries: 0,
        ...(view.provider.fastModel ? { compactionModel: view.provider.fastModel } : {}),
        ...options.runtimeConfig,
        model: view.provider.model,
        contextWindowTokens: view.provider.contextWindow,
        reservedOutputTokens: view.provider.maxOutputTokens,
        contextSafetyMarginTokens: CONTEXT_SAFETY_MARGIN_TOKENS,
      },
    });
    noteBoundary(id, existing ? 'replacement' : 'open');
    diagnostics?.record({ sessionId: id }, 'control.changed', e => ({
      control: 'settings', revision, model: e.model(view.provider.model),
      auxiliary: view.provider.fastModel ? e.model(view.provider.fastModel) : null,
      effort: view.provider.reasoningEffort, window: view.provider.contextWindow,
      maxOutput: view.provider.maxOutputTokens, customProvider: !!options.providerFactory,
      mode: options.executionPolicy?.mode ?? 'full-access', network: options.executionPolicy?.network ?? 'on',
      toolsRestricted: !commandSandbox || !!grants || allowed !== null || !!options.toolInputAllowed || !!options.toolAvailable, profile: isReview ? 'review' : 'standard',
    }));
    const reviews = local && evidence === local
      ? new EvidenceApprovals(local, () => notify({ kind: 'evidence-changed', sessionId: id })) : undefined;
    const entry: RuntimeEntry = {
      runtime, skills: extensions.skills, revision, readIndex: evidence?.index, reviews, compaction: null,
      unsubscribe: runtime.subscribe(runtimeRecord => {
        const event = runtimeRecord.event;
        reviews?.observe(event);
        if (event.type === 'message.assistant' && event.message.content.trim() !== '') {
          memory.onAssistantMessage({
            sessionId: event.sessionId,
            runId: event.runId,
            cwd: record.cwd,
            text: event.message.content,
          });
        }
        if (event.type === 'run.status' && event.runId !== null && isTerminalStatus(event.status)) {
          void desktops.onRunTerminal(event.runId, event.sessionId).catch(() => {});
          memory.scheduleBackgroundConsolidation();
        }
        notify({ kind: 'event', record: runtimeRecord });
      }),
    };
    entries.set(id, entry);
    return entry;
  }

  function idleSource(sessionId: string, expectedLastSeq?: number) {
    const { session: source, activeRun, lastSeq } = statusFor(sessionId);
    if (activeRun !== null || entries.get(sessionId)?.compaction != null) {
      throw new ServiceFailure('SESSION_BUSY', '请先停止当前运行或压缩，再执行回退或分叉。', 409);
    }
    if (expectedLastSeq !== undefined && expectedLastSeq !== lastSeq) {
      throw new ServiceFailure('CHECKPOINT_HISTORY_CHANGED', '会话历史已变化，请刷新并重新确认回退范围。', 409);
    }
    return source;
  }

  const retiring = new Set<string>();
  const contains = (root: string, cwd: string): boolean => {
    const path = relative(root, cwd);
    return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
  };
  // A fork need not have its own checkout. Check even idle sessions and
  // nested workspaces without paging. Registration is synchronous until
  // SQLite inserts the session, so the fence covers the entire Git operation.
  async function retireUnusedCheckout(cwd: string): Promise<void> {
    const managed = (await worktrees.list()).find(wt => relative(wt.path, cwd) === '');
    if (!managed || retiring.has(managed.path)) return;
    const workspaces = [defaultWorkspace, resolve(options.dataDir), ...store.sessionWorkspaces()];
    if (workspaces.some(path => contains(managed.path, path))) return;
    retiring.add(managed.path);
    try { await worktrees.remove(managed.id); }
    finally { retiring.delete(managed.path); }
  }

  type ForkInput = Parameters<HarnessService['forkSession']>[0];
  /** The caller holds the source lock. Publish only after all synchronous local effects
   * are ready. No new execution is started in this window. */
  async function forkLocked<T>(
    source: SessionRecord, input: ForkInput, beforePublish: (fork: SessionRecord) => T,
    rewind?: { readonly requestId: string; readonly requestHash: string },
  ): Promise<{ fork: SessionRecord; result: T }> {
    const sessionId = randomUUID();
    const profile = profiles.get(source.sessionId);
    const worktree = input.worktree ? await worktrees.create({ cwd: source.cwd }) : null;
    let fork: SessionRecord | undefined;
    let result: T;
    try {
      profiles.create(sessionId, profile);
      fork = store.forkSessionSync({ sourceSessionId: source.sessionId, sessionId,
        cwd: worktree?.path ?? source.cwd,
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.messageCount === undefined ? {} : { messageCount: input.messageCount }) }, rewind);
      result = beforePublish(fork);
    } catch (error) {
      if (fork) {
        // Retain the immutable workflow profile if removing the branch itself fails.
        try { await store.deleteSession(sessionId); }
        catch {
          throw new ServiceFailure('FORK_CLEANUP_FAILED', '检查未完成的回退分支后再重试。分支 ID 为 ' + sessionId, 500);
        }
      }
      if (worktree !== null) await retireUnusedCheckout(worktree.path).catch(() => {});
      try { profiles.delete(sessionId); } catch { /* Preserve the original failure. */ }
      try { permissions.deleteSession(sessionId); } catch { /* A discarded ID cannot grant a new session permissions. */ }
      throw error;
    }
    if (diagnostics) {
      const copyThrough = await store.lastEventSeq(fork.sessionId).catch(() => 0);
      diagnostics.record({ sessionId: fork.sessionId, journalSeq: copyThrough }, 'session.forked', () => ({
        parentTraceId: traces.traceId(source.sessionId), copyThrough,
        messageCount: input.messageCount ?? null, inheritedUsage: 'excluded',
      }));
    }
    notify({ kind: 'session-created', session: fork });
    return { fork, result };
  }

  function inheritRewindMode(sourceId: string, forkId: string) {
    const mode = permissions.getPolicy(sourceId).mode;
    if (permissions.getPolicy(forkId).mode !== mode) permissions.setMode(forkId, mode);
  }

  function incompleteRewind(branchId: string) {
    return new ServiceFailure('REWIND_INCOMPLETE',
      '分支已创建，后续操作未确认。请先检查分支 ' + branchId + ' 的记录和实际改动，再决定是否重新发送。', 409);
  }

  function incompleteMessage() {
    return new ServiceFailure('MESSAGE_INCOMPLETE',
      '请求编号已保留，但未确认消息正文已保存。请先核对会话记录，确需重新发送时请先编辑原稿。', 409);
  }

/** Only idempotent, session-scoped local maintenance belongs here. Never
   * rerun a hook, remove a checkout or dispatch a tool on startup. */
  function finishSessionCleanup(id: string): void {
    const pending: string[] = [];
    const clear = (area: string, operation: () => void) => {
      try { operation(); } catch { pending.push(area); }
    };
    clear('permissions', () => permissions.deleteSession(id));
    clear('goals', () => { goals.deleteForSession(id); });
    clear('checkpoints', () => checkpoints.deleteSession(id));
    clear('files', () => files.deleteSession(id));
    clear('profile', () => profiles.delete(id));
    clear('trace', () => {
      if (!traces.deleteSession(id)) throw new Error('Cannot confirm trace cleanup.');
    });
    if (pending.length === 0) clear('receipt', () => store.finishSessionCleanup(id));
    if (pending.length) {
      const code = pending.length === 1 && pending[0] === 'trace' ? 'TRACE_PURGE_FAILED'
        : pending.length === 1 && pending[0] === 'profile' ? 'PROFILE_PURGE_FAILED' : 'SESSION_CLEANUP_INCOMPLETE';
      throw new ServiceFailure(code,
        '会话已删除。以下本地数据仍需清理，重试删除或重启服务可再次处理。' + pending.join(', '), 500);
    }
  }

  for (const id of store.pendingSessionCleanups()) {
    try { finishSessionCleanup(id); }
    catch { process.emitWarning('A deleted session still needs local cleanup.', { code: 'SESSION_CLEANUP_INCOMPLETE' }); }
  }

  const service: HarnessService = {
    browsers, desktops, memory, hooks, files, checkpoints, questions,
    protectedPaths: serviceProtectedPaths,
    mcp: {
      serversView: () => mcp.serversView(),
      sessionView: id => mcp.sessionView(id),
      createServer: input => changeCapabilities(() => mcp.createServer(input)),
      updateServer: (id, input) => changeCapabilities(() => mcp.updateServer(id, input)),
      removeServer: id => changeCapabilities(() => mcp.removeServer(id)),
      setTrust: (id, trusted, fingerprint) => changeCapabilities(() => mcp.setTrust(id, trusted, fingerprint)),
      connect: (id, serverId) => changeCapabilities(() => mcp.connect(id, serverId)),
      disconnect: (id, serverId) => changeCapabilities(() => mcp.disconnect(id, serverId)),
    },
    info: () => ({
      demo: options.demo ?? false, configured: (options.demo ?? false) || settings.view().hasApiKey,
      sandboxAvailable: commandSandbox,
      model: settings.view().provider.model, defaultWorkspace,
    }),
    settings: () => settings.view(),
    updateSettings(input) {
      ensureOpen();
      const previous = localSources.size ? settings.view().provider.baseUrl : undefined;
      const next = settings.update(input);
      if (next.provider.baseUrl !== previous) for (const state of localSources.values()) state.invalidate();
      revision += 1;
      notify({ kind: 'settings-changed', settings: next });
      return next;
    },
    async createSession(input) {
      ensureOpen();
      const cwd = workspacePath(input.cwd ?? defaultWorkspace);
      if ([...retiring].some(root => contains(root, cwd))) {
        throw new ServiceFailure('WORKTREE_REMOVING', 'This managed checkout is being removed.', 409);
      }
      const record = await store.createSession({ ...input, cwd });
      diagnostics?.record({ sessionId: record.sessionId }, 'session.opened', (e) => ({
        workspace: e.ref(record.cwd), origin: options.demo ? 'demo' : 'local',
      }));
      notify({ kind: 'session-created', session: record });
      void hooks.fireSessionStart({ sessionId: record.sessionId, cwd: record.cwd }).catch(() => {});
      return record;
    },
    async renameSession({ sessionId, title }) {
      ensureOpen();
      const updated = await store.renameSession(sessionId, title);
      if (updated === null) throw new ServiceFailure('SESSION_NOT_FOUND', 'Session does not exist.', 404);
      notify({ kind: 'session-updated', session: updated });
      return updated;
    },
    async deleteSession({ sessionId }) {
      return admitted(() => locked(sessionId, async () => {
        if (store.pendingSessionCleanups().includes(sessionId)) {
          finishSessionCleanup(sessionId);
          return;
        }
        const { session: record, activeRun } = statusFor(sessionId);
        if (activeRun !== null || entries.get(sessionId)?.compaction != null) {
          throw new ServiceFailure('SESSION_BUSY', 'Stop the active run or compaction before deleting this session.', 409);
        }
        const entry = entries.get(sessionId);
        if (entry !== undefined) {
          entries.delete(sessionId);
          try { await entry.runtime.close(); }
          finally { entry.unsubscribe(); }
        }
        const ext = resources.get(sessionId);
        if (ext !== undefined) {
          resources.delete(sessionId);
          await ext.close().catch(() => {});
        }
        await browsers.close(sessionId).catch(() => {});
        await desktops.closeSession(sessionId).catch(() => {});
        questions.cancelSession(sessionId);
        const mcpState = await mcp.sessionView(sessionId).catch(() => null);
        if (mcpState !== null) {
          for (const srv of mcpState.servers) {
            if (srv.status.state !== 'idle') {
              await mcp.disconnect(sessionId, srv.config.id).catch(() => {});
            }
          }
        }
        await mcp.closeSession(sessionId).catch(() => {});
        if (!await store.deleteSession(sessionId, { queueCleanup: true })) {
          throw new ServiceFailure('SESSION_NOT_FOUND', 'Session does not exist.', 404);
        }
        localSources.delete(sessionId);
        void hooks.fireSessionEnd({ sessionId: record.sessionId, cwd: record.cwd }).catch(() => {});
        try { finishSessionCleanup(sessionId); }
        finally { notify({ kind: 'session-deleted', sessionId }); }
        // Defer any uncertain, changed or shared checkout to explicit user management.
        await retireUnusedCheckout(record.cwd).catch(() => {});
      }));
    },
    async listSessions(listOptions) { ensureOpen(); return store.listSessions(listOptions); },
    async testModelConnection(input) {
      ensureOpen();
      if (options.demo) {
        return { ok: false, latencyMs: 0, models: [], error: '演示模式不连接外部模型服务。' };
      }
      return probeModelConnection(settings, input);
    },
    async listAvailableModels() {
      ensureOpen();
      const current = settings.view();
      if (!current.hasApiKey || options.demo) {
        return { source: 'catalog' as const, models: DEEPSEEK_MODELS };
      }
      const probe = await service.testModelConnection();
      if (!probe.ok || probe.models.length === 0) {
        return {
          source: 'catalog' as const,
          models: DEEPSEEK_MODELS,
          ...(probe.error ? { error: probe.error } : {}),
        };
      }
      const mapped = probe.models.map(id => {
        const spec = findDeepSeekModelSpec(id);
        return {
          id,
          label: spec?.label ?? id,
          description: spec?.description ?? 'DeepSeek 服务端可用模型',
          contextWindow: spec?.contextWindow ?? current.provider.contextWindow,
          maxOutputTokens: spec?.maxOutputTokens ?? current.provider.maxOutputTokens,
          supportsVision: spec?.supportsVision ?? false,
          supportsThinking: spec?.supportsThinking ?? true,
          supportsReasoningEffort: spec?.supportsReasoningEffort ?? true,
          ...(spec ? { pricingUsdPerMillion: spec.pricingUsdPerMillion } : {}),
        };
      });
      return { source: 'live' as const, models: mapped };
    },
    async getInstructions({ sessionId, cwd }): Promise<InstructionsView> {
      ensureOpen();
      let resolvedCwd: string;
      let existingExt: SessionResources | undefined;
      if (sessionId !== undefined) {
        const record = await session(sessionId);
        resolvedCwd = record.cwd;
        existingExt = resources.get(sessionId);
      } else {
        resolvedCwd = cwd !== undefined ? workspacePath(cwd) : defaultWorkspace;
      }
      const root = projectRoot(resolvedCwd);
      let agents: AgentsResolver;
      let skills: SkillLibrary;
      if (existingExt !== undefined) {
        agents = existingExt.agents;
        skills = existingExt.skills;
      } else {
        agents = new AgentsResolver({
          workspaceRoot: root, cwd: resolvedCwd,
          userInstructionFiles: options.instructions?.userInstructionFiles ?? [],
        });
        const projectDirectories = [root, ...(root === resolvedCwd ? [] : [resolvedCwd])];
        skills = new SkillLibrary({
          workspaceRoot: root,
          directories: [
            ...(options.instructions?.userSkillDirectories ?? []).map(path => ({ path, source: 'user' as const })),
            ...projectDirectories.flatMap(path => [
              { path: join(path, '.agent', 'skills'), source: 'project' as const },
              { path: join(path, '.agents', 'skills'), source: 'project' as const },
              { path: join(path, '.claude', 'skills'), source: 'project' as const },
            ]),
          ],
        });
        if (sessionId !== undefined) {
          const snapshot = await store.loadSession(sessionId);
          restoreSessionSkills(snapshot.messages, skills);
        }
      }
      const effective = agents.resolve(resolvedCwd);
      const discovery = skills.discover();
      const activated = skills.activated();
      return {
        cwd: resolvedCwd,
        projectRoot: root,
        agents: effective.files.map(file => ({
          path: file.path,
          scope: file.scope,
          bytes: Buffer.byteLength(file.content, 'utf8'),
        })),
        agentsDiagnostics: effective.diagnostics,
        skills: discovery.records.map(skill => ({
          name: skill.name,
          description: skill.description,
          source: skill.source,
          path: skill.skillPath,
        })),
        skillDiagnostics: discovery.diagnostics,
        skillConflicts: discovery.conflicts,
        activatedSkills: activated.map(item => ({
          name: item.name,
          source: item.source,
        })),
      };
    },
    async activateSkill({ sessionId, name }): Promise<InstructionsView> {
      return admitted(() => locked(sessionId, async () => {
        const record = await session(sessionId);
        const ext = await resourcesFor(record);
        try {
          ext.skills.load(name);
          diagnostics?.record({ sessionId }, 'control.changed', e => ({
            control: 'skill', action: 'activate', skill: e.ref(name),
          }));
        } catch (err) {
          throw new ServiceFailure('SKILL_ACTIVATE_FAILED', err instanceof Error ? err.message : 'Unable to activate skill.', 400);
        }
        return service.getInstructions({ sessionId });
      }));
    },
    async deactivateSkill({ sessionId, name }): Promise<InstructionsView> {
      return admitted(() => locked(sessionId, async () => {
        const record = await session(sessionId);
        const ext = await resourcesFor(record);
        ext.skills.deactivate(name);
        diagnostics?.record({ sessionId }, 'control.changed', e => ({
          control: 'skill', action: 'deactivate', skill: e.ref(name),
        }));
        return service.getInstructions({ sessionId });
      }));
    },
    async getSessionRecord({ sessionId }) {
      ensureOpen();
      return session(sessionId);
    },
    getEvidence: ({ sessionId }) => sessionEvidence(sessionId),
    updateEvidence: ({ sessionId, change }) => sessionEvidence(sessionId, EvidenceMutationSchema.parse(change)),
    async getSession({ sessionId }): Promise<SessionView> {
      ensureOpen();
      const projection = store.sessionProjection(sessionId);
      if (!projection) throw new ServiceFailure('SESSION_NOT_FOUND', 'Session does not exist.', 404);
      const { session: record, lastSeq, snapshot, messageRunIds, approvals } = projection;
      const compaction = entries.get(sessionId)?.compaction;
      return {
        session: record, lastSeq, messages: snapshot.messages, messageRunIds, checkpoint: snapshot.checkpoint, approvals,
        ...(projection.partialAssistant ? { partialAssistant: projection.partialAssistant } : {}),
        ...(compaction == null && projection.providerWarning ? { providerWarning: projection.providerWarning } : {}),
        activity: snapshot.activeRun !== null ? { kind: 'run', run: snapshot.activeRun }
          : compaction != null ? { kind: 'compaction', compactionId: compaction.compactionId }
          : { kind: 'idle' },
      };
    },
    async events(input) { ensureOpen(); await session(input.sessionId); return store.listEvents(input); },
    async getGoal({ sessionId }) {
      ensureOpen(); await session(sessionId);
      const goal = goals.getOpen(sessionId) ?? goals.list(sessionId)[0] ?? null;
      return { goal, driver: goal === null ? null : await goalDriver.report({ sessionId, goalId: goal.goalId }) };
    },
    async createGoal({ sessionId, objective, maxRounds, arm = false }) {
      ensureOpen(); await session(sessionId);
      const created = goals.create({
        sessionId,
        objective,
        sourceRequest: objective,
        ...(maxRounds === undefined ? {} : { maxRounds }),
      });
      if (arm) {
        await goalDriver.arm({ sessionId, goalId: created.goalId });
      }
      return service.getGoal({ sessionId });
    },
    async controlGoal(input) {
      ensureOpen(); await session(input.sessionId);
      switch (input.action) {
        case 'resume': await goalDriver.resume(input); break;
        case 'pause': await goalDriver.pause(input); break;
        case 'stop': await goalDriver.stop(input); break;
        case 'cancel': await goalDriver.cancel(input, input.reason); break;
        case 'budget': await goalDriver.setBudget(input); break;
      }
      return service.getGoal({ sessionId: input.sessionId });
    },
    async getPermissions({ sessionId }) {
      ensureOpen(); await session(sessionId);
      return permissions.getPolicy(sessionId);
    },
    async updatePermissions({ sessionId, ...changes }) {
      return locked(sessionId, async () => {
        await session(sessionId);
        if (changes.mode === 'sandbox-auto' && !commandSandbox) {
          throw new ServiceFailure('SANDBOX_UNAVAILABLE', '当前主机缺少 macOS 命令沙箱，无法启用「沙箱全自动」。', 409);
        }
        const policy = permissions.update(sessionId, changes);
        diagnostics?.record({ sessionId }, 'control.changed', e => ({
          control: 'permission', version: e.ref(JSON.stringify(policy)),
          mode: changes.mode ?? null, added: !!changes.addRule, removed: !!changes.removeRuleId,
        }));
        return policy;
      });
    },
    async submit(input) {
      return admitted(() => locked(input.sessionId, async () => {
        const entry = await runtimeFor(input.sessionId);
        // Resolve attached/uploaded files & bind images directly to UserMessage.contentBlocks for DeepSeek Vision.
        const blocks: ToolContentBlock[] = [...(input.contentBlocks ?? [])];
        const attachedLines: string[] = [];
        const selected: { id: string; included: boolean; image: boolean }[] = [];
        let readImages = false;
        if (input.attachments && input.attachments.length > 0) {
          const { cwd } = await session(input.sessionId);
          let totalImageBytes = 0;
          for (const fileId of input.attachments) {
            const rec = files.getFile(input.sessionId, fileId);
            if (!rec) {
              selected.push({ id: fileId, included: false, image: false });
              continue;
            }
            const selection = { id: fileId, included: true, image: false };
            selected.push(selection);
            attachedLines.push(
              `- fileId=${rec.fileId} name="${rec.originalName}" format=${rec.format} mime=${rec.mimeType} size=${rec.sizeBytes}B${rec.workspaceRelPath ? ` path="${rec.workspaceRelPath}"` : ''}`,
            );
            if (
              rec.format === 'image'
              && isToolImageMediaType(rec.mimeType)
              && blocks.length < TOOL_CONTENT_LIMITS.maxBlocks
            ) {
              const available = Math.min(TOOL_CONTENT_LIMITS.maxImageBytes, TOOL_CONTENT_LIMITS.maxTotalImageBytes - totalImageBytes);
              readImages = true;
              const image = await files.readAttachment(cwd, rec, available);
              if (image) {
                totalImageBytes += image.length;
                selection.image = true;
                blocks.push({
                  type: 'image',
                  mimeType: rec.mimeType,
                  data: image.toString('base64'),
                  name: rec.originalName,
                });
              }
            }
          }
        }
        // DELETE /files can run while an image stream is being read. A
        // message with an explicit selection must not become a partial one.
        const unavailable = selected.some(item =>
          !item.included || (readImages && !files.getFile(input.sessionId, item.id)));
        if (unavailable) {
          diagnostics?.record({ sessionId: input.sessionId }, 'control.changed', e => ({
            control: 'submit', stage: 'rejected', reason: 'attachment_unavailable', request: e.ref(input.requestId),
            attachments: selected.map(x => ({ id: e.ref(x.id), included: false, image: false })),
            blocks: 0,
          }));
          throw new ServiceFailure('ATTACHMENT_UNAVAILABLE', '附件已移除或不属于此会话，请移除失效的附件或重新上传。', 409);
        }
        const submitText = attachedLines.length > 0
          ? `${input.text}\n\n[本轮附加文件]\n${attachedLines.join('\n')}`
          : input.text;
        diagnostics?.record({ sessionId: input.sessionId }, 'control.changed', e => ({
          control: 'submit', stage: 'received', request: e.ref(input.requestId),
          content: e.text('user', input.text), rendered: e.text('user', submitText),
          attachments: selected.map(x => ({ id: e.ref(x.id), included: x.included, image: x.image })),
          blocks: blocks.length,
        }));
        const { attachments: _ignoredAttachments, skills, ...runtimeInput } = input;
        const handle = await entry.runtime.submit({
          ...runtimeInput,
          text: submitText,
          ...(blocks.length > 0 ? { contentBlocks: blocks } : {}),
        }, stageSkills(input.sessionId, entry.skills, skills));
        // Wait only for the initial journal append, never for the model. A
        // failed acknowledgement can still mean the transaction committed.
        const acknowledged = await handle.initialPrompt;
        if (handle.duplicate || !acknowledged) {
          const receipt = store.messageReceipt(input.sessionId, input.requestId);
          if (!receipt?.recorded || receipt.runId !== handle.runId) throw incompleteMessage();
        }
        const run = await store.getRun(handle.runId);
        if (run === null) throw new ServiceFailure('RUN_NOT_FOUND', 'Reserved run was not persisted.', 500);
        if (handle.duplicate) noteBoundary(input.sessionId, 'duplicate');
        return { run, duplicate: handle.duplicate };
      }));
    },
    async messageRunId({ sessionId, requestId }) {
      // Wait for any already-admitted POST to settle, without constructing
      // a runtime, loading credentials or changing the session in any way.
      return locked(sessionId, async () => {
        await session(sessionId);
        const receipt = store.messageReceipt(sessionId, requestId);
        if (receipt && !receipt.recorded) throw incompleteMessage();
        return receipt?.runId ?? null;
      });
    },
    async steer(input) {
      return admitted(() => locked(input.sessionId, async () => {
        await session(input.sessionId);
        const entry = entries.get(input.sessionId);
        if (entry === undefined) throw new ServiceFailure('RUN_NOT_OWNED', 'No active run belongs to this process.', 409);
        const { skills, ...correction } = input;
        return entry.runtime.steer(correction, stageSkills(input.sessionId, entry.skills, skills));
      }));
    },
    async getWorkflow({ sessionId }) {
      ensureOpen(); await session(sessionId);
      return { profile: profiles.get(sessionId), lineage: await store.getSessionLineage(sessionId),
        execution: { mode: options.executionPolicy?.mode ?? 'full-access', network: options.executionPolicy?.network ?? 'on' } };
    },
    recordDelivery({ sessionId, connection, ...value }) {
      diagnostics?.record({ sessionId }, 'control.changed', e => ({
        control: 'sse', connection: e.ref(connection), ...value, clientAck: 'unknown',
      }));
    },
    async getTrace(query) {
      ensureOpen();
      await session(query.sessionId);
      return traces.overview(query, await store.lastEventSeq(query.sessionId));
    },
    async listTraceEvents(query) {
      ensureOpen();
      await session(query.sessionId);
      return traces.page(query, await store.lastEventSeq(query.sessionId));
    },
    async exportTrace(query) {
      ensureOpen();
      await session(query.sessionId);
      try { return traces.export(query, await store.lastEventSeq(query.sessionId)); }
      catch (error) {
        if (error instanceof RangeError) throw new ServiceFailure('TRACE_TOO_LARGE', 'Export one run at a time.', 413);
        throw error;
      }
    },
    async getBackgroundTrace() {
      ensureOpen();
      return traces.overview({ sessionId: MEMORY_BACKGROUND }, 0);
    },
    async exportBackgroundTrace() {
      ensureOpen();
      return traces.export({ sessionId: MEMORY_BACKGROUND }, 0, true);
    },
    async getObservability({ sessionId, runId }) {
      ensureOpen();
      const record = await session(sessionId);
      const allEvents: import('@helmharness/runtime').StoredRuntimeEvent[] = [];
      let cursor = 0;
      for (;;) {
        const batch = await store.listEvents({
          sessionId, ...(runId === undefined ? {} : { runId }),
          afterSeq: cursor,
          limit: 500,
          excludeTypes: ['assistant.delta', 'tool.progress', 'tool.call.delta'],
        });
        if (batch.length === 0) break;
        allEvents.push(...batch);
        const last = batch[batch.length - 1];
        if (last === undefined || batch.length < 500) break;
        cursor = last.seq;
      }
      const attribution = traces.attribution({ sessionId, ...(runId === undefined ? {} : { runId }) });
      if (runId && attribution.related.size) {
        allEvents.push(...store.linkedCompactions(sessionId, attribution.related));
        allEvents.sort((a, b) => a.seq - b.seq);
      }
      const memView = memory.sessionView(sessionId, record.cwd, undefined, runId);
      const view = buildSessionObservability({
        sessionId, attribution,
        events: allEvents,
        memoryAudit: memView.audit,
        lastPipelineReport: memory.status().lastReport,
        hooks: hooks.observationsForSession(sessionId, runId),
      });
      const summary = traces.overview({ sessionId, ...(runId === undefined ? {} : { runId }) },
        await store.lastEventSeq(sessionId));
      return { ...view, diagnostics: summary,
        ...(runId ? { runs: view.runs.map(run => ({ ...run, diagnostics: summary })) } : {}),
      };
    },
    async forkSession(input) {
      return admitted(() => locked(input.sessionId, async () => {
        const source = idleSource(input.sessionId);
        return (await forkLocked(source, input, () => undefined)).fork;
      }));
    },
    async restoreCheckpoint(input) {
      return admitted(() => locked(input.sessionId, async () => {
        const source = idleSource(input.sessionId, input.expectedLastSeq);
        const restore = () => checkpoints.restore({ ...input, cwd: source.cwd });
        if (input.scope === 'file' || input.rewindTo === undefined) return restore();
        const { fork, result } = await forkLocked(source,
          { sessionId: source.sessionId, messageCount: input.rewindTo }, branch => {
            inheritRewindMode(source.sessionId, branch.sessionId);
            return restore();
          });
        return { ...result, rewoundSession: { sessionId: fork.sessionId, title: fork.title } };
      }));
    },
    async listBranches({ sessionId }) {
      ensureOpen();
      await session(sessionId);
      return store.listSessionBranches(sessionId);
    },
    async rewindSession({ sessionId, requestId, ...body }) {
      // Serialize through child admission, never through model completion. The
      // nested session lock is always for a freshly allocated child.
      return admitted(() => locked(sessionId, async () => {
        const prompt = body.newPrompt?.trim() ? body.newPrompt : undefined;
        const receipt = requestId === undefined ? undefined : {
          requestId, requestHash: createHash('sha256').update(canonicalJson(body)).digest('hex'),
        };
        // A retry may arrive after the source has advanced. Reading the prior
        // result needs no fresh cursor, but must never create another branch.
        if (receipt) {
          const previous = store.rewindReceipt(sessionId, receipt.requestId);
          if (previous) {
            if (previous.requestHash !== receipt.requestHash) {
              throw new ServiceFailure('REWIND_REQUEST_CONFLICT', '分支请求编号已用于其他内容，请重新确认。', 409);
            }
            if (!previous.session) {
              throw new ServiceFailure('REWIND_BRANCH_REMOVED', '先前创建的分支已移除，本次未重新执行。', 409);
            }
            if (!previous.admitted || (prompt !== undefined && (!previous.run ||
              !store.messageReceipt(previous.session.sessionId, receipt.requestId)?.recorded))) {
              throw incompleteRewind(previous.session.sessionId);
            }
            return { session: previous.session, ...(prompt !== undefined && previous.run ? { run: previous.run } : {}) };
          }
        }
        const source = idleSource(sessionId, body.expectedLastSeq);
        // Uploaded files belong to the source session. A branch receives
        // history only, so reject before creating an unusable new branch.
        if (body.attachments?.length) {
          throw new ServiceFailure('ATTACHMENT_UNAVAILABLE', '附件仅属于原会话，请先创建分支再重新上传。', 409);
        }
        const { fork } = await forkLocked(source, { sessionId, ...body },
          branch => inheritRewindMode(sessionId, branch.sessionId), receipt);
        const submitted = prompt === undefined ? null : await service.submit({
          sessionId: fork.sessionId, requestId: requestId ?? randomUUID(), text: prompt,
          ...(body.skills ? { skills: body.skills } : {}),
        });
        // A listener may have submitted a separate prompt to the just-published branch.
        // No prior run in a fresh fork can be this operation's own retry.
        if (submitted?.duplicate) throw incompleteRewind(fork.sessionId);
        if (!submitted && body.skills?.length) {
          await locked(fork.sessionId, async () => {
            const ext = await resourcesFor(await session(fork.sessionId));
            stageSkills(fork.sessionId, ext.skills, body.skills)?.();
          });
        }
        if (receipt) {
          try { store.acknowledgeRewind(sessionId, receipt.requestId, fork.sessionId); }
          catch { throw incompleteRewind(fork.sessionId); }
        }
        return { session: fork, ...(submitted ? { run: submitted.run } : {}) };
      }));
    },
    async listWorktrees() {
      ensureOpen();
      return worktrees.statuses();
    },
    async getWorktreeDiff({ id }) {
      ensureOpen();
      return worktrees.diff(id);
    },
    async removeWorktree({ id, force, deleteBranch }) {
      ensureOpen();
      await worktrees.remove(id, {
        ...(force === undefined ? {} : { force }),
        ...(deleteBranch === undefined ? {} : { deleteBranch }),
      });
    },
    async listSessionTasks({ sessionId }) {
      ensureOpen();
      await session(sessionId);
      const ext = resources.get(sessionId);
      return ext === undefined ? [] : ext.tasks.list();
    },
    async readSessionTaskOutput({ sessionId, taskId, mode, offset, limit, stripAnsi: clean }) {
      ensureOpen();
      await session(sessionId);
      const ext = resources.get(sessionId);
      if (ext === undefined || !ext.tasks.has(taskId)) {
        throw new ServiceFailure('TASK_NOT_FOUND', `Background task "${taskId}" does not exist in this session.`, 404);
      }
      if (mode === 'tail') {
        return ext.tasks.readTail(taskId, limit, clean === true);
      }
      const page = ext.tasks.read(taskId, offset ?? 0, limit ?? 65_536);
      return clean ? { ...page, text: stripAnsi(page.text) } : page;
    },
    async sendSessionTaskInput({ sessionId, taskId, text, eof }) {
      ensureOpen();
      await session(sessionId);
      const ext = resources.get(sessionId);
      if (ext === undefined || !ext.tasks.has(taskId)) {
        throw new ServiceFailure('TASK_NOT_FOUND', `Background task "${taskId}" does not exist in this session.`, 404);
      }
      try {
        return await ext.tasks.input(taskId, text, eof ?? false);
      } catch (err) {
        throw new ServiceFailure('TASK_INPUT_FAILED', err instanceof Error ? err.message : 'Failed to write task input.', 409);
      }
    },
    async stopSessionTask({ sessionId, taskId, signal }) {
      ensureOpen();
      await session(sessionId);
      const ext = resources.get(sessionId);
      if (ext === undefined || !ext.tasks.has(taskId)) {
        throw new ServiceFailure('TASK_NOT_FOUND', `Background task "${taskId}" does not exist in this session.`, 404);
      }
      return ext.tasks.stop(taskId, signal ?? 'SIGTERM');
    },
    async startReview(input) {
      const record = await locked(input.sessionId, async () => {
        const { session: source, activeRun } = statusFor(input.sessionId);
        if (activeRun !== null || entries.get(input.sessionId)?.compaction != null) {
          throw new ServiceFailure('SESSION_BUSY', 'Wait for the source session to finish before collecting a review snapshot.', 409);
        }
        const snapshot = await collectReview({ cwd: source.cwd, target: input.target,
          protectedPaths: [resolve(options.dataDir), join(defaultWorkspace, '.env'), ...(options.protectedPaths ?? [])] });
        const sessionId = randomUUID();
        profiles.create(sessionId, { kind: 'review', target: snapshot.target, headCommit: snapshot.headCommit,
          baseCommit: snapshot.baseCommit, files: [...snapshot.files] });
        const review = await service.createSession({ sessionId, cwd: snapshot.repositoryRoot, title: '代码审查 · ' + (source.title ?? '工作区') });
        return { review, text: reviewInstructions(snapshot) };
      });
      const result = await service.submit({ sessionId: record.review.sessionId, requestId: randomUUID(), text: record.text });
      return { session: record.review, run: result.run };
    },
    async cancel({ sessionId, runId, target }) {
      const { stopping } = await locked(sessionId, async () => {
        // Take one snapshot, including for legacy requests with no target. A
        // second lookup after stopping a goal could select someone else's run.
        const { activeRun } = statusFor(sessionId);
        const entry = entries.get(sessionId);
        const compaction = entry?.compaction;
        if ((target?.kind === 'run' && activeRun?.runId !== target.runId)
          || (target?.kind === 'compaction' && compaction?.compactionId !== target.compactionId)) {
          throw new ServiceFailure('SESSION_ACTIVITY_CHANGED', '目标已结束或更换，请核对当前任务后再停止。', 409);
        }
        async function stopGoal() {
          if (runId !== undefined) return; // Driver callback for its own run.
          const goal = goals.getOpen(sessionId);
          if (goal !== null) await goalDriver.stop({ sessionId, goalId: goal.goalId });
        }
        async function stopActivity() {
          if (runId !== undefined && activeRun?.runId !== runId) return;
          if (target?.kind !== 'compaction' && activeRun !== null) {
            if (entry === undefined) throw new ServiceFailure('RUN_NOT_OWNED', 'Run needs recovery after restart.', 409);
            await entry.runtime.cancel(activeRun.runId);
          } else if (entry && compaction) {
            await entry.runtime.cancelCompaction(compaction.compactionId);
          }
        }
        // Disarm first and request cancellation even on a goal write failure.
        // The driver may re-enter this lock, so only wait after releasing it.
        return { stopping: Promise.allSettled([stopGoal(), stopActivity()]) };
      });
      for (const result of await stopping) {
        if (result.status === 'rejected') throw result.reason;
      }
    },
    async approve({ approvalId, ...raw }) {
      ensureOpen();
      const input = ApprovalResolutionBodySchema.parse(raw);
      const approval = (await store.listPendingApprovals()).find(item => item.approvalId === approvalId);
      if (approval === undefined) throw new ServiceFailure('APPROVAL_NOT_FOUND', 'Approval is no longer pending.', 409);
      const entry = entries.get(approval.sessionId);
      if (entry === undefined) throw new ServiceFailure('APPROVAL_NOT_OWNED', 'Approval expired after restart.', 409);
      // Validate the complete rule before consuming the pending approval. Only
      // the winning decision may publish it, after the runtime's policy recheck.
      const scope = input.decision === 'approve_session' || input.decision === 'approve_rule'
        ? getApprovalRuleScope(approval.toolName, approval.input) : null;
      if (scope?.kind === 'unsupported') {
        throw new ServiceFailure('APPROVAL_SCOPE_UNAVAILABLE', '此调用无法生成明确的允许规则，请选择允许一次或拒绝。', 400);
      }
      const rule = scope !== null
        ? UpdateSessionPermissionBodySchema.shape.addRule.unwrap().parse({
          effect: 'allow',
          tool: approval.toolName,
          pattern: input.rulePattern ?? ('pattern' in scope ? scope.pattern : undefined),
          scope: input.decision === 'approve_rule' ? 'persistent' : 'session',
        })
        : null;
      checkEvidenceReview(entry.reviews, approval, input);
      diagnostics?.record({ sessionId: approval.sessionId, runId: approval.runId }, 'control.changed', e => ({
        control: 'approval', stage: 'submitted', action: input.decision,
        approval: e.ref(approvalId), call: e.ref(approval.toolCallId), ruleRequested: rule !== null,
      }));
      await entry.runtime.resolveApproval({
        approvalId,
        decision: input.decision === 'deny' ? 'deny' : 'approve',
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      }, rule === null ? undefined : () => {
        permissions.addRule(approval.sessionId, rule);
        diagnostics?.record({ sessionId: approval.sessionId, runId: approval.runId }, 'control.changed', e => ({
          control: 'approval', stage: 'granted', action: input.decision,
          approval: e.ref(approvalId), call: e.ref(approval.toolCallId), ruleGranted: true,
        }));
      });
    },
    async compact(input) {
      return admitted(() => locked(input.sessionId, async () => {
        const prior = store.manualCompactionId(input.sessionId, input.requestId);
        if (prior !== null) return { compactionId: prior, duplicate: true as const };
        const entry = await runtimeFor(input.sessionId);
        const handle = await entry.runtime.compact(input);
        if (handle.duplicate) return { compactionId: handle.compactionId, duplicate: true as const };
        entry.compaction = handle;
        void handle.done.finally(() => {
          if (entry.compaction === handle) entry.compaction = null;
        }).catch(() => {});
        return { compactionId: handle.compactionId };
      }));
    },
    subscribe(listener) {
      ensureOpen(); listeners.add(listener); return () => { listeners.delete(listener); };
    },
    async close() {
      if (closed) return;
      closed = true;
      // No new submit is admitted after closed=true. Disarming first fences
      // late terminal events; Runtime.close below owns the actual cancellation.
      await goalDriver.dispose();
      goalHost.dispose();
      await Promise.all([...locks.values()]);
      const closedRuntimes = await Promise.allSettled([...entries.values()].map(async entry => {
        try { await entry.runtime.close(); }
        finally { entry.unsubscribe(); }
      }));
      const closedResources = await Promise.allSettled([...resources.values()].map(extension => extension.close()));
      const activeSessions = await store.listSessions({ limit: 1000 }).catch(() => []);
      await Promise.allSettled(activeSessions
        .filter(s => entries.has(s.sessionId) || resources.has(s.sessionId))
        .map(s => hooks.fireSessionEnd({ sessionId: s.sessionId, cwd: s.cwd })));
      const closedCapabilities = await Promise.allSettled([mcp.close(), browsers.closeAll(), desktops.close(), memory.close(), hooks.close()]);
      for (const id of entries.keys()) noteBoundary(id, 'closed');
      try {
        if (diagnostics && options.localRecording) await finishRecording(options.localRecording, store, traces);
      } catch { /* A failed private report cannot veto normal shutdown. */ }
      finally { traces.close(); }
      files.close();
      checkpoints.close();
      questions.close();
      entries.clear(); resources.clear(); listeners.clear(); localSources.clear();
      goals.close();
      if ([...closedRuntimes, ...closedResources, ...closedCapabilities].some(result => result.status === 'rejected')) {
        throw new ServiceFailure('RESOURCE_CLOSE_FAILED', 'One or more session resources could not be closed.', 500);
      }
    },
  };
  const goalHost = createServiceGoalHost(service);
  goalDriver = new GoalDriver({ store: goals, host: goalHost });
  if (diagnostics) {
    goals.subscribe(goal => diagnostics.record({ sessionId: goal.sessionId }, 'control.changed', e => ({
      control: 'goal', goal: e.ref(goal.goalId), status: goal.status, revision: goal.revision,
      objective: e.text('user', goal.objective), source: e.ref(goal.sourceRequest),
      used: goal.roundsUsed, limit: goal.maxRounds, remaining: Math.max(0, goal.maxRounds - goal.roundsUsed),
      blockers: goal.blockers.length, evidence: goal.evidence.length, progress: goal.progress.length,
      completed: goal.completionSummary !== null,
    })));
    goalDriver.subscribe(event => diagnostics.record({
      sessionId: event.sessionId, runId: 'runId' in event ? event.runId : null,
    }, 'control.changed', e => ({
      control: 'goal_driver', action: event.type, goal: e.ref(event.goalId), at: event.at,
      ...('round' in event ? { round: event.round } : {}),
      ...(event.type === 'continuation-submitted'
        ? { basisRevision: event.basisRevision, revisionInPrompt: event.revisionInPrompt } : {}),
      ...('status' in event ? { status: event.status } : {}),
      ...(event.type === 'retry-scheduled'
        ? { reason: event.reason, attempt: event.attempt, delayMs: event.delayMs } : {}),
      ...(event.type === 'budget-exhausted' ? { used: event.roundsUsed, limit: event.maxRounds } : {}),
      ...(event.type === 'driver-error' ? { error: e.text('error', event.message) } : {}),
    })));
    questions.subscribe(event => diagnostics.record({
      sessionId: event.prompt.sessionId, runId: event.prompt.runId,
    }, 'control.changed', e => ({
      control: 'question', stage: event.kind, question: e.ref(event.prompt.questionId),
      call: e.ref(event.prompt.toolCallId), count: event.prompt.questions.length,
      ...(event.kind !== 'asked' ? { answers: event.answers, filled: event.filled,
        unmatched: event.unmatched, duplicate: event.duplicate } : {}),
      ...(event.kind === 'resolved' ? { action: event.action, waitMs: event.waitMs } : {}),
      ...(event.kind === 'rejected' ? { reason: event.reason } : {}),
    })));
  }
  return service;
}

/** A session opened inside a repository still inherits that repository's rules. */
function projectRoot(cwd: string): string {
  let directory = cwd;
  for (;;) {
    if (existsSync(join(directory, '.git'))) return directory;
    const parent = dirname(directory);
    if (parent === directory) return cwd;
    directory = parent;
  }
}

function workspacePath(path: string): string {
  try {
    const canonical = realpathSync(path);
    if (statSync(canonical).isDirectory()) return canonical;
  } catch { /* Return a stable public validation error. */ }
  throw new ServiceFailure('WORKSPACE_INVALID', 'Choose an existing workspace directory.', 400);
}
