import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { z } from 'zod';
import type { ApplicationOptions } from './application.ts';
import type { HarnessService } from './service-contract.ts';

const Port = z.coerce.number().int().min(0).max(65535);
const InstructionPaths = z.array(z.string().min(1).max(4096).refine(isAbsolute)).max(32);
const projectRoot = fileURLToPath(new URL('../../../', import.meta.url));
const projectEnv = join(projectRoot, '.env');

function resolveDataDir(args: ParsedArgs, demo: boolean, file: NodeJS.ProcessEnv = {}): string {
  if (args.dataDir !== undefined) return resolve(args.dataDir);
  const value = (key: string) => {
    const name = process.platform === 'win32' ? Object.keys(file).find(k => k.toUpperCase() === key) : key;
    return process.env[key] ?? (name === undefined ? undefined : file[name]);
  };
  const configured = value('HELMHARNESS_DATA_DIR');
  if (configured !== undefined) return resolve(projectRoot, configured);
  const suffix = demo ? 'HelmHarness-Demo' : 'HelmHarness';
  const home = value(process.platform === 'win32' ? 'USERPROFILE' : 'HOME') ?? homedir();
  if (process.platform === 'darwin') {
    return resolve(home, 'Library', 'Application Support', suffix);
  }
  if (process.platform === 'win32') {
    return resolve(value('LOCALAPPDATA') ?? join(home, 'AppData', 'Local'), suffix);
  }
  const xdg = value('XDG_DATA_HOME') ?? join(home, '.local', 'share');
  return resolve(xdg, demo ? 'helmharness-demo' : 'helmharness');
}

interface ParsedArgs {
  port?: string;
  workspace?: string;
  dataDir?: string;
  printDataDir?: boolean;
  demo?: boolean;
  noAuth?: boolean;
  help?: boolean;
  version?: boolean;
}

export function parseCliArgs(argv: readonly string[]): ParsedArgs {
  const { values, tokens } = parseArgs({
    args: argv[0] === '--' ? argv.slice(1) : [...argv],
    options: {
      port: { type: 'string' }, workspace: { type: 'string' }, 'data-dir': { type: 'string' },
      'print-data-dir': { type: 'boolean' },
      demo: { type: 'boolean' }, 'no-auth': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
    },
    strict: true, allowPositionals: false, tokens: true,
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name) || token.value?.trim() === '') throw new Error('Duplicate or empty CLI option.');
    seen.add(token.name);
  }
  if (values.port !== undefined && !/^\d{1,5}$/u.test(values.port)) throw new Error('Invalid port.');
  return {
    ...(values.port === undefined ? {} : { port: Port.parse(values.port).toString() }),
    ...(values.workspace === undefined ? {} : { workspace: values.workspace }),
    ...(values['data-dir'] === undefined ? {} : { dataDir: values['data-dir'] }),
    ...(values['print-data-dir'] && { printDataDir: true }),
    ...(values.demo && { demo: true }),
    ...(values['no-auth'] && { noAuth: true }),
    ...(values.help && { help: true }),
    ...(values.version && { version: true }),
  };
}

/** Installed only by the explicit private recording command. No environment-only opt-in. */
export interface LocalRecorder {
  open(dataDir: string, webRoot: string): NonNullable<ApplicationOptions['localRecording']>;
  watch(service: HarnessService): (reason?: 'shutdown') => Promise<void>;
}

