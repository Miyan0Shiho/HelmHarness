import { resolve } from 'node:path';
import { createWebFrontend } from '../../web/server/frontend.ts';
import type { FrontendBackend } from '../../web/server/backend.ts';
import { createDemoProvider } from './demo-provider.ts';
import { createHttpServer } from './http.ts';
import { createLocalRequestPolicy } from './request-policy.ts';
import { createHarnessService } from './service.ts';
import type { HarnessService } from './service-contract.ts';
import { SettingsStore } from './settings.ts';
import { openHarnessStore } from './storage/index.ts';

export interface ApplicationOptions {
  readonly dataDir: string;
  readonly workspace: string;
  readonly webRoot: string;
  readonly demo?: boolean;
  readonly environment?: NodeJS.ProcessEnv;
  readonly backendFactory: (service: HarnessService) => FrontendBackend;
}

/** Composition root: one store, one service, multiple transport adapters, no upstream execution kernel. */
export async function createApplication(options: ApplicationOptions) {
  const dataDir = resolve(options.dataDir);
  const database = await openHarnessStore({ dataDir });
  let service: HarnessService | undefined;
  try {
    const settings = new SettingsStore({
      dataDir, environment: options.demo ? {} : options.environment ?? process.env,
    });
    service = createHarnessService({
      store: database.store, settings, dataDir, defaultWorkspace: resolve(options.workspace),
      demo: options.demo ?? false,
      ...(options.demo ? { providerFactory: createDemoProvider } : {}),
    });
    const permitted = createLocalRequestPolicy();
    const frontend = createWebFrontend({
      packageRoot: resolve(options.webRoot), distDir: resolve(options.webRoot, 'dist'),
      backend: options.backendFactory(service),
      allowRequest: request => {
        if (request.secFetchSite === 'cross-site') return false;
        return permitted({ headers: {
          ...(request.host === undefined ? {} : { host: request.host }),
          ...(request.origin === undefined ? {} : { origin: request.origin }),
        } });
      },
    });
    const app = createHttpServer({ service, frontend });
    const activeService = service;
    let closing: Promise<void> | undefined;
    return {
      app, service: activeService,
      async listen(port = 4317): Promise<string> {
        return app.listen({ host: '127.0.0.1', port });
      },
      close(): Promise<void> {
        closing ??= (async () => {
          try { await app.close(); }
          finally {
            try { await activeService.close(); }
            finally { database.close(); }
          }
        })();
        return closing;
      },
    };
  } catch (error) {
    await service?.close(); database.close(); throw error;
  }
}
