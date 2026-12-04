import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { basename } from 'node:path';
import {
  CancellationTokenSource,
  ConfigurationRequest,
  createProtocolConnection,
  DidChangeTextDocumentNotification,
  DidCloseTextDocumentNotification,
  DefinitionRequest,
  DidOpenTextDocumentNotification,
  ExitNotification,
  HoverRequest,
  ImplementationRequest,
  ReferencesRequest,
  InitializeRequest,
  InitializedNotification,
  RegistrationRequest,
  ShutdownRequest,
  ShowMessageRequest,
  StreamMessageReader,
  StreamMessageWriter,
  UnregistrationRequest,
  WorkDoneProgressCreateRequest,
  WorkspaceFoldersRequest,
  type InitializeParams,
  type InitializeResult,
  type Logger,
  type ProtocolConnection,
  type ServerCapabilities,
} from 'vscode-languageserver-protocol/node';
import { abortError, LspTimeoutError, messageOf } from './errors.ts';
import { pathToFileUri } from './language.ts';
import type { LspServerDefinition, LspServerState } from './types.ts';

const NOOP_LOGGER: Logger = { error() {}, warn() {}, info() {}, log() {} };
const MAX_STDERR_CHARS = 8_192;

interface OpenDocument {
  readonly version: number;
  readonly text: string;
}

export interface LspClientOptions {
  readonly server: LspServerDefinition;
  readonly root: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly requestTimeoutMs: number;
  readonly initializeTimeoutMs: number;
  readonly shutdownTimeoutMs: number;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function providerKey(name: string): boolean {
  return name === 'HELMHARNESS_API_KEY'
    || /_API_KEY$/i.test(name)
    || /_AUTH_TOKEN$/i.test(name);
}

function childEnvironment(base: NodeJS.ProcessEnv, extra: Readonly<Record<string, string>> | undefined): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...base };
  for (const name of Object.keys(environment)) {
    if (providerKey(name)) delete environment[name];
  }
  for (const [name, value] of Object.entries(extra ?? {})) environment[name] = value;
  return environment;
}

interface SimplePosition { readonly line: number; readonly character: number }
interface SimpleRange { readonly start: SimplePosition; readonly end: SimplePosition }
interface SimpleLocation { readonly uri: string; readonly range: SimpleRange }

function isSimplePosition(value: unknown): value is SimplePosition {
  if (typeof value !== 'object' || value === null) return false;
  const line = Reflect.get(value, 'line');
  const character = Reflect.get(value, 'character');
  return typeof line === 'number' && typeof character === 'number';
}

function isSimpleRange(value: unknown): value is SimpleRange {
  if (typeof value !== 'object' || value === null) return false;
  return isSimplePosition(Reflect.get(value, 'start')) && isSimplePosition(Reflect.get(value, 'end'));
}

function simpleLocations(response: unknown): readonly SimpleLocation[] {
  if (response === null || response === undefined) return [];
  const items = Array.isArray(response) ? response : [response];
  const locations: SimpleLocation[] = [];
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue;
    const uri = Reflect.get(item, 'uri');
    const range = Reflect.get(item, 'range');
    if (typeof uri === 'string' && isSimpleRange(range)) {
      locations.push({ uri, range });
      continue;
    }
    const targetUri = Reflect.get(item, 'targetUri');
    const selection = Reflect.get(item, 'targetSelectionRange');
    const target = Reflect.get(item, 'targetRange');
    if (typeof targetUri === 'string') {
      if (isSimpleRange(selection)) locations.push({ uri: targetUri, range: selection });
      else if (isSimpleRange(target)) locations.push({ uri: targetUri, range: target });
    }
  }
  return locations;
}

function sameLocation(left: SimpleLocation, right: SimpleLocation): boolean {
  return left.uri === right.uri
    && left.range.start.line === right.range.start.line
    && left.range.start.character === right.range.start.character
    && left.range.end.line === right.range.end.line
    && left.range.end.character === right.range.end.character;
}

/**
 * One stdio LSP connection to one fixed server process. The protocol frames
 * and request cancellation come from the official vscode-languageserver
 * libraries; this class owns process lifetime and document synchronisation.
 */