/** Startup is explicit about demo mode; it never falls back to fake replies on API failure. */
export async function runApplication(
  argv: readonly string[] = process.argv.slice(2), recorder?: LocalRecorder,
): Promise<void> {
  let args: ParsedArgs;
  try { args = parseCliArgs(argv); }
  catch {
    // CLI values can contain private paths. Never echo malformed values.
    console.error('Invalid, missing or duplicate option. Run with --help for supported arguments.');
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    console.log([
      'HelmHarness v0.5.0 — Local Single-Agent Harness',
      '',
      'Usage: helmharness [options]',
      '  --port <number>       HTTP port (default: 4317, env: HELMHARNESS_PORT)',
      '  --workspace <path>    Default workspace directory (env: HELMHARNESS_WORKSPACE)',
      '  --data-dir <path>     Data directory (env: HELMHARNESS_DATA_DIR)',
      '  --print-data-dir      Print the absolute data directory and exit without opening it',
      '  --demo                Controlled local demo mode with zero external API calls',
      '  --no-auth             Disable per-instance local auth token (development only)',
      '  -h, --help            Show help',
      '  -v, --version         Show version',
    ].join('\n'));
    return;
  }
  if (args.version) {
    console.log('0.5.0');
    return;
  }

  const demo = args.demo === true || process.env.HELMHARNESS_DEMO === '1';
  if (args.printDataDir) {
    // Use Node's .env parser without installing unrelated secrets into process.env.
    let file: NodeJS.ProcessEnv = {};
    if (!demo && args.dataDir === undefined && process.env.HELMHARNESS_DATA_DIR === undefined) {
      try { file = parseEnv(readFileSync(projectEnv, 'utf8')); }
      catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
          console.error('Could not load the project .env file.');
          process.exitCode = 1;
          return;
        }
      }
    }
    console.log(resolveDataDir(args, demo, file));
    return;
  }

  const { createApplication } = await import('./application.ts');
  const { InstanceLockedError } = await import('./storage/index.ts');
  if (!demo) {
    try { process.loadEnvFile(projectEnv); }
    catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        console.error(`Could not load the project .env file: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
        return;
      }
    }
  }

  const webRoot = join(projectRoot, 'apps/web');
  const distIndex = join(webRoot, 'dist', 'index.html');
  if (!existsSync(distIndex)) {
    console.warn(`Warning: Web UI build missing at ${distIndex}. Run \`pnpm build\` to serve the web interface.`);
  }

  let application: Awaited<ReturnType<typeof createApplication>> | undefined;
  try {
    const port = Port.parse(args.port ?? process.env.HELMHARNESS_PORT ?? 4317);
    const userSkillDirectories = demo || process.env.HELMHARNESS_SKILL_DIRS === undefined
      ? [] : InstructionPaths.parse(JSON.parse(process.env.HELMHARNESS_SKILL_DIRS));
    const userInstructionFiles = demo || process.env.HELMHARNESS_INSTRUCTION_FILES === undefined
      ? [] : InstructionPaths.parse(JSON.parse(process.env.HELMHARNESS_INSTRUCTION_FILES));
    const resolvedDataDir = resolveDataDir(args, demo);
    const authDisabled = args.noAuth === true || process.env.HELMHARNESS_NO_AUTH === '1';
    const authToken = authDisabled
      ? undefined
      : (process.env.HELMHARNESS_AUTH_TOKEN?.trim() || randomBytes(24).toString('hex'));

    if (recorder && (demo || authDisabled || process.env.HELMHARNESS_TRACE === 'off')) {
      throw new Error('Private recording requires a non-demo session, local authentication and tracing.');
    }
    application = await createApplication({
      ...(recorder ? { localRecording: recorder.open(resolvedDataDir, webRoot) } : {}),
      dataDir: resolvedDataDir,
      workspace: resolve(args.workspace ?? process.env.HELMHARNESS_WORKSPACE ?? projectRoot),
      webRoot,
      demo,
      ...(authToken === undefined ? {} : { authToken }),
      instructions: { userSkillDirectories, userInstructionFiles },
    });
    const url = await application.listen(port);
    console.log(`HelmHarness v0.5.0 ${demo ? '(controlled demo; no model requests)' : '(DeepSeek API)'}: ${url}`);
    console.log(`Data directory: ${resolvedDataDir}`);
    if (authToken) {
      console.log('Local session auth token enabled (browser authenticates automatically via HttpOnly cookie on /).');
    }
    console.log('Stop with Ctrl+C.');
    const stopRecording = recorder?.watch(application.service);
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal);
      // Seal private bytes immediately. The recorder gets its final scoped
      // trace only after the runtime's ordinary shutdown records cancellation.
      try { await stopRecording?.('shutdown'); }
      finally { await application?.close(); }
    };
    const onSignal = () => { void stop().catch(() => { process.exitCode = 1; }); };
    process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal);
  } catch (error) {
    await application?.close();
    const addressError = z.object({ code: z.literal('EADDRINUSE') }).safeParse(error);
    if (error instanceof InstanceLockedError) {
      console.error('This data directory already has a running HelmHarness instance. Stop that instance or choose another --data-dir / HELMHARNESS_DATA_DIR.');
    } else if (addressError.success) {
      console.error('The local port is already in use. Choose another --port / HELMHARNESS_PORT.');
    } else {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`HelmHarness failed to start: ${detail}`);
    }
    process.exitCode = 1;
  }
}
