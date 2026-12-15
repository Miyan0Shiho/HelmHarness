import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { createSecretVault, type SecretVault } from './security/keychain.ts';

export const CONTEXT_SAFETY_MARGIN_TOKENS = 512;
const KEYCHAIN_ACCOUNT = 'deepseek-api-key';

const BaseUrl = z.url().refine(value => {
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol)
    && !url.username && !url.password && !url.search && !url.hash;
}, 'Use an HTTP(S) base URL without credentials, query, or fragment.')
  .transform(value => value.replace(/\/+$/, ''));

export const ProviderSettings = z.object({
  baseUrl: BaseUrl,
  model: z.string().trim().min(1),
  fastModel: z.string().trim().min(1).optional(),
  reasoningEffort: z.enum(['low', 'medium', 'high', 'max']),
  contextWindow: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive().max(393_216),
}).strict().refine(value => value.maxOutputTokens + CONTEXT_SAFETY_MARGIN_TOKENS < value.contextWindow,
  'Leave at least 512 tokens between the output budget and context window.');
export type ProviderSettings = z.infer<typeof ProviderSettings>;

const Credential = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }).strict(),
  z.object({ kind: z.literal('environment'), origin: z.string().url() }).strict(),
  z.object({ kind: z.literal('saved'), origin: z.string().url(), apiKey: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('keychain'), origin: z.string().url(), account: z.string().min(1) }).strict(),
]);

const SavedSettings = z.object({
  version: z.literal(1),
  provider: ProviderSettings,
  credential: Credential,
}).strict().superRefine((value, ctx) => {
  if ((value.credential.kind === 'saved' || value.credential.kind === 'keychain')
      && new URL(value.provider.baseUrl).origin !== value.credential.origin) {
    ctx.addIssue({ code: 'custom', message: 'Saved credential origin does not match its provider.' });
  }
});
type SavedSettings = z.infer<typeof SavedSettings>;

const UpdateSettings = z.object({
  provider: z.object({
    baseUrl: BaseUrl.optional(),
    model: z.string().trim().min(1).optional(),
    fastModel: z.string().trim().min(1).nullable().optional(),
    reasoningEffort: z.enum(['low', 'medium', 'high', 'max']).optional(),
    contextWindow: z.number().int().positive().optional(),
    maxOutputTokens: z.number().int().positive().max(393_216).optional(),
  }).strict().optional(),
  apiKey: z.string().trim().min(1).nullable().optional(),
}).strict();

export class ModelNotConfiguredError extends Error {
  readonly code = 'MODEL_NOT_CONFIGURED';
  constructor() { super('Configure an API key for the selected DeepSeek provider.'); }
}

/** Persisted credentials have an explicit origin and prefer macOS Keychain; public views never include their value. */
export class SettingsStore {
  readonly #path: string;
  readonly #environmentOrigin: string;
  readonly #environmentKey: string | undefined;
  readonly #vault: SecretVault;
  #state: SavedSettings;

  constructor({ dataDir, environment = process.env, vault }: {
    dataDir: string;
    environment?: NodeJS.ProcessEnv;
    vault?: SecretVault;
  }) {
    this.#path = join(dataDir, 'settings-v1.json');
    this.#vault = vault ?? createSecretVault({ dataDir, environment });
    const provider = ProviderSettings.parse({
      baseUrl: environment.HELMHARNESS_BASE_URL || 'https://api.deepseek.com',
      model: environment.HELMHARNESS_MODEL || 'deepseek-flash',
      ...(environment.HELMHARNESS_FAST_MODEL ? { fastModel: environment.HELMHARNESS_FAST_MODEL } : {}),
      reasoningEffort: environment.HELMHARNESS_REASONING_EFFORT || 'low',
      contextWindow: Number(environment.HELMHARNESS_CONTEXT_WINDOW || 1_048_576),
      maxOutputTokens: Number(environment.HELMHARNESS_MAX_OUTPUT_TOKENS || 8192),
    });
    this.#environmentOrigin = new URL(provider.baseUrl).origin;
    this.#environmentKey = environment.HELMHARNESS_API_KEY?.trim() || undefined;
    this.#state = {
      version: 1,
      provider,
      credential: { kind: 'environment', origin: this.#environmentOrigin },
    };
    try {
      this.#state = SavedSettings.parse(JSON.parse(readFileSync(this.#path, 'utf8')));
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw new Error('Saved model settings cannot be loaded. Check settings-v1.json.');
      }
    }
  }

  #key(): string | undefined {
    const credential = this.#state.credential;
    const origin = new URL(this.#state.provider.baseUrl).origin;
    switch (credential.kind) {
      case 'saved':
        return credential.origin === origin ? credential.apiKey : undefined;
      case 'keychain':
        if (credential.origin !== origin) return undefined;
        return this.#vault.get(credential.account) ?? undefined;
      case 'environment':
        return credential.origin === origin && origin === this.#environmentOrigin
          ? this.#environmentKey
          : undefined;
      case 'none':
        return undefined;
    }
  }

  view() {
    const hasKey = this.#key() !== undefined;
    const rawKind = this.#state.credential.kind;
    const credentialSource: 'none' | 'environment' | 'saved' = !hasKey
      ? 'none'
      : rawKind === 'keychain' ? 'saved' : rawKind;
    return {
      provider: { ...this.#state.provider },
      hasApiKey: hasKey,
      credentialSource,
      secretStorage: rawKind === 'keychain' ? 'macos-keychain' as const : this.#vault.backend,
    };
  }

  credentials(): { provider: ProviderSettings; apiKey: string } {
    const apiKey = this.#key();
    if (apiKey === undefined) throw new ModelNotConfiguredError();
    return { provider: { ...this.#state.provider }, apiKey };
  }

  update(input: unknown) {
    const patch = UpdateSettings.parse(input);
    const mergedProvider: Record<string, unknown> = {
      ...this.#state.provider,
      ...patch.provider,
    };
    if (patch.provider?.fastModel === null) {
      delete mergedProvider.fastModel;
    }
    const provider = ProviderSettings.parse(mergedProvider);
    const origin = new URL(provider.baseUrl).origin;
    let credential = this.#state.credential;

    if (patch.apiKey === null) {
      if (credential.kind === 'keychain') this.#vault.delete(credential.account);
      credential = { kind: 'none' };
    } else if (patch.apiKey !== undefined) {
      if (this.#vault.backend === 'macos-keychain' && this.#vault.set(KEYCHAIN_ACCOUNT, patch.apiKey)) {
        credential = { kind: 'keychain', origin, account: KEYCHAIN_ACCOUNT };
      } else {
        credential = { kind: 'saved', origin, apiKey: patch.apiKey };
      }
    } else if (origin !== new URL(this.#state.provider.baseUrl).origin) {
      if (credential.kind === 'keychain') this.#vault.delete(credential.account);
      credential = { kind: 'none' };
    }

    const next = SavedSettings.parse({ version: 1, provider, credential });
    const directory = dirname(this.#path);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, `.settings-${randomUUID()}`);
    try {
      writeFileSync(temporary, JSON.stringify(next) + '\n', { flag: 'wx', mode: 0o600 });
      renameSync(temporary, this.#path);
    } catch (error) {
      try { unlinkSync(temporary); } catch { /* The atomic rename may already have consumed it. */ }
      throw error;
    }
    this.#state = next;
    return this.view();
  }
}
