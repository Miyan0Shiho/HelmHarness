// Optional offline check. The caller must trust both local checkouts and their installed dependencies.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import dns from 'node:dns';
import net from 'node:net';
import tls from 'node:tls';
import dgram from 'node:dgram';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const candidate = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const worker = fileURLToPath(new URL('./upgrade-worker.mjs', import.meta.url));
const baseline = 'e29cf952fc6ff22c81422d268e31535bc9adafc8';
const sourcePaths = [
  'apps/server', 'packages/runtime', 'packages/contracts',
  'package.json', 'tsconfig.base.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
];

class ProbeError extends Error {}
function requireCheck(ok, message) {
  if (!ok) throw new ProbeError(message);
}

export function parseUpgradeArgs(args) {
  const opts = new Map();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index], value = args[index + 1];
    requireCheck(['--from', '--from-sha'].includes(flag) && !opts.has(flag)
      && value?.trim() && !value.startsWith('--'), 'Expected --from <local tree> [--from-sha <full commit>].');
    opts.set(flag, value);
  }
  const sha = opts.get('--from-sha') ?? baseline;
  requireCheck(opts.has('--from') && /^[0-9a-f]{40}$/.test(sha),
    'Specify a trusted local tree with --from and use a complete lowercase commit SHA.');
  requireCheck(!/^(?:[\\/]{2}|[a-z][a-z0-9+.-]+:\/\/)/i.test(opts.get('--from')),
    'Use a local filesystem path, without a URL or network share.');
  return { from: opts.get('--from'), sha };
}

export function upgradeEnvironment(run, source) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (/^(systemroot|windir|comspec|path|pathext|programfiles(?:\(x86\))?|programw6432|programdata|lang|lc_all|os|systemdrive|processor_architecture|number_of_processors)$/i.test(key)) {
      env[key] = value;
    }
  }
  const home = join(run, 'home'), temp = join(run, 'temp');
  return { ...env, HOME: home, USERPROFILE: home, APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'),
    TEMP: temp, TMP: temp, TMPDIR: temp, GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(home, 'no-global-config'), GIT_TERMINAL_PROMPT: '0' };
}

// Install only in a disposable worker before importing any host or provider code.
// These tripwires catch accidental calls. They do not sandbox an untrusted checkout.
export function blockNetwork(report) {
  const deny = () => {
    report.externalAttempts++;
    throw new Error('Offline upgrade cannot contact a network.');
  };
  globalThis.fetch = async () => deny();
  net.Socket.prototype.connect = net.connect = net.createConnection = tls.connect = deny;
  dgram.Socket.prototype.send = dgram.Socket.prototype.connect = deny;
  dns.lookup = dns.resolve = dns.promises.lookup = dns.promises.resolve = deny;
  syncBuiltinESMExports();
}

// A clean Git checkout does not cover ignored JavaScript. Compare the existing ESM outputs
// with the checkout's own TypeScript compiler, without writing a build to either tree.
export function verifyCompiledPackage(ts, dir) {
  const configFile = join(dir, 'tsconfig.build.json');
  const config = ts.readConfigFile(configFile, ts.sys.readFile);
  requireCheck(!config.error, 'Cannot read package build settings.');
  const { options, fileNames, errors } = ts.parseJsonConfigFileContent(config.config, ts.sys, dir);
  requireCheck(!errors.length && options.verbatimModuleSyntax, 'Unsupported TypeScript build settings.');
  const dist = join(dir, 'dist'), src = join(dir, 'src');
  const hash = createHash('sha256');
  const files = fileNames.filter(name => !name.endsWith('.d.ts')).sort();
  requireCheck(files.includes(join(src, 'index.ts').replaceAll(sep, '/')), 'Missing package entry point.');
  requireCheck(realpathSync(dist) === dist, 'Expected a local dist directory.');
  const outputs = readdirSync(dist, { recursive: true, withFileTypes: true });
  requireCheck(!outputs.some(entry => entry.isSymbolicLink()) && outputs.filter(entry => entry.name.endsWith('.js')).length === files.length,
    'Unexpected compiled file count. Check for stale dist files.');
  for (const file of files) {
    const rel = relative(src, file);
    const output = join(dist, rel.replace(/\.ts$/, '.js'));
    requireCheck(realpathSync(file) === join(src, rel) && realpathSync(output) === output && !rel.startsWith('..'),
      'Unexpected package path or link.');
    const expected = ts.transpileModule(readFileSync(file, 'utf8'), {
      fileName: file,
      compilerOptions: { ...options, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler },
    }).outputText;
    requireCheck(readFileSync(output, 'utf8') === expected, 'Stale compiled JavaScript. Rebuild contracts and runtime.');
    hash.update(rel.replaceAll(sep, '/')).update('\0').update(expected);
  }
  return { files: files.length, sha256: hash.digest('hex') };
}

