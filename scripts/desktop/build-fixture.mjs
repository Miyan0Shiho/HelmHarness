#!/usr/bin/env node
/**
 * Build the tiny real-window fixture application used by the desktop checks.
 * The fixture is not a product feature and is never launched automatically.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const bundleName = 'HelmHarness Desktop Fixture.app';
const output = join(here, '.fixture', bundleName);
rmSync(join(here, '.fixture'), { recursive: true, force: true });
const macos = join(output, 'Contents', 'MacOS');
mkdirSync(macos, { recursive: true });
const executable = join(macos, 'helmharness-desktop-fixture');
execFileSync('/usr/bin/xcrun', ['swiftc', '-parse-as-library', '-O',
  join(here, 'fixture', 'DesktopFixtureApp.swift'), '-o', executable]);
writeFileSync(join(output, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleIdentifier</key>
    <string>com.helmharness.desktop-fixture</string>
    <key>CFBundleExecutable</key>
    <string>helmharness-desktop-fixture</string>
    <key>CFBundleName</key>
    <string>HelmHarness Desktop Fixture</string>
    <key>CFBundleDisplayName</key>
    <string>HelmHarness Desktop Fixture</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleVersion</key>
    <string>1</string>
    <key>LSMinimumSystemVersion</key>
    <string>14.0</string>
</dict>
</plist>
`);
execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--options', 'runtime', output], { stdio: 'inherit' });
console.log(executable);