export class LspClient {
  readonly server: LspServerDefinition;
  readonly root: string;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #requestTimeoutMs: number;
  readonly #initializeTimeoutMs: number;
  readonly #shutdownTimeoutMs: number;
  #state: LspServerState = 'connecting';
  #child: ChildProcessWithoutNullStreams | null = null;
  #connection: ProtocolConnection | null = null;
  #exitPromise: Promise<void> | null = null;
  #stderr = '';
  #failure: string | null = null;
  #closing = false;
  #documents = new Map<string, OpenDocument>();
  #capabilities: ServerCapabilities | null = null;
  #syncQueue: Promise<void> = Promise.resolve();
  #controls = new Set<(error: Error) => void>();

  constructor(options: LspClientOptions) {
    this.server = options.server;
    this.root = options.root;
    this.#environment = options.environment;
    this.#requestTimeoutMs = options.requestTimeoutMs;
    this.#initializeTimeoutMs = options.initializeTimeoutMs;
    this.#shutdownTimeoutMs = options.shutdownTimeoutMs;
  }

  get state(): LspServerState { return this.#state; }
  get usable(): boolean { return this.#state === 'ready'; }
  get pid(): number | null { return this.#child?.pid ?? null; }
  get failure(): string | null { return this.#failure; }

  supports(kind: 'definition' | 'references' | 'implementation' | 'hover'): boolean {
    const capabilities = this.#capabilities;
    if (capabilities === null) return false;
    switch (kind) {
      case 'definition': return capabilities.definitionProvider != null && capabilities.definitionProvider !== false;
      case 'references': return capabilities.referencesProvider != null && capabilities.referencesProvider !== false;
      case 'implementation': return capabilities.implementationProvider != null && capabilities.implementationProvider !== false;
      case 'hover': return capabilities.hoverProvider != null && capabilities.hoverProvider !== false;
    }
  }

  async start(): Promise<void> {
    if (this.#state === 'ready') return;
    if (this.#state !== 'connecting') {
      throw new Error('Language server ' + this.server.id + ' cannot restart from state ' + this.#state + '.');
    }
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.server.command, [...this.server.args], {
        cwd: this.root,
        env: childEnvironment(this.#environment, this.server.env),
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
    } catch (error) {
      this.#state = 'failed';
      this.#failure = 'Language server ' + this.server.id + ' could not start: ' + messageOf(error);
      throw new Error(this.#failure);
    }
    this.#child = child;
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.#stderr = (this.#stderr + chunk).slice(-MAX_STDERR_CHARS);
    });
    const spawned = new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', reject);
    });
    const exited = new Promise<void>(resolve => {
      child.once('exit', (code, signal) => {
        this.#onExit(code, signal);
        resolve();
      });
    });
    this.#exitPromise = exited;
    const connection = createProtocolConnection(
      new StreamMessageReader(child.stdout),
      new StreamMessageWriter(child.stdin),
      NOOP_LOGGER,
    );
    this.#connection = connection;
    this.#registerHandlers(connection);
    connection.listen();
    try {
      await this.#withTimeout(spawned, this.#initializeTimeoutMs, 'startup');
      const workspaceFolder = { uri: pathToFileUri(this.root), name: basename(this.root) };
      const params: InitializeParams = {
        processId: process.pid,
        clientInfo: { name: 'helmharness-lsp', version: '0.2.0' },
        rootUri: workspaceFolder.uri,
        workspaceFolders: [workspaceFolder],
        capabilities: {
          workspace: { workspaceFolders: true, configuration: false },
          textDocument: {
            synchronization: { dynamicRegistration: false, willSave: false, didSave: false },
            definition: { linkSupport: true },
            references: {},
            implementation: { linkSupport: true },
            hover: { contentFormat: ['markdown', 'plaintext'] },
          },
          window: { workDoneProgress: false },
          general: { positionEncodings: ['utf-16'] },
        },
        trace: 'off',
      };
      if (this.server.initializationOptions !== undefined) {
        params.initializationOptions = this.server.initializationOptions;
      }
      const result = await this.#request<InitializeResult>(
        InitializeRequest.type, params, null, this.#initializeTimeoutMs, 'initialize',
      );
      await connection.sendNotification(InitializedNotification.type, {});
      if (this.#state !== 'connecting') {
        throw new Error('Language server exited during initialization.');
      }
      if (result.capabilities === undefined) {
        throw new Error('Language server returned no capabilities.');
      }
      this.#capabilities = result.capabilities;
      this.#state = 'ready';
    } catch (error) {
      this.#state = 'failed';
      if (this.#failure === null) this.#failure = messageOf(error);
      await this.#terminateAfterFailure();
      throw error;
    }
  }

  #registerHandlers(connection: ProtocolConnection): void {
    const workspaceFolder = { uri: pathToFileUri(this.root), name: basename(this.root) };
    connection.onRequest(ConfigurationRequest.type, params => params.items.map(() => null));
    connection.onRequest(WorkspaceFoldersRequest.type, () => [workspaceFolder]);
    connection.onRequest(WorkDoneProgressCreateRequest.type, () => undefined);
    connection.onRequest(ShowMessageRequest.type, () => null);
    connection.onRequest(RegistrationRequest.type, () => undefined);
    connection.onRequest(UnregistrationRequest.type, () => undefined);
  }

  #onExit(code: number | null, signal: NodeJS.Signals | null): void {
    const unexpected = !this.#closing;
    if (this.#state === 'connecting' || this.#state === 'ready') {
      this.#state = unexpected ? 'exited' : 'closed';
    }
    if (unexpected) {
      const how = code !== null ? ' with code ' + code : signal !== null ? ' via ' + signal : '';
      this.#failure = 'Language server ' + this.server.id + how +
        (this.#stderr.trim() === '' ? '.' : ': ' + this.#stderr.trim());
    }
    const connection = this.#connection;
    if (connection !== null) {
      try { connection.dispose(); } catch { /* already closed */ }
    }
    this.#rejectPending(new Error(this.#failure ?? 'Language server connection closed.'));
  }

  #rejectPending(error: Error): void {
    for (const reject of [...this.#controls]) {
      try { reject(error); } catch { /* request already settled */ }
    }
    this.#controls.clear();
  }

  async #withTimeout<T>(promise: Promise<T>, timeoutMs: number, phase: string): Promise<T> {
    let timer: NodeJS.Timeout | null = null;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new LspTimeoutError(this.server.id, this.root, timeoutMs, phase));
      }, timeoutMs);
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async #request<R>(
    type: unknown,
    params: unknown,
    signal: AbortSignal | null,
    timeoutMs: number,
    phase: string,
  ): Promise<R> {
    const connection = this.#connection;
    if (connection === null) throw new Error('Language server ' + this.server.id + ' is not connected.');
    if (signal?.aborted) throw abortError();
    const source = new CancellationTokenSource();
    let rejectControl: ((error: Error) => void) | null = null;
    const control = new Promise<never>((_, reject) => { rejectControl = reject; });
    const settle = (error: Error): void => {
      try { rejectControl?.(error); } catch { /* already settled */ }
    };
    const onAbort = (): void => {
      source.cancel();
      settle(abortError());
    };
    const timer = setTimeout(() => {
      source.cancel();
      settle(new LspTimeoutError(this.server.id, this.root, timeoutMs, phase));
    }, timeoutMs);
    this.#controls.add(settle);
    signal?.addEventListener('abort', onAbort, { once: true });
    const request = (connection.sendRequest as
      (type: unknown, params: unknown, token: unknown) => Promise<R>)(
      type, params, source.token,
    );
    void request.catch(() => { /* the raced control path owns the failure */ });
    try {
      return await Promise.race([request, control]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      this.#controls.delete(settle);
      source.dispose();
    }
  }

  #queue(task: () => Promise<void>): Promise<void> {
    const run = this.#syncQueue.then(task, task);
    this.#syncQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  hasDocument(path: string): boolean {
    return this.#documents.has(pathToFileUri(path));
  }

  async openDocument(path: string, languageId: string, text: string): Promise<string> {
    const uri = pathToFileUri(path);
    await this.#queue(async () => {
      const connection = this.#connection;
      if (connection === null) throw new Error('Language server ' + this.server.id + ' is not connected.');
      const existing = this.#documents.get(uri);
      if (existing === undefined) {
        await connection.sendNotification(DidOpenTextDocumentNotification.type, {
          textDocument: { uri, languageId, version: 1, text },
        });
        this.#documents.set(uri, { version: 1, text });
        return;
      }
      if (existing.text === text) return;
      const version = existing.version + 1;
      await connection.sendNotification(DidChangeTextDocumentNotification.type, {
        textDocument: { uri, version },
        contentChanges: [{ text }],
      });
      this.#documents.set(uri, { version, text });
    });
    return uri;
  }

  async requestDefinition(
    path: string, languageId: string, text: string,
    line: number, character: number, signal: AbortSignal,
  ): Promise<unknown> {
    const uri = await this.openDocument(path, languageId, text);
    const response = await this.#request<unknown>(DefinitionRequest.type, {
      textDocument: { uri }, position: { line, character },
    }, signal, this.#requestTimeoutMs, 'definition');
    return this.#followSourceDefinition(uri, response, signal);
  }

  /**
   * TypeScript reports an imported alias' import statement before its source
   * declaration. One additional definition request at that import position
   * asks the same server for the source definition; unrelated local results
   * (where the second lookup returns itself) are kept unchanged.
   */
  async #followSourceDefinition(originUri: string, response: unknown, signal: AbortSignal): Promise<unknown> {
    const locations = simpleLocations(response);
    if (locations.length === 0) return response;
    const output: SimpleLocation[] = [];
    let changed = false;
    for (const location of locations) {
      if (location.uri !== originUri) {
        output.push(location);
        continue;
      }
      const followed = await this.#request<unknown>(DefinitionRequest.type, {
        textDocument: { uri: location.uri },
        position: location.range.start,
      }, signal, this.#requestTimeoutMs, 'definition');
      const next = simpleLocations(followed)[0];
      if (next === undefined || sameLocation(next, location)) {
        output.push(location);
      } else {
        output.push(next);
        changed = true;
      }
    }
    return changed ? output : response;
  }

  async requestReferences(
    path: string, languageId: string, text: string,
    line: number, character: number, includeDeclaration: boolean, signal: AbortSignal,
  ): Promise<unknown> {
    const uri = await this.openDocument(path, languageId, text);
    return this.#request(ReferencesRequest.type, {
      textDocument: { uri }, position: { line, character }, context: { includeDeclaration },
    }, signal, this.#requestTimeoutMs, 'references');
  }

  async requestImplementation(
    path: string, languageId: string, text: string,
    line: number, character: number, signal: AbortSignal,
  ): Promise<unknown> {
    const uri = await this.openDocument(path, languageId, text);
    return this.#request(ImplementationRequest.type, {
      textDocument: { uri }, position: { line, character },
    }, signal, this.#requestTimeoutMs, 'implementation');
  }

  async requestHover(
    path: string, languageId: string, text: string,
    line: number, character: number, signal: AbortSignal,
  ): Promise<unknown> {
    const uri = await this.openDocument(path, languageId, text);
    return this.#request(HoverRequest.type, {
      textDocument: { uri }, position: { line, character },
    }, signal, this.#requestTimeoutMs, 'hover');
  }

  async close(): Promise<void> {
    if (this.#state === 'closed') return;
    this.#closing = true;
    const connection = this.#connection;
    const child = this.#child;
    if (connection !== null && this.#state === 'ready') {
      for (const uri of [...this.#documents.keys()]) {
        try {
          await connection.sendNotification(DidCloseTextDocumentNotification.type, {
            textDocument: { uri },
          });
        } catch { /* best effort before shutdown */ }
      }
      try {
        await this.#request(ShutdownRequest.type, undefined, null, this.#shutdownTimeoutMs, 'shutdown');
      } catch { /* exit is still attempted */ }
      try { await connection.sendNotification(ExitNotification.type); } catch { /* process may be gone */ }
    }
    if (child !== null) {
      const exited = this.#exitPromise ?? Promise.resolve();
      await Promise.race([exited, delay(500)]);
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGTERM'); } catch { /* already gone */ }
        await Promise.race([exited, delay(500)]);
      }
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
    }
    if (connection !== null) {
      try { connection.dispose(); } catch { /* already disposed */ }
    }
    this.#documents.clear();
    this.#state = 'closed';
    this.#rejectPending(new Error('Language server closed.'));
  }

  async #terminateAfterFailure(): Promise<void> {
    const child = this.#child;
    const connection = this.#connection;
    if (connection !== null) {
      try { connection.dispose(); } catch { /* already disposed */ }
    }
    if (child !== null && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      const exited = this.#exitPromise ?? Promise.resolve();
      await Promise.race([exited, delay(300)]);
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }
    }
  }
}
