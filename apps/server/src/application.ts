import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { createDemoProvider } from './demo-provider.ts';
import { GlobalEventBus } from './event-stream.ts';
import { createHttpServer } from './http.ts';
import { createHarnessService, type CreateServiceOptions } from './service.ts';
import type { HarnessService } from './service-contract.ts';
import { SettingsStore } from './settings.ts';
import { createStaticWebFrontend } from './static-web.ts';
import { BlobStore } from './storage/blob-store.ts';
import { openHarnessStore } from './storage/index.ts';

export interface ApplicationOptions {
  readonly dataDir: string;
  readonly workspace: string;
  readonly webRoot: string;
  readonly demo?: boolean;
  readonly authToken?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly providerFactory?: CreateServiceOptions['providerFactory'];
  /** Trusted host settings only. No runtime overrides are accepted over HTTP. */
  readonly runtimeConfig?: CreateServiceOptions['runtimeConfig'];
  /** The trusted host binds one session and immutable versions. Never accepted from the Web client. */
  readonly readEvidence?: CreateServiceOptions['readEvidence'];
  readonly localRecording?: CreateServiceOptions['localRecording'];
  readonly instructions?: CreateServiceOptions['instructions'];
  readonly worktreeRoot?: string;
}

/** Composition root: one SQLite store, one HarnessService, one static SPA + REST/SSE HTTP server. */
export async function createApplication(options: ApplicationOptions) {
  const dataDir = resolve(options.dataDir);
  const database = await openHarnessStore({ dataDir });
  const blobs = new BlobStore(dataDir);
  const globalBus = new GlobalEventBus();
  let service: HarnessService | undefined;
  try {
    const settings = new SettingsStore({
      dataDir,
      environment: options.demo ? {} : options.environment ?? process.env,
    });
    const home = homedir();
    const defaultInstructions = {
      userInstructionFiles: [
        join(home, '.agents', 'AGENTS.md'),
        join(home, '.claude', 'CLAUDE.md'),
      ].filter(p => existsSync(p)),
      userSkillDirectories: [
        join(home, '.agents', 'skills'),
        join(home, '.claude', 'skills'),
        join(home, '.codex', 'skills'),
      ].filter(p => existsSync(p)),
    };
    const effectiveInstructions = options.instructions ?? defaultInstructions;
    service = createHarnessService({
      store: database.store,
      settings,
      dataDir,
      defaultWorkspace: resolve(options.workspace),
      ...(options.runtimeConfig ? { runtimeConfig: options.runtimeConfig } : {}),
      localEvidence: !!options.authToken?.trim(),
      ...(options.readEvidence && !options.demo ? { readEvidence: options.readEvidence } : {}),
      ...(options.localRecording && !options.demo ? { localRecording: options.localRecording } : {}),
      demo: options.demo ?? false,
      trace: { enabled: (options.environment ?? process.env).HELMHARNESS_TRACE !== 'off' },
      worktreeRoot:
        options.worktreeRoot ??
        join(
          home,
          'Library',
          'Application Support',
          'HelmHarness',
          'worktrees',
          createHash('sha256').update(dataDir).digest('hex'),
        ),
      executionPolicy: {
        mode: z
          .enum(['read-only', 'workspace-write', 'full-access'])
          .parse((options.environment ?? process.env).HELMHARNESS_EXECUTION_MODE ?? 'workspace-write'),
        network: z
          .enum(['off', 'on'])
          .parse((options.environment ?? process.env).HELMHARNESS_EXECUTION_NETWORK ?? 'off'),
        protectedPaths: [
          join(home, '.ssh'),
          join(home, '.aws'),
          join(home, '.codex'),
          join(home, '.config'),
        ],
      },
      instructions: effectiveInstructions,
      memory: { environment: options.demo ? {} : options.environment ?? process.env },
      ...(options.providerFactory !== undefined
        ? { providerFactory: options.providerFactory }
        : options.demo
          ? { providerFactory: createDemoProvider }
          : {}),
    });
    const frontend = createStaticWebFrontend({
      distDir: resolve(options.webRoot, 'dist'),
      ...(options.authToken === undefined ? {} : { authToken: options.authToken }),
    });
    const app = createHttpServer({
      service,
      frontend,
      blobs,
      globalBus,
      ...(options.authToken === undefined ? {} : { authToken: options.authToken }),
    });
    const activeService = service;
    let closing: Promise<void> | undefined;
    return {
      app,
      service: activeService,
      blobs,
      globalBus,
      authToken: options.authToken,
      async listen(port = 4317): Promise<string> {
        return app.listen({ host: '127.0.0.1', port });
      },
      close(): Promise<void> {
        closing ??= (async () => {
          const outcomes = await Promise.allSettled([
            Promise.resolve()
              .then(() => activeService.close())
              .finally(() => {
                app.server.closeIdleConnections();
              }),
            Promise.resolve().then(() => app.close()),
          ]);
          try {
            const failed = outcomes.find(outcome => outcome.status === 'rejected');
            if (failed?.status === 'rejected') throw failed.reason;
          } finally {
            database.close();
          }
        })();
        return closing;
      },
    };
  } catch (error) {
    try {
      await service?.close();
    } finally {
      database.close();
    }
    throw error;
  }
}
