import { spawnSync } from 'node:child_process';
import { lstatSync, type BigIntStats } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { systemDirectory } from './execution/host-process.ts';

// Windows chmod models the read-only attribute, not access by other users.
// Create a private leaf with a protected DACL before writing any data. Never
// change the permissions of an existing directory supplied by the caller.
// Neither paths nor content are interpolated into the PowerShell program.
const privateLeaf = String.raw`
$ErrorActionPreference = 'Stop'
$path = $env:HELM_PRIVATE_PATH
$directory = $env:HELM_PRIVATE_TYPE -eq 'directory'
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$allowed = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544') | Sort-Object -Unique
$flags = if ($directory) { 3 } else { 0 }
$type = [System.Security.Principal.SecurityIdentifier]
$copy = $env:HELM_PRIVATE_SOURCE
if ($env:HELM_PRIVATE_OPERATION -eq 'create') {
  $acl = if ($directory) { [System.Security.AccessControl.DirectorySecurity]::new() }
         else { [System.Security.AccessControl.FileSecurity]::new() }
  $acl.SetOwner($sid)
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($value in $allowed) {
    $principal = [System.Security.Principal.SecurityIdentifier]::new($value)
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
      $principal, 'FullControl', $flags, 'None', 'Allow'))
  }
  if ($directory) {
    [void][System.IO.Directory]::CreateDirectory($path, $acl)
  } else {
    if ($copy) {
      $source = [System.IO.FileInfo]::new($copy)
      if (!$source.Exists -or ($source.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { exit 1 }
      $sourceAcl = $source.GetAccessControl()
      if ($sourceAcl.GetOwner($type).Value -ne $sid.Value) { exit 1 }
      $expected = $sourceAcl.GetSecurityDescriptorSddlForm('Access')
    }
    $rights = [System.Security.AccessControl.FileSystemRights]'Write, ReadPermissions, ChangePermissions'
    $file = [System.IO.FileStream]::new($path, 'CreateNew',
      $rights, 'None', 4096, 'None', $acl)
    try {
      if ($copy) {
        $updated = $file.GetAccessControl()
        if ($updated.GetSecurityDescriptorSddlForm('Access') -cne $expected) {
          $updated.SetSecurityDescriptorBinaryForm($sourceAcl.GetSecurityDescriptorBinaryForm(), 'Access')
          $file.SetAccessControl($updated)
        }
      }
    } finally { $file.Dispose() }
  }
}
$leaf = if ($directory) { [System.IO.DirectoryInfo]::new($path) }
        else { [System.IO.FileInfo]::new($path) }
if (!$leaf.Exists -or ($leaf.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { exit 1 }
$actual = $leaf.GetAccessControl()
if ($copy) {
  # SetAccessControl may mark that automatic inheritance was processed
  # (AI) even on a protected DACL. Compare protection and all ACEs exactly.
  $observed = $actual.GetSecurityDescriptorSddlForm('Access')
  if ($actual.GetOwner($type).Value -ne $sid.Value -or
      ($observed -creplace '^D:(P?)AI', 'D:$1') -cne ($expected -creplace '^D:(P?)AI', 'D:$1')) { exit 1 }
  [System.Console]::Write('confirmed')
  exit 0
}
if (!$actual.AreAccessRulesProtected -or $actual.GetOwner($type).Value -ne $sid.Value) { exit 1 }
$rules = $actual.GetAccessRules($true, $true, $type)
foreach ($rule in $rules) {
  if ($rule.IsInherited -or $rule.AccessControlType -ne 'Allow' -or
      $rule.FileSystemRights -ne 'FullControl' -or [int]$rule.InheritanceFlags -ne $flags -or
      [int]$rule.PropagationFlags -ne 0 -or $allowed -notcontains $rule.IdentityReference.Value) { exit 1 }
  $allowed = @($allowed | Where-Object { $_ -ne $rule.IdentityReference.Value })
}
if ($allowed.Count) { exit 1 }
[System.Console]::Write('confirmed')
`;

export function windowsPrivateLeaf(
  path: string,
  kind: 'directory' | 'file',
  operation: 'create' | 'verify' = 'create',
): BigIntStats {
  return windowsLeaf(path, kind, operation);
}

/** Replace existing workspace files without losing their Windows DACL on
 * rename. New files, including all configuration writes, start private. */
export function windowsStagedFile(path: string, source?: string): BigIntStats {
  return windowsLeaf(path, 'file', 'create', source);
}

function windowsLeaf(
  path: string, kind: 'directory' | 'file', operation: 'create' | 'verify', source?: string,
): BigIntStats {
  const parent = dirname(path);
  const before = lstatSync(parent, { bigint: true });
  const leaf = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  const error = new Error('Cannot establish a private Windows ' + kind + '. Check the path, owner and access permissions.');
  if (process.platform !== 'win32' || !isAbsolute(path) || !before.isDirectory()
    || (operation === 'create' ? leaf !== undefined : !leaf || leaf.isSymbolicLink())
    || (source !== undefined && dirname(source) !== parent)) throw error;
  const root = dirname(systemDirectory);
  const result = spawnSync(join(systemDirectory, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', privateLeaf], {
      cwd: systemDirectory, windowsHide: true, timeout: 15_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      env: { SystemRoot: root, WINDIR: root, HELM_PRIVATE_PATH: path, HELM_PRIVATE_TYPE: kind,
        HELM_PRIVATE_OPERATION: operation, HELM_PRIVATE_SOURCE: source },
    });
  const after = lstatSync(parent, { bigint: true });
  const actual = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (result.status !== 0 || result.stdout !== 'confirmed' || before.dev !== after.dev || before.ino !== after.ino
    || !actual || (leaf && (leaf.dev !== actual.dev || leaf.ino !== actual.ino))
    || (kind === 'directory' ? !actual.isDirectory() : !actual.isFile() || actual.nlink !== 1n)) throw error;
  return actual;
}
