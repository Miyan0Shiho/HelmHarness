import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { recording } from './record.mjs';
import { startStudy } from '../eval/review-session.mjs';
import { createRecordingDirectory } from './recording-directory.mjs';

test('a new private recording restricts the grant and never reuses a previous directory', t => {
  const parent = mkdtempSync(join(tmpdir(), "hh 记录 $([sample]) ' [meta] "));
  t.after(() => rmSync(parent, { recursive:true, force:true, maxRetries:3 }));
  const recorder = recording({ sessionId:'restricted', log() {} });
  const handle = recorder.open(parent);
  const directory = dirname(recorder.output), grant = join(directory, 'recording.meta');
  try {
    assert.equal(readdirSync(parent).length, 1);
    const original = readFileSync(grant);
    assert(original.length > 0);
    assert.throws(() => createRecordingDirectory(directory));
    assert(original.equals(readFileSync(grant)));
    if (process.platform !== 'win32') {
      for (const p of [directory, grant]) assert.equal(statSync(p).mode & 0o077, 0);
      return;
    }
    const check = spawnSync(join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),
      ['-NoProfile','-NonInteractive','-Command',String.raw`
        $ErrorActionPreference = 'Stop'
        $sid = [System.Security.Principal.SecurityIdentifier]
        $owner = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        $want = @($owner, 'S-1-5-18', 'S-1-5-32-544') | Sort-Object -Unique
        $folder = [System.IO.Directory]::GetAccessControl($env:HH_CHECK)
        $child = [System.IO.File]::GetAccessControl([System.IO.Path]::Combine($env:HH_CHECK, 'recording.meta'))
        if (!$folder.AreAccessRulesProtected -or $child.AreAccessRulesProtected) { exit 1 }
        foreach ($acl in @($folder,$child)) {
          $rules = $acl.GetAccessRules($true,$true,$sid)
          if (($want -join ',') -ne (($rules.IdentityReference.Value | Sort-Object) -join ',')) { exit 1 }
          foreach ($r in $rules) {
            if ($r.AccessControlType -ne 'Allow' -or $r.FileSystemRights -ne 'FullControl') { exit 1 }
          }
        }
        [System.Console]::Write('ok')
      `], { windowsHide:true, encoding:'utf8', timeout:15000,
        env:{ SystemRoot:process.env.SystemRoot, WINDIR:process.env.SystemRoot, HH_CHECK:directory } });
    assert.equal(check.status,0);
    assert.equal(check.stdout,'ok');
  } finally { handle.wrap.close(); }
});

test('an unavailable Windows permission helper prevents any plaintext being created',
  { skip:process.platform !== 'win32' }, t => {
    const parent = mkdtempSync(join(tmpdir(),'hh-no-helper-'));
    t.after(() => rmSync(parent,{recursive:true,force:true,maxRetries:3}));
    const root = process.env.SystemRoot;
    try {
      process.env.SystemRoot = join(parent,'absent-os');
      const recorder = recording({ sessionId:'not-started',log() {} });
      assert.throws(() => recorder.open(parent), /PRIVATE_DIRECTORY_UNAVAILABLE/);
      let calls = 0;
      const blocked = () => { calls++; throw Error('Unexpected transport'); };
      const plan = { allowed:['read_file'], outputTokens:512, maxRequests:2 };
      for (const gate of [
        { live:true, preflight:blocked, reserve:blocked, send:blocked, settle:blocked },
        { live:false, replay:{ live:false, through:1, send:blocked }, send:blocked },
      ]) {
        assert.throws(() => startStudy(plan,join(parent,'capture'),gate,parent,'test',Date.now()+60000),
          /PRIVATE_DIRECTORY_UNAVAILABLE/);
      }
      assert.equal(calls,0);
      assert.deepEqual(readdirSync(parent),[]);
    } finally { process.env.SystemRoot = root; }
  });
