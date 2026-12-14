import { isAbsolute, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createApplication, type ApplicationOptions } from './application.ts';
import { InstanceLockedError } from './storage/index.ts';

const Port = z.coerce.number().int().min(0).max(65535);
const InstructionPaths = z.array(z.string().min(1).max(4096).refine(isAbsolute)).max(32);
const projectRoot = fileURLToPath(new URL('../../../', import.meta.url));

/** Startup is explicit about demo mode; it never falls back to fake replies on API failure. */
export async function runApplication(backendFactory: ApplicationOptions['backendFactory']): Promise<void> {
  const demo = process.env.HELMHARNESS_DEMO === '1';
  if (!demo) {
    try { process.loadEnvFile(join(projectRoot, '.env')); }
    catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        console.error('Could not load the project .env file.'); process.exitCode = 1; return;
      }
    }
  }
  let application: Awaited<ReturnType<typeof createApplication>> | undefined;
  try {
    const port = Port.parse(process.env.HELMHARNESS_PORT ?? 4317);
    const userSkillDirectories = demo || process.env.HELMHARNESS_SKILL_DIRS === undefined
      ? [] : InstructionPaths.parse(JSON.parse(process.env.HELMHARNESS_SKILL_DIRS));
    const userInstructionFiles = demo || process.env.HELMHARNESS_INSTRUCTION_FILES === undefined
      ? [] : InstructionPaths.parse(JSON.parse(process.env.HELMHARNESS_INSTRUCTION_FILES));
    const useWebV2 = process.env.HELMHARNESS_WEB_APP === 'v2';
    application = await createApplication({
      dataDir: resolve(projectRoot, process.env.HELMHARNESS_DATA_DIR ?? (demo ? '.helmharness-demo' : '.helmharness')),
      workspace: resolve(process.env.HELMHARNESS_WORKSPACE ?? projectRoot),
      webRoot: join(projectRoot, useWebV2 ? 'apps/web-v2' : 'apps/web'),
      webMode: useWebV2 ? 'static' : 'dsh',
      demo, backendFactory,
      instructions: { userSkillDirectories, userInstructionFiles },
    });
    const url = await application.listen(port);
    console.log(`HelmHarness ${demo ? '(controlled demo; no model requests)' : '(configured model API)'}: ${url}`);
    console.log('Stop with Ctrl+C.');
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal);
      await application?.close();
    };
    const onSignal = () => { void stop().catch(() => { process.exitCode = 1; }); };
    process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal);
  } catch (error) {
    await application?.close();
    const addressError = z.object({ code: z.literal('EADDRINUSE') }).safeParse(error);
    console.error(error instanceof InstanceLockedError
      ? 'This data directory already has a running HelmHarness instance. Stop that instance or choose another HELMHARNESS_DATA_DIR.'
      : addressError.success ? 'The local port is already in use. Choose another HELMHARNESS_PORT.'
      : 'HelmHarness could not start. Check Node 26, installed frontend dependencies, a completed build and local settings.');
    process.exitCode = 1;
  }
}
