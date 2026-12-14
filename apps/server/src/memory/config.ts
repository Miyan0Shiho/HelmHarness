import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { DEFAULT_MEMORY_CONFIG, MemoryError, type MemoryConfig } from './types.ts';

const MEMORY_CONFIG_FILE = 'memory-config.json';

const MemoryConfigSchema = z.object({
  enabled: z.boolean(),
  generate: z.boolean(),
  use: z.boolean(),
  maxSessionsPerRun: z.number().int().min(1).max(32),
  maxSessionAgeDays: z.number().int().min(1).max(365),
  minSessionIdleHours: z.number().min(0).max(168),
  maxSummariesForConsolidation: z.number().int().min(1).max(512),
  maxUnusedDays: z.number().int().min(1).max(365),
  concurrency: z.number().int().min(1).max(16),
  leaseSeconds: z.number().int().min(10).max(86_400),
  retryDelaySeconds: z.number().int().min(10).max(86_400),
  maxRolloutBytes: z.number().int().min(4_000).max(1_000_000),
  maxSummaryBytes: z.number().int().min(1_000).max(50_000),
  maxSearchResults: z.number().int().min(1).max(20),
}).strict();

const SavedMemoryConfigSchema = z.object({
  version: z.literal(1),
  config: MemoryConfigSchema,
}).strict();

export const MemoryConfigPatchSchema = MemoryConfigSchema.partial().strict();
export type MemoryConfigPatch = z.infer<typeof MemoryConfigPatchSchema>;

/** Atomic 0600 JSON store for memory settings (`<dataDir>/memory-config.json`). */
export class MemoryConfigStore {
  readonly #path: string;
  #config: MemoryConfig;

  constructor(options: {
    readonly dataDir: string;
    readonly initialConfig?: Partial<MemoryConfig>;
    readonly environment?: NodeJS.ProcessEnv;
  }) {
    this.#path = join(options.dataDir, MEMORY_CONFIG_FILE);
    const envEnabled = options.environment?.HELMHARNESS_MEMORY_ENABLED === '1'
      || options.environment?.HELMHARNESS_MEMORY_ENABLED === 'true';
    const base: MemoryConfig = MemoryConfigSchema.parse({
      ...DEFAULT_MEMORY_CONFIG,
      ...(envEnabled ? { enabled: true } : {}),
      ...options.initialConfig,
    });
    this.#config = base;
    try {
      const parsed = SavedMemoryConfigSchema.parse(JSON.parse(readFileSync(this.#path, 'utf8')));
      this.#config = parsed.config;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw new MemoryError('MEMORY_CONFIG_INVALID', 'Saved memory settings cannot be loaded. Check memory-config.json.');
      }
    }
  }

  get(): MemoryConfig {
    return { ...this.#config };
  }

  update(patchInput: unknown): MemoryConfig {
    const patch = MemoryConfigPatchSchema.parse(patchInput);
    const next = MemoryConfigSchema.parse({ ...this.#config, ...patch });
    const directory = dirname(this.#path);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, '.memory-config-' + randomUUID());
    try {
      writeFileSync(temporary, JSON.stringify({ version: 1, config: next }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      renameSync(temporary, this.#path);
    } catch (error) {
      try { unlinkSync(temporary); } catch { /* ignore */ }
      throw error;
    }
    this.#config = next;
    return this.get();
  }
}
