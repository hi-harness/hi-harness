import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test(
  'Windows manual update checks the installed MSIX identity and all four version components',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'hh-windows-update-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await cp('tests/desktop/windows-update-check.cs', join(dir, 'Program.cs'));
    await cp(
      'apps/desktop/native-windows/HH.Desktop.Windows/WindowsUpdate.cs',
      join(dir, 'WindowsUpdate.cs'),
    );
    await writeFile(
      join(dir, 'Check.csproj'),
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><OutputType>Exe</OutputType><Nullable>enable</Nullable><ImplicitUsings>enable</ImplicitUsings></PropertyGroup></Project>',
    );
    await promisify(execFile)(
      'dotnet',
      ['run', '--project', join(dir, 'Check.csproj'), '--', dir],
      { signal: t.signal },
    );
  },
);
