import type { JsonValue } from '@helmharness/runtime';

/**
 * One language-server executable the registry may start.
 *
 * `command` and `args` are trusted, explicitly supplied configuration. The
 * registry never derives this from files inside the workspace: a repository
 * cannot turn a source file, package.json or .lsp.json into an arbitrary
 * process launch.
 */
export interface LspServerDefinition {
  /** Stable identifier used in status and error messages. */
  readonly id: string;
  /** Fixed executable name or absolute path. Resolved through PATH only. */
  readonly command: string;
  /** Fixed argument list; no shell interpolation is used. */
  readonly args: readonly string[];
  /** Package version for fixed built-in servers; omitted for trusted custom servers. */
  readonly version?: string;
  /** Compiler/toolchain version fixed by the built-in definition, when known. */
  readonly compilerVersion?: string;
  /** LSP language ids this server handles (for example `typescript`). */
  readonly languageIds: readonly string[];
  /** File names that mark a project root; nearest match wins. Empty means workspace root. */
  readonly rootMarkers: readonly string[];
  /** Passed verbatim as LSP `initializationOptions`. */
  readonly initializationOptions?: JsonValue;
  /** Extra environment variables for this explicitly configured server. */
  readonly env?: Readonly<Record<string, string>>;
}

export type LspServerState = 'connecting' | 'ready' | 'exited' | 'failed' | 'closed';

export interface LspServerStatus {
  readonly serverId: string;
  /** Fixed server package version, when known. */
  readonly version: string | null;
  /** Compiler/toolchain version fixed by the built-in definition, when known. */
  readonly compilerVersion: string | null;
  /** Absolute project root the server was started for. */
  readonly root: string;
  readonly state: LspServerState;
  readonly pid: number | null;
  /** Number of starts after the first for this (server, root) pair. */
  readonly restarts: number;
  /** Last concrete failure, if any. */
  readonly error: string | null;
}

export interface LspConnectInput {
  /** Connect the server for this language id (for example `python`). */
  readonly language?: string;
  /** Workspace-relative or absolute file used for language and project-root detection. */
  readonly path?: string;
}

export interface LspToolRegistryOptions {
  /** Session workspace; every query path and every read snippet stays inside it. */
  readonly workspace: string;
  /** Service data, credential files and other paths whose content may never be read. */
  readonly protectedPaths?: readonly string[];
  /** Replaces the built-in fixed server list. Only pass trusted definitions. */
  readonly servers?: readonly LspServerDefinition[];
  /** Appends trusted definitions to the built-in list. */
  readonly additionalServers?: readonly LspServerDefinition[];
  /** Per-request budget for definition/references/implementation/hover. */
  readonly requestTimeoutMs?: number;
  /** Budget for the LSP initialize handshake. */
  readonly initializeTimeoutMs?: number;
  /** Budget for a graceful shutdown. */
  readonly shutdownTimeoutMs?: number;
  /** Maximum bytes read from a source file or snippet. */
  readonly maxFileBytes?: number;
  /** Maximum locations returned in one result. */
  readonly maxResults?: number;
  /** Maximum hover text characters. */
  readonly maxHoverChars?: number;
  /** Restarts allowed after an unexpected server exit. */
  readonly maxRestarts?: number;
  /** Parent environment for language server processes; defaults to process.env. */
  readonly environment?: NodeJS.ProcessEnv;
}