export function inspectUpgradeTree(root, expected, env) {
  const git = (...args) => execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd: root, env, windowsHide: true, encoding: 'utf8', stdio: 'pipe',
  }).trim();
  requireCheck(realpathSync(git('rev-parse', '--show-toplevel')) === root, 'Expected a Git worktree root.');
  const sha = git('rev-parse', 'HEAD');
  requireCheck(!expected || expected === sha, 'Worktree commit does not match the expected full SHA.');
  requireCheck(!git('status', '--porcelain', '--untracked-files=normal', '--', ...sourcePaths),
    'Commit or isolate changes to server, contracts, runtime and build inputs before testing.');
  const ts = createRequire(join(root, 'package.json'))('typescript');
  const packages = {};
  for (const pkg of ['contracts', 'runtime']) {
    const dir = join(root, 'packages', pkg);
    for (const consumer of pkg === 'contracts' ? ['apps/server', 'packages/runtime'] : ['apps/server']) {
      requireCheck(realpathSync(join(root, consumer, 'node_modules', '@helmharness', pkg)) === dir,
        'Workspace dependency points outside the selected checkout.');
    }
    packages[pkg] = verifyCompiledPackage(ts, dir);
  }
  return { sha, packages };
}

function runUpgrade(args) {
  const { from, sha } = parseUpgradeArgs(args);
  const previous = realpathSync(from);
  requireCheck(previous !== candidate, 'Choose a separate previous worktree.');
  const parent = realpathSync(tmpdir());
  const run = mkdtempSync(join(parent, 'helmharness-upgrade-'));
  try {
    const env = upgradeEnvironment(run, process.env);
    for (const name of ['home/local', 'home/roaming', 'temp', 'workspace', 'state']) {
      mkdirSync(join(run, name), { recursive: true });
    }
    const source = inspectUpgradeTree(previous, sha, env);
    const target = inspectUpgradeTree(candidate, null, env);
    console.log(JSON.stringify({ node: process.version, platform: process.platform, source, target }));
    for (const [phase, location] of [
      ['seed', previous], ['pending', previous], ['upgrade', candidate], ['reopen', candidate],
    ]) {
      const child = spawnSync(process.execPath, [worker, phase, location], {
        cwd: run, env, stdio: 'pipe', encoding: 'utf8', windowsHide: true, timeout: 180_000,
      });
      // The pending child exits without closing the service. A missing marker is a failure
      // even if a process returns the expected exit status.
      const failure = child.stderr?.match(/^upgrade failure: (?:assertion|worker) line (?:unknown|\d+)$/m)?.[0]
        ?? 'unhandled worker error';
      requireCheck(!child.error && child.status === (phase === 'pending' ? 86 : 0), phase + ' — ' + failure);
      const result = JSON.parse(readFileSync(join(run, phase + '.json'), 'utf8'));
      requireCheck(result.phase === phase && result.externalAttempts === 0 && result.unexpectedCalls === 0,
        phase + ' — missing result or unexpected dispatch.');
      console.log(JSON.stringify(result));
    }
    for (const [root, before] of [[previous, source], [candidate, target]]) {
      requireCheck(JSON.stringify(inspectUpgradeTree(root, before.sha, env)) === JSON.stringify(before),
        'Build changed during verification.');
    }
  } finally {
    if (dirname(run) === parent && realpathSync(run) === run) {
      rmSync(run, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  console.log('Offline upgrade passed.');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { runUpgrade(process.argv.slice(2)); }
  catch (error) {
    console.error(error instanceof ProbeError ? error.message :
      'Cannot verify both local worktrees. Check Git, dependencies, compiled modules and temporary directory access.');
    process.exitCode = 1;
  }
}
