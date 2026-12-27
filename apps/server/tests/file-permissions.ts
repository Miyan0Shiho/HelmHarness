import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { systemDirectory } from '../src/execution/host-process.ts';

// Read back the OS permissions independently of the production creator.
function windowsPermissions(path: string, script: string): string {
  const root = dirname(systemDirectory);
  const result = spawnSync(join(systemDirectory, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
    '-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference = 'Stop'\n$path = $env:HH_TEST_PATH\n" + script,
  ], {
    cwd: systemDirectory, windowsHide: true, timeout: 15_000, encoding: 'utf8',
    env: { SystemRoot: root, WINDIR: root, HH_TEST_PATH: path },
  });
  assert.equal(result.status, 0, 'Windows file permission probe failed');
  return result.stdout;
}

export function assertPrivateFile(path: string, inherited = false): void {
  if (process.platform !== 'win32') {
    assert.equal(statSync(path).mode & 0o777, 0o600);
    return;
  }
  const result = windowsPermissions(path, '$inherited = $' + String(inherited) + '\n' + String.raw`
    $type = [System.Security.Principal.SecurityIdentifier]
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $expected = @($sid, 'S-1-5-18', 'S-1-5-32-544') | Sort-Object -Unique
    $acl = [System.IO.File]::GetAccessControl($path)
    if ($acl.GetOwner($type).Value -ne $sid -or $acl.AreAccessRulesProtected -eq $inherited) { exit 1 }
    $rules = $acl.GetAccessRules($true,$true,$type)
    if (($expected -join ',') -ne (($rules.IdentityReference.Value | Sort-Object) -join ',')) { exit 1 }
    foreach ($rule in $rules) {
      if ($rule.AccessControlType -ne 'Allow' -or $rule.FileSystemRights -ne 'FullControl' -or
          $rule.IsInherited -ne $inherited) { exit 1 }
    }
    [System.Console]::Write('private')
  `);
  assert.equal(result, 'private');
}

export function windowsDacl(path: string): string {
  return windowsPermissions(path, String.raw`
    $item = Get-Item -LiteralPath $path -Force
    [System.Console]::Write($item.GetAccessControl().GetSecurityDescriptorSddlForm('Access'))
  `);
}

/** Only used on a fresh, empty test directory. Windows chmod doesn't deny creates. */
export function setDirectoryWritable(path: string, writable: boolean): void {
  if (process.platform !== 'win32') {
    chmodSync(path, writable ? 0o700 : 0o500);
    return;
  }
  const result = windowsPermissions(path, '$writable = $' + String(writable) + '\n' + String.raw`
    $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($sid, 'CreateFiles', 'Deny')
    $acl = [System.IO.Directory]::GetAccessControl($path)
    if ($writable) { $acl.RemoveAccessRuleSpecific($rule) } else { $acl.AddAccessRule($rule) }
    [System.IO.Directory]::SetAccessControl($path, $acl)
    [System.Console]::Write('applied')
  `);
  assert.equal(result, 'applied');
}
