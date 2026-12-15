import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { HookRuleSchema } from './types.ts';
import type { HookManagementApi } from './manager.ts';

const ConfigPatchSchema = z.object({
  enabled: z.boolean().optional(),
  userRules: z.array(HookRuleSchema).max(200).optional(),
}).strict();

const ProjectQuerySchema = z.object({
  cwd: z.string().min(1).max(4096).optional(),
});

const TrustBodySchema = z.object({
  projectRoot: z.string().min(1).max(4096),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  trusted: z.boolean(),
}).strict();

const LogsQuerySchema = z.object({
  sessionId: z.string().min(1).max(256).optional(),
  runId: z.string().min(1).max(256).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

const TestRuleBodySchema = z.object({
  rule: HookRuleSchema,
  cwd: z.string().min(1).max(4096).optional(),
  samplePayload: z.record(z.string(), z.unknown()).optional(),
}).strict();

export function registerHooksRoutes(
  app: FastifyInstance,
  options: { readonly manager: HookManagementApi; readonly defaultWorkspace: string },
): void {
  app.get('/api/hooks', async request => {
    const query = ProjectQuerySchema.parse(request.query ?? {});
    return options.manager.status(query.cwd ?? options.defaultWorkspace);
  });

  app.put('/api/hooks/config', async request => {
    const patch = ConfigPatchSchema.parse(request.body ?? {});
    return options.manager.updateConfig({
      ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
      ...(patch.userRules === undefined ? {} : { userRules: patch.userRules }),
    });
  });

  app.get('/api/hooks/project', async request => {
    const query = ProjectQuerySchema.parse(request.query ?? {});
    return options.manager.discoverProject(query.cwd ?? options.defaultWorkspace);
  });

  app.post('/api/hooks/trust', async request => {
    const body = TrustBodySchema.parse(request.body);
    return options.manager.setProjectTrust(body);
  });

  app.get('/api/hooks/logs', async request => {
    const query = LogsQuerySchema.parse(request.query ?? {});
    return options.manager.listLogs({
      ...(query.sessionId === undefined ? {} : { sessionId: query.sessionId }),
      ...(query.runId === undefined ? {} : { runId: query.runId }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
    });
  });

  app.post('/api/hooks/test', async request => {
    const body = TestRuleBodySchema.parse(request.body ?? {});
    return options.manager.testRule({
      rule: body.rule,
      cwd: body.cwd ?? options.defaultWorkspace,
      ...(body.samplePayload === undefined ? {} : { samplePayload: body.samplePayload }),
    });
  });
}
