import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { createSecretVault, type SecretVault } from './security/keychain.ts';
import { writeAtomicFile } from './atomic-file.ts';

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
  expectedRevision: z.string().uuid().optional(),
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

export class SettingsChangedError extends Error {
  readonly code = 'SETTINGS_CHANGED';
  constructor() { super('模型设置已变化，请重新载入并确认服务地址和密钥。'); }
}

export class KeychainWriteError extends Error {
  readonly code = 'KEYCHAIN_WRITE_FAILED';
  constructor() { super('无法在 macOS Keychain 保存并确认新密钥。当前配置未更改。'); }
}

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
  #revision = randomUUID();
  readonly #retired = new Set<string>();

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
      revision: this.#revision,
      provider: { ...this.#state.provider },
      hasApiKey: hasKey,
      credentialSource,
      secretStorage: rawKind === 'keychain' ? 'macos-keychain' as const
        : rawKind === 'saved' ? 'file-fallback' as const : this.#vault.backend,
      credentialBackend: this.#vault.backend,
      ...(this.#retired.size ? { credentialCleanupPending: true } : {}),
    };
  }

  credentials(): { provider: ProviderSettings; apiKey: string } {
    const apiKey = this.#key();
    if (apiKey === undefined) throw new ModelNotConfiguredError();
    return { provider: { ...this.#state.provider }, apiKey };
  }

  /** Resolve the credential against the destination of this probe. An
   * unsaved endpoint can only use a key explicitly supplied for it. */
  probeTarget(input?: { readonly baseUrl?: string; readonly apiKey?: string }) {
    const current = this.#state.provider.baseUrl;
    const parsed = BaseUrl.safeParse(input?.baseUrl?.trim() ?? current);
    if (!parsed.success) return { error: '请填写不含凭据、查询参数和片段的 HTTP 或 HTTPS 服务地址。' } as const;
    const url = new URL(parsed.data);
    const explicit = input?.apiKey?.trim();
    if (!explicit && url.origin !== new URL(current).origin) {
      return { error: '服务地址已更换，请为新地址单独填写密钥后再测试。' } as const;
    }
    const apiKey = explicit || this.#key();
    if (!apiKey) return { error: '请先填写或保存 DeepSeek API 密钥后再测试连接。' } as const;
    const path = url.pathname.replace(/\/+$/, '');
    url.pathname = path + (path.endsWith('/v1') ? '/models' : '/v1/models');
    return { url, apiKey } as const;
  }

  update(input: unknown) {
    const patch = UpdateSettings.parse(input);
    if (patch.expectedRevision !== undefined && patch.expectedRevision !== this.#revision) throw new SettingsChangedError();
    const mergedProvider: Record<string, unknown> = {
      ...this.#state.provider,
      ...patch.provider,
    };
    if (patch.provider?.fastModel === null) {
      delete mergedProvider.fastModel;
    }
    const provider = ProviderSettings.parse(mergedProvider);
    const origin = new URL(provider.baseUrl).origin;
    const previous = this.#state.credential;
    let credential = previous;
    let staged: string | undefined;
    if (patch.apiKey === null || (patch.apiKey === undefined && origin !== new URL(this.#state.provider.baseUrl).origin)) {
      credential = { kind: 'none' };
    } else if (patch.apiKey !== undefined) {
      if (this.#vault.backend === 'macos-keychain') {
        // Never overwrite the account referenced by the currently published
        // settings. A failed rename must still leave the old provider usable.
        const account = KEYCHAIN_ACCOUNT + '-' + randomUUID();
        if (!this.#vault.set(account, patch.apiKey)) throw new KeychainWriteError();
        staged = account;
        credential = { kind: 'keychain', origin, account };
      } else {
        credential = { kind: 'saved', origin, apiKey: patch.apiKey };
      }
    }

    try {
      if (staged && this.#vault.get(staged) !== patch.apiKey) throw new KeychainWriteError();
      const next = SavedSettings.parse({ version: 1, provider, credential });
      const revision = randomUUID();
      mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 });
      writeAtomicFile(this.#path, JSON.stringify(next) + '\n');
      this.#state = next;
      this.#revision = revision;
    } catch (error) {
      if (staged) this.#retired.add(staged);
      this.#cleanup();
      throw error;
    }
    if (previous.kind === 'keychain' && credential !== previous) this.#retired.add(previous.account);
    this.#cleanup();
    return this.view();
  }

  #cleanup(): void {
    for (const account of this.#retired) {
      try {
        if (this.#vault.delete(account)) this.#retired.delete(account);
      } catch { /* Report incomplete retirement separately from a committed save. */ }
    }
  }
}
