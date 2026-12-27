import { randomUUID } from 'node:crypto';
import { lstatSync, type BigIntStats } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { Worker } from 'node:worker_threads';
import { systemDirectory } from './execution/host-process.ts';

// Windows chmod models the read-only attribute, not access by other users.
// Create a private leaf with a protected DACL before writing any data. Never
// change the permissions of an existing directory supplied by the caller.
// Neither paths nor content are interpolated into the PowerShell program.
const privateLeaf = String.raw`
$ErrorActionPreference = 'Stop'
function Invoke-HelmPrivateLeaf([string]$path, [string]$kind, [string]$operation, [string]$copy) {
  $directory = $kind -eq 'directory'
  $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $allowed = @('S-1-5-18', 'S-1-5-32-544')
  if ($allowed -notcontains $sid.Value) { $allowed += $sid.Value }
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
    if (!$actual.AreAccessRulesProtected -or $actual.GetOwner($type).Value -ne $sid.Value) { throw 'mismatch' }
    $remaining = [System.Collections.Generic.HashSet[string]]::new([string[]]$allowed)
    foreach ($rule in $actual.GetAccessRules($true, $true, $type)) {
      if ($rule.IsInherited -or $rule.AccessControlType -ne 'Allow' -or
          $rule.FileSystemRights -ne 'FullControl' -or [int]$rule.InheritanceFlags -ne $flags -or
          [int]$rule.PropagationFlags -ne 0 -or !$remaining.Remove($rule.IdentityReference.Value)) { throw 'mismatch' }
    }
    if ($remaining.Count) { throw 'mismatch' }
  }
  if ($operation -eq 'database') {
    # SQLite creates the WAL and shared memory files itself. Protect the
    # open files, never the caller's directory or an unrelated parent.
    $acl = New-HelmPrivateSecurity
    $rights = [System.Security.AccessControl.FileSystemRights]'ReadData, ReadPermissions, ChangePermissions'
    foreach ($suffix in @('', '-wal', '-shm')) {
      $item = [System.IO.FileInfo]::new($path + $suffix)
      if (!$item.Exists -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { throw 'mismatch' }
      $stream = [System.IO.FileStream]::new($item.FullName, 'Open', $rights, 'ReadWrite, Delete', 4096, 'None')
      try {
        $current = $stream.GetAccessControl()
        if ($current.GetOwner($type).Value -ne $sid.Value) { throw 'mismatch' }
        if (!$current.AreAccessRulesProtected) {
          foreach ($rule in $current.GetAccessRules($true, $true, $type)) {
            if ($rule.AccessControlType -ne 'Allow' -or !$rule.IsInherited) { throw 'mismatch' }
          }
          $current.SetSecurityDescriptorBinaryForm($acl.GetSecurityDescriptorBinaryForm(), 'Access')
          $stream.SetAccessControl($current)
        }
        Assert-HelmPrivateSecurity ($stream.GetAccessControl())
      } finally { $stream.Dispose() }
    }
    return
  }
  if ($operation -eq 'create') {
    $acl = New-HelmPrivateSecurity
    if ($directory) {
      [void][System.IO.Directory]::CreateDirectory($path, $acl)
    } else {
      if ($copy) {
        $source = [System.IO.FileInfo]::new($copy)
        if (!$source.Exists -or ($source.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { throw 'mismatch' }
        $sourceAcl = $source.GetAccessControl()
        if ($sourceAcl.GetOwner($type).Value -ne $sid.Value) { throw 'mismatch' }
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
  if (!$leaf.Exists -or ($leaf.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { throw 'mismatch' }
  $actual = $leaf.GetAccessControl()
  if ($copy) {
    # SetAccessControl may mark that automatic inheritance was processed
    # (AI) even on a protected DACL. Compare protection and all ACEs exactly.
    $observed = $actual.GetSecurityDescriptorSddlForm('Access')
    if ($actual.GetOwner($type).Value -ne $sid.Value -or
        ($observed -creplace '^D:(P?)AI', 'D:$1') -cne ($expected -creplace '^D:(P?)AI', 'D:$1')) { throw 'mismatch' }
    return
  }
  Assert-HelmPrivateSecurity $actual
}
while (($line = [System.Console]::ReadLine()) -ne $null) {
  $request = $line.Split('|')
  if ($request.Length -ne 5 -or $request[0] -cnotmatch '^[a-f0-9-]{36}$' -or
      $request[1] -cnotin @('file', 'directory') -or
      $request[2] -cnotin @('create', 'verify', 'database')) { exit 1 }
  try {
    $path = [System.Text.Encoding]::Unicode.GetString([System.Convert]::FromBase64String($request[3]))
    $copy = [System.Text.Encoding]::Unicode.GetString([System.Convert]::FromBase64String($request[4]))
    Invoke-HelmPrivateLeaf $path $request[1] $request[2] $copy
    [System.Console]::WriteLine('confirmed ' + $request[0])
  } catch {
    [System.Console]::WriteLine('rejected ' + $request[0])
  } finally {
    $path = $copy = $request = $line = $null
    $Error.Clear()
  }
}
`;

let verifier: Worker | undefined;

/** Keep the synchronous write and SQLite APIs. Only the startup cost of a
 * fixed PowerShell program is shared. No permissions or results are cached. */
function verifyLeaf(path: string, kind: string, operation: string, source: string | undefined): boolean {
  if (!verifier) {
    const worker = new Worker(new URL('./private-path-worker.ts', import.meta.url), {
      workerData: { program: privateLeaf, systemDirectory }, execArgv: [], env: {},
    });
    const reset = (): void => { if (verifier === worker) verifier = undefined; };
    worker.once('error', reset);
    worker.once('exit', reset);
    worker.unref();
    verifier = worker;
  }
  const state = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const id = randomUUID();
  const encode = (value: string): string => Buffer.from(value, 'utf16le').toString('base64');
  const request = [id, kind, operation, encode(path), encode(source ?? '')].join('|') + '\n';
  const worker = verifier;
  worker.postMessage({ id, request, state });
  if (Atomics.wait(state, 0, 0, 15_000) === 'timed-out') {
    // A failed request might have already created a file. Never replay it.
    verifier = undefined;
    void worker.terminate();
    return false;
  }
  return Atomics.load(state, 0) === 1;
}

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
  const confirmed = verifyLeaf(path, kind, operation, source);
  const after = lstatSync(parent, { bigint: true });
  const actual = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!confirmed || before.dev !== after.dev || before.ino !== after.ino
    || !actual || (leaf && (leaf.dev !== actual.dev || leaf.ino !== actual.ino))
    || (kind === 'directory' ? !actual.isDirectory() : !actual.isFile() || actual.nlink !== 1n)) throw error;
  return actual;
}
