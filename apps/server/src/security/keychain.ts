import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export interface SecretVault {
  readonly backend: 'macos-keychain' | 'file-fallback';
  get(account: string): string | null;
  set(account: string, secret: string): boolean;
  delete(account: string): boolean;
}

/**
 * macOS Keychain secret store backed by `/usr/bin/security` (zero shell invocation).
 * Automatically falls back to in-file storage when running on non-macOS, in tests,
 * or when `HELMHARNESS_SECRET_STORE=file` is explicitly set.
 */
export function createSecretVault(options: {
  readonly dataDir: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}): SecretVault {
  const env = options.environment ?? process.env;
  const platform = options.platform ?? process.platform;
  const disabled = env.HELMHARNESS_SECRET_STORE === 'file'
    || process.env.NODE_TEST_CONTEXT !== undefined
    || env.NODE_ENV === 'test'
    || env.VITEST !== undefined
    || env.NODE_TEST_CONTEXT !== undefined
    || platform !== 'darwin';

  if (disabled) {
    return {
      backend: 'file-fallback',
      get: () => null,
      set: () => false,
      delete: () => false,
    };
  }

  const scopeHash = createHash('sha256').update(options.dataDir).digest('hex').slice(0, 16);
  const service = `com.helmharness.secrets.${scopeHash}`;

  return {
    backend: 'macos-keychain',
    get(account: string): string | null {
      try {
        const out = execFileSync(
          '/usr/bin/security',
          ['find-generic-password', '-s', service, '-a', account, '-w'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3_000 },
        );
        const trimmed = out.replace(/\r?\n$/, '');
        return trimmed.length > 0 ? trimmed : null;
      } catch {
        return null;
      }
    },
    set(account: string, secret: string): boolean {
      try {
        execFileSync(
          '/usr/bin/security',
          ['add-generic-password', '-U', '-s', service, '-a', account, '-w', secret],
          { stdio: 'ignore', timeout: 3_000 },
        );
        return true;
      } catch {
        return false;
      }
    },
    delete(account: string): boolean {
      try {
        execFileSync(
          '/usr/bin/security',
          ['delete-generic-password', '-s', service, '-a', account],
          { stdio: 'ignore', timeout: 3_000 },
        );
        return true;
      } catch {
        return false;
      }
    },
  };
}
