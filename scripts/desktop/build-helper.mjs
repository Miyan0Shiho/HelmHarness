#!/usr/bin/env node
/**
 * Build the vendored macOS desktop helper and assemble its .app bundle.
 *
 * The helper is a standalone Swift process. It has its own bundle identifier
 * (com.helmharness.desktop-helper) so macOS Accessibility / Screen Recording
 * grants are attributed to HelmHarness rather than to the terminal, Node or
 * any other application. Nothing here requests a permission; grant prompts
 * stay manual in System Settings.
 *
 * Usage:
 *   node scripts/desktop/build-helper.mjs [--arch arm64|x64] [--skip-build]
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const packageRoot = join(repoRoot, 'vendor', 'macos-desktop');
const archArg = process.argv.indexOf('--arch');
const arch = archArg === -1 ? (process.arch === 'x64' ? 'x64' : 'arm64') : process.argv[archArg + 1];
if (arch !== 'arm64' && arch !== 'x64') {
  console.error('build-helper: --arch must be arm64 or x64');
  process.exit(2);
}
const swiftArch = arch === 'x64' ? 'x86_64' : 'arm64';
const skipBuild = process.argv.includes('--skip-build');
// This machine is memory constrained and shared with other workers; bound the
// compiler's parallelism unless the caller explicitly asks for more.
const swiftJobs = process.env.HELMHARNESS_DESKTOP_SWIFT_JOBS ?? '2';
const scratch = join(packageRoot, '.build');
const binary = join(scratch, 'release', 'helmharness-desktop-native');

if (!skipBuild) {
  execFileSync('/usr/bin/xcrun', ['swift', 'build', '--package-path', packageRoot,
    '--scratch-path', scratch, '--configuration', 'release', '--product', 'helmharness-desktop-native',
    '--arch', swiftArch, '-j', swiftJobs], { stdio: 'inherit' });
}
if (!existsSync(binary)) {
  console.error('build-helper: missing built executable at ' + binary);
  process.exit(1);
}

const bundleName = 'HelmHarness Desktop Helper.app';
const output = join(packageRoot, 'bin', 'darwin-' + arch, bundleName);
rmSync(output, { recursive: true, force: true });
const macos = join(output, 'Contents', 'MacOS');
const resources = join(output, 'Contents', 'Resources');
mkdirSync(macos, { recursive: true });
mkdirSync(resources, { recursive: true });

copyFileSync(binary, join(macos, 'helmharness-desktop-native'));
copyFileSync(join(packageRoot, 'Info.plist'), join(output, 'Contents', 'Info.plist'));
for (const name of ['LICENSE.cua-driver', 'LICENSE.computer-use-icon', 'NOTICE.md']) {
  copyFileSync(join(packageRoot, name), join(resources, name));
}

// Ad-hoc signing is sufficient for local development. A Developer ID identity
// can be supplied through HELMHARNESS_DESKTOP_SIGN_IDENTITY for released
// builds; no identity is created or modified here.
const identity = process.env.HELMHARNESS_DESKTOP_SIGN_IDENTITY || '-';
const signArgs = ['--force', '--sign', identity, '--options', 'runtime'];
if (identity !== '-') signArgs.push('--timestamp');
signArgs.push(output);
execFileSync('/usr/bin/codesign', signArgs, { stdio: 'inherit' });
execFileSync('/usr/bin/codesign', ['--verify', '--strict', output], { stdio: 'inherit' });

const executable = join(macos, 'helmharness-desktop-native');
const sha256 = createHash('sha256').update(readFileSync(executable)).digest('hex');
const receipt = {
  arch,
  bundleId: 'com.helmharness.desktop-helper',
  bundle: output,
  executable,
  sha256,
  signIdentity: identity,
  builtAt: new Date().toISOString(),
  source: 'vendor/macos-desktop',
};
writeFileSync(join(packageRoot, 'bin', 'darwin-' + arch, 'current.json'), JSON.stringify(receipt, null, 2) + '\n');
console.log(executable);
