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
function New-HelmPrivateSecurity {
  $acl = if ($directory) { [System.Security.AccessControl.DirectorySecurity]::new() }
         else { [System.Security.AccessControl.FileSecurity]::new() }
  $acl.SetOwner($sid)
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($value in $allowed) {
    $principal = [System.Security.Principal.SecurityIdentifier]::new($value)
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
      $principal, 'FullControl', $flags, 'None', 'Allow'))
  }
  return $acl
}
function Assert-HelmPrivateSecurity($actual) {
  if (!$actual.AreAccessRulesProtected -or $actual.GetOwner($type).Value -ne $sid.Value) { exit 1 }
  $remaining = $allowed
  foreach ($rule in $actual.GetAccessRules($true, $true, $type)) {
    if ($rule.IsInherited -or $rule.AccessControlType -ne 'Allow' -or
        $rule.FileSystemRights -ne 'FullControl' -or [int]$rule.InheritanceFlags -ne $flags -or
        [int]$rule.PropagationFlags -ne 0 -or $remaining -notcontains $rule.IdentityReference.Value) { exit 1 }
    $remaining = @($remaining | Where-Object { $_ -ne $rule.IdentityReference.Value })
  }
  if ($remaining.Count) { exit 1 }
}
if ($env:HELM_PRIVATE_OPERATION -eq 'database') {
  # SQLite creates the WAL and shared memory files itself. Protect the
  # open files, never the caller's directory or an unrelated parent.
  $acl = New-HelmPrivateSecurity
  $rights = [System.Security.AccessControl.FileSystemRights]'ReadData, ReadPermissions, ChangePermissions'
  foreach ($suffix in @('', '-wal', '-shm')) {
    $item = [System.IO.FileInfo]::new($path + $suffix)
    if (!$item.Exists -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { exit 1 }
    $stream = [System.IO.FileStream]::new($item.FullName, 'Open', $rights, 'ReadWrite, Delete', 4096, 'None')
    try {
      $current = $stream.GetAccessControl()
      if ($current.GetOwner($type).Value -ne $sid.Value) { exit 1 }
      if (!$current.AreAccessRulesProtected) {
        foreach ($rule in $current.GetAccessRules($true, $true, $type)) {
          if ($rule.AccessControlType -ne 'Allow' -or !$rule.IsInherited) { exit 1 }
        }
        $current.SetSecurityDescriptorBinaryForm($acl.GetSecurityDescriptorBinaryForm(), 'Access')
        $stream.SetAccessControl($current)
      }
      Assert-HelmPrivateSecurity ($stream.GetAccessControl())
    } finally { $stream.Dispose() }
  }
  [System.Console]::Write('confirmed')
  exit 0
}
$copy = $env:HELM_PRIVATE_SOURCE
if ($env:HELM_PRIVATE_OPERATION -eq 'create') {
  $acl = New-HelmPrivateSecurity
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
Assert-HelmPrivateSecurity $actual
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

/** Only after SQLite recognizes the schema and has opened its WAL files. */
export function windowsPrivateDatabase(path: string): void {
  const paths = [path, path + '-wal', path + '-shm'];
  const snapshot = paths.map(file => lstatSync(file, { bigint: true }));
  const error = new Error('Windows database files changed while checking their permissions.');
  if (snapshot.some(item => !item.isFile() || item.nlink !== 1n)) throw error;
  windowsLeaf(path, 'file', 'database');
  paths.forEach((file, index) => {
    const after = lstatSync(file, { bigint: true });
    const before = snapshot[index]!;
    if (!after.isFile() || after.nlink !== 1n || before.ino !== after.ino || before.dev !== after.dev) throw error;
  });
}

function windowsLeaf(
  path: string, kind: 'directory' | 'file', operation: 'create' | 'verify' | 'database', source?: string,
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
