import { resolve } from 'node:path';
import { z } from 'zod';
import { createWebFrontend } from '../../web/server/frontend.ts';
import { BackendFailure, type FrontendBackend } from '../../web/server/backend.ts';
import { jsonValueSchema } from '../../web/server/contracts.ts';
import { createDemoProvider } from './demo-provider.ts';
import { createHttpServer, type FrontendTransport } from './http.ts';
import { createStaticWebFrontend } from './static-web.ts';
import { createLocalRequestPolicy } from './request-policy.ts';
import { createHarnessService, type CreateServiceOptions } from './service.ts';
import type { HarnessService } from './service-contract.ts';
import { SettingsStore } from './settings.ts';
import { openHarnessStore } from './storage/index.ts';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

export interface ApplicationOptions {
  readonly dataDir: string;
  readonly workspace: string;
  readonly webRoot: string;
  readonly webMode?: 'dsh' | 'static';
  readonly demo?: boolean;
  readonly environment?: NodeJS.ProcessEnv;
  readonly providerFactory?: CreateServiceOptions['providerFactory'];
  readonly instructions?: CreateServiceOptions['instructions'];
  readonly worktreeRoot?: string;
  readonly backendFactory: (service: HarnessService) => FrontendBackend & { dispose?(): Promise<void> };
}

/** Composition root: one store, one service, multiple transport adapters, no upstream execution kernel. */
export async function createApplication(options: ApplicationOptions) {
  const dataDir = resolve(options.dataDir);
  const database = await openHarnessStore({ dataDir });
  let service: HarnessService | undefined;
  let backend: ReturnType<ApplicationOptions['backendFactory']> | undefined;
  try {
    const settings = new SettingsStore({
      dataDir, environment: options.demo ? {} : options.environment ?? process.env,
    });
    service = createHarnessService({
      store: database.store, settings, dataDir, defaultWorkspace: resolve(options.workspace),
      demo: options.demo ?? false,
      worktreeRoot: options.worktreeRoot ?? join(homedir(), 'Library', 'Application Support', 'HelmHarness', 'worktrees', createHash('sha256').update(dataDir).digest('hex')),
      executionPolicy: {
        mode: z.enum(['read-only', 'workspace-write', 'full-access']).parse((options.environment ?? process.env).HELMHARNESS_EXECUTION_MODE ?? 'workspace-write'),
        network: z.enum(['off', 'on']).parse((options.environment ?? process.env).HELMHARNESS_EXECUTION_NETWORK ?? 'off'),
        protectedPaths: [join(homedir(), '.ssh'), join(homedir(), '.aws'), join(homedir(), '.codex'), join(homedir(), '.config')],
      },
      ...(options.instructions === undefined ? {} : { instructions: options.instructions }),
      memory: { environment: options.demo ? {} : options.environment ?? process.env },
      ...(options.providerFactory !== undefined ? { providerFactory: options.providerFactory }
        : options.demo ? { providerFactory: createDemoProvider } : {}),
    });
    const permitted = createLocalRequestPolicy();
    let frontend: FrontendTransport;
    if (options.webMode === 'static') {
      frontend = createStaticWebFrontend({ distDir: resolve(options.webRoot, 'dist') });
    } else {
      backend = options.backendFactory(service);
      const activeBackend = backend;
      const transportBackend: FrontendBackend = {
        async call(method, payload, callOptions) {
          try { return await activeBackend.call(method, payload, callOptions); }
          catch (error) { throw transportFailure(error); }
        },
        openStream(method, payload, streamOptions) {
          try { return activeBackend.openStream(method, payload, streamOptions); }
          catch (error) { throw transportFailure(error); }
        },
      };
      frontend = createWebFrontend({
        packageRoot: resolve(options.webRoot, 'node_modules'), distDir: resolve(options.webRoot, 'dist'),
        backend: transportBackend,
        allowRequest: request => {
          if (request.secFetchSite === 'cross-site') return false;
          return permitted({ headers: {
            ...(request.host === undefined ? {} : { host: request.host }),
            ...(request.origin === undefined ? {} : { origin: request.origin }),
          } });
        },
      });
    }
    const app = createHttpServer({ service, frontend });
    const activeService = service;
    const activeBackendRef = backend;
    let closing: Promise<void> | undefined;
    return {
      app, service: activeService,
      async listen(port = 4317): Promise<string> {
        return app.listen({ host: '127.0.0.1', port });
      },
      close(): Promise<void> {
        closing ??= (async () => {
          // A live HTTP handler may be waiting for MCP discovery. Cancel
          // service work while HTTP drains, so neither waits on the other.
          const outcomes = await Promise.allSettled([
            Promise.resolve().then(() => activeService.close()).finally(() => {
              app.server.closeIdleConnections();
            }),
            Promise.resolve().then(() => app.close()),
            Promise.resolve().then(() => activeBackendRef?.dispose?.()),
          ]);
          // Keep storage open until every owner has finished its cleanup.
          try {
            const failed = outcomes.find(outcome => outcome.status === 'rejected');
            if (failed?.status === 'rejected') throw failed.reason;
          } finally { database.close(); }
        })();
        return closing;
      },
    };
  } catch (error) {
    try { await backend?.dispose?.(); }
    finally {
      try { await service?.close(); }
      finally { database.close(); }
    }
    throw error;
  }
}

const WireFailure = z.object({ code: z.string(), message: z.string(), details: jsonValueSchema });
function transportFailure(error: unknown): BackendFailure {
  const parsed = WireFailure.safeParse(error);
  if (parsed.success && !parsed.data.code.endsWith('/internal')) {
    return new BackendFailure(parsed.data.code, parsed.data.message, parsed.data.details);
  }
  return new BackendFailure('backend/internal', 'Application request failed.');
}
