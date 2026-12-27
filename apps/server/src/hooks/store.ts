import { observe, type DiagnosticPort } from '@helmharness/runtime';
import type { HookCommandResult } from './executor.ts';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import {
  HooksConfigSchema,
  ProjectHooksFileSchema,
  type DiscoveredProjectHooks,
  type HookExecutionRecord,
  type HooksConfig,
  type HookRule,
} from './types.ts';

const CONFIG_FILE = 'hooks-config.json';
const LOG_DB_FILE = 'hooks.sqlite';
const MAX_LOGS = 2000;

export function defaultHooksConfig(): HooksConfig {
  return {
    version: 1,
    enabled: true,
    userRules: [],
    trustedProjects: {},
  };
}

export function writeJsonAtomic0600(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = filePath + '.tmp.' + randomUUID();
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, encoding: 'utf8' });
  try { chmodSync(tmp, 0o600); } catch { /* best-effort on non-posix */ }
  renameSync(tmp, filePath);
}

export function findProjectRoot(cwd: string): string {
  let dir: string;
  try { dir = realpathSync(cwd); } catch { dir = cwd; }
  const start = dir;
  for (;;) {
    if (existsSync(join(dir, '.git')) || existsSync(join(dir, '.helmharness', 'hooks.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

export class HooksStore {
  readonly #configPath: string;
  readonly #db: Database.Database;
  readonly #diagnostics: DiagnosticPort | undefined;
  #config: HooksConfig;

  constructor(dataDir: string, initialConfig?: Partial<HooksConfig>, diagnostics?: DiagnosticPort) {
    this.#diagnostics = diagnostics;
    mkdirSync(dataDir, { recursive: true });
    this.#configPath = join(dataDir, CONFIG_FILE);
    this.#config = this.#loadConfig(initialConfig);

    const dbPath = join(dataDir, LOG_DB_FILE);
    this.#db = new Database(dbPath);
    try { chmodSync(dbPath, 0o600); } catch { /* ignore */ }
    this.#db.pragma('journal_mode = WAL');
    this.#db.pragma('synchronous = FULL');
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS hook_logs (
        execution_id TEXT PRIMARY KEY,
        hook_id TEXT NOT NULL,
        event TEXT NOT NULL,
        source TEXT NOT NULL,
        mode TEXT NOT NULL,
        session_id TEXT NOT NULL,
        run_id TEXT,
        tool_name TEXT,
        tool_call_id TEXT,
        started_at INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        blocked INTEGER NOT NULL,
        reason TEXT,
        added_context_chars INTEGER NOT NULL,
        stdout_preview TEXT NOT NULL,
        stderr_preview TEXT NOT NULL,
        error_message TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_hook_logs_session ON hook_logs(session_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_hook_logs_started ON hook_logs(started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_hook_logs_run ON hook_logs(session_id,run_id,started_at DESC);
    `);
  }

  #loadConfig(initialConfig?: Partial<HooksConfig>): HooksConfig {
    if (existsSync(this.#configPath)) {
      const raw = readFileSync(this.#configPath, 'utf8');
      return HooksConfigSchema.parse(JSON.parse(raw));
    }
    return HooksConfigSchema.parse({ ...defaultHooksConfig(), ...initialConfig });
  }

  getConfig(): HooksConfig {
    return this.#config;
  }

  updateConfig(patch: { readonly enabled?: boolean; readonly userRules?: readonly HookRule[] }): HooksConfig {
    const next = HooksConfigSchema.parse({
      ...this.#config,
      ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
      ...(patch.userRules === undefined ? {} : { userRules: [...patch.userRules] }),
    });
    writeJsonAtomic0600(this.#configPath, next);
    this.#config = next;
    return next;
  }

  setProjectTrust(projectRoot: string, fingerprint: string, trusted: boolean, now = Date.now()): HooksConfig {
    const trustedProjects = { ...this.#config.trustedProjects };
    if (trusted) {
      trustedProjects[projectRoot] = { projectRoot, fingerprint, trustedAt: now };
    } else {
      delete trustedProjects[projectRoot];
    }
    const next = HooksConfigSchema.parse({ ...this.#config, trustedProjects });
    writeJsonAtomic0600(this.#configPath, next);
    this.#config = next;
    return next;
  }

  discoverProjectHooks(cwd: string): DiscoveredProjectHooks {
    const projectRoot = findProjectRoot(cwd);
    const configPath = join(projectRoot, '.helmharness', 'hooks.json');
    if (!existsSync(configPath)) {
      return {
        projectRoot,
        configPath,
        exists: false,
        valid: true,
        parseError: null,
        fingerprint: null,
        trusted: false,
        rules: [],
      };
    }
    const raw = readFileSync(configPath, 'utf8');
    const fingerprint = createHash('sha256').update(raw, 'utf8').digest('hex');
    const trustRecord = this.#config.trustedProjects[projectRoot];
    const trusted = trustRecord !== undefined && trustRecord.fingerprint === fingerprint;
    try {
      const parsed = ProjectHooksFileSchema.parse(JSON.parse(raw));
      return {
        projectRoot,
        configPath,
        exists: true,
        valid: true,
        parseError: null,
        fingerprint,
        trusted,
        rules: parsed.hooks,
      };
    } catch (error) {
      return {
        projectRoot,
        configPath,
        exists: true,
        valid: false,
        parseError: error instanceof Error ? error.message : String(error),
        fingerprint,
        trusted: false,
        rules: [],
      };
    }
  }

  recordLog(entry: HookExecutionRecord, result?: HookCommandResult): void {
    let stored = false;
    try {
      this.#insert(entry);
      stored = true;
    } finally {
      observe(this.#diagnostics, { sessionId: entry.sessionId, runId: entry.runId }, 'hook.finished', e => ({
        hook: e.ref(entry.hookId), execution: e.ref(entry.executionId), event: entry.event,
        call: entry.toolCallId ? e.ref(entry.toolCallId) : null, tool: entry.toolName ? e.tool(entry.toolName) : null,
        source: entry.source, mode: entry.mode, startedAt: entry.startedAt, durationMs: entry.durationMs,
        outcome: entry.outcome, blocked: entry.blocked, addedContextChars: entry.addedContextChars, stored,
        ...(result ? { requestedBlock: result.blocked, requestedPermission: result.permissionDecision,
          proposedChange: result.updatedInput !== null, errorClass: result.errorClass ?? null } : {}),
        reason: entry.reason ? e.text('error', entry.reason) : null, hasError: !!entry.errorMessage,
      }));
    }
  }

  #insert(entry: HookExecutionRecord): void {
    this.#db.prepare(`
      INSERT INTO hook_logs (
        execution_id, hook_id, event, source, mode, session_id, run_id, tool_name, tool_call_id,
        started_at, duration_ms, outcome, blocked, reason, added_context_chars,
        stdout_preview, stderr_preview, error_message
      ) VALUES (
        @executionId, @hookId, @event, @source, @mode, @sessionId, @runId, @toolName, @toolCallId,
        @startedAt, @durationMs, @outcome, @blocked, @reason, @addedContextChars,
        @stdoutPreview, @stderrPreview, @errorMessage
      )
    `).run({
      ...entry,
      blocked: entry.blocked ? 1 : 0,
    });

    // Keep table bounded
    this.#db.prepare(`
      DELETE FROM hook_logs WHERE execution_id IN (
        SELECT execution_id FROM hook_logs ORDER BY started_at DESC LIMIT -1 OFFSET ?
      )
    `).run(MAX_LOGS);
  }

  listLogs(filter?: { readonly sessionId?: string; readonly runId?: string; readonly limit?: number }): HookExecutionRecord[] {
    const limit = Math.min(Math.max(filter?.limit ?? 100, 1), 500);
    let sql = 'SELECT * FROM hook_logs';
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter?.sessionId !== undefined) {
      where.push('session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter?.runId !== undefined) {
      where.push('run_id = ?');
      params.push(filter.runId);
    }
    if (where.length > 0) sql += ' WHERE ' + where.join(' AND ');
    sql += ' ORDER BY started_at DESC LIMIT ?';
    params.push(limit);

    const rows = this.#db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map(row => ({
      executionId: String(row['execution_id']),
      hookId: String(row['hook_id']),
      event: String(row['event']) as HookExecutionRecord['event'],
      source: (row['source'] === 'project' ? 'project' : 'user'),
      mode: (row['mode'] === 'async' ? 'async' : 'sync'),
      sessionId: String(row['session_id']),
      runId: row['run_id'] === null ? null : String(row['run_id']),
      toolName: row['tool_name'] === null ? null : String(row['tool_name']),
      toolCallId: row['tool_call_id'] === null ? null : String(row['tool_call_id']),
      startedAt: Number(row['started_at']),
      durationMs: Number(row['duration_ms']),
      outcome: String(row['outcome']) as HookExecutionRecord['outcome'],
      blocked: Number(row['blocked']) === 1,
      reason: row['reason'] === null ? null : String(row['reason']),
      addedContextChars: Number(row['added_context_chars']),
      stdoutPreview: String(row['stdout_preview']),
      stderrPreview: String(row['stderr_preview']),
      errorMessage: row['error_message'] === null ? null : String(row['error_message']),
    }));
  }

  close(): void {
    this.#db.close();
  }
}
