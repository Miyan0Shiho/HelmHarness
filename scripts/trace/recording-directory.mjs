/** Create the private recorder's fresh leaf before writing the ledger. Do not
 * touch the application database, an existing directory or an ordinary export. */
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

// Windows PowerShell runs the fixed program with a minimal environment. The
// path is data, never command text. Apply the protected DACL during creation.
const createOnWindows = String.raw`
$ErrorActionPreference = 'Stop'
$path = $env:HELM_PRIVATE_DIRECTORY
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$allowed = @($identity.Value, 'S-1-5-18', 'S-1-5-32-544') | Sort-Object -Unique
$policy = [System.Security.AccessControl.DirectorySecurity]::new()
$policy.SetOwner($identity)
$policy.SetAccessRuleProtection($true, $false)
foreach ($value in $allowed) {
  $principal = [System.Security.Principal.SecurityIdentifier]::new($value)
  $policy.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
    $principal, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
}
if ([System.IO.Directory]::Exists($path) -or [System.IO.File]::Exists($path)) { exit 1 }
$dir = [System.IO.Directory]::CreateDirectory($path, $policy)
if ($dir.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { exit 1 }
$actual = $dir.GetAccessControl()
$type = [System.Security.Principal.SecurityIdentifier]
if (!$actual.AreAccessRulesProtected -or $actual.GetOwner($type).Value -ne $identity.Value) { exit 1 }
$rules = $actual.GetAccessRules($true, $true, $type)
if ($rules.Count -ne $allowed.Count) { exit 1 }
foreach ($rule in $rules) {
  if ($rule.IsInherited -or $rule.AccessControlType -ne 'Allow' -or
      $rule.FileSystemRights -ne 'FullControl' -or [int]$rule.InheritanceFlags -ne 3 -or
      [int]$rule.PropagationFlags -ne 0 -or $allowed -notcontains $rule.IdentityReference.Value) { exit 1 }
  $allowed = @($allowed | Where-Object { $_ -ne $rule.IdentityReference.Value })
}
if ($allowed.Count) { exit 1 }
[System.Console]::Write('confirmed')
`;

export function createRecordingDirectory(directory) {
  if (process.platform !== 'win32') {
    mkdirSync(directory, { mode: 0o700 });
    return;
  }
  try {
    const root = process.env.SystemRoot;
    const parent = dirname(directory);
    const before = lstatSync(parent, { bigint:true });
    if (!root || !/^[a-z]:[\\/]/i.test(root) || !isAbsolute(directory) || !before.isDirectory()
      || lstatSync(directory, { throwIfNoEntry:false })) throw Error();
    const system = join(root, 'System32');
    const result = spawnSync(join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoLogo','-NoProfile','-NonInteractive','-Command',createOnWindows], {
        cwd:system, env:{ SystemRoot:root, WINDIR:root, HELM_PRIVATE_DIRECTORY:directory },
        stdio:['ignore','pipe','ignore'], encoding:'utf8', timeout:15000, windowsHide:true,
      });
    const after = lstatSync(parent, { bigint:true });
    if (result.status !== 0 || result.stdout !== 'confirmed' || before.dev !== after.dev || before.ino !== after.ino
      || !lstatSync(directory).isDirectory() || readdirSync(directory).length) throw Error();
  } catch {
    throw Error('PRIVATE_DIRECTORY_UNAVAILABLE 无法核实私密目录权限，未开始录制。请检查 Windows PowerShell、数据目录和文件系统权限。');
  }
}
