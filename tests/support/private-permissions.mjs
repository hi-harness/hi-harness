import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

export async function assertPrivatePermissions(path, mode) {
  if (process.platform !== 'win32') {
    assert.equal((await stat(path)).mode & 0o777, mode);
    return;
  }
  const { stdout } = await promisify(execFile)(
    join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      [
        "$ErrorActionPreference = 'Stop'",
        '$sid = [Security.Principal.SecurityIdentifier]',
        '$path = $env:HH_TEST_PRIVATE_PATH',
        '$acl = if ([IO.Directory]::Exists($path)) { [IO.Directory]::GetAccessControl($path) } else { [IO.File]::GetAccessControl($path) }',
        '$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User',
        '$rules = $acl.GetAccessRules($true, $true, $sid)',
        '$acl.GetOwner($sid) -eq $owner -and @($rules | Where-Object { $_.AccessControlType -eq "Allow" -and $_.IdentityReference -eq $owner }).Count -gt 0 -and @($rules | Where-Object { $_.AccessControlType -eq "Allow" -and $_.IdentityReference -ne $owner }).Count -eq 0',
      ].join('\n'),
    ],
    { windowsHide: true, env: { ...process.env, HH_TEST_PRIVATE_PATH: path } },
  );
  assert.equal(stdout.trim(), 'True', 'access is restricted to the current Windows user');
}
