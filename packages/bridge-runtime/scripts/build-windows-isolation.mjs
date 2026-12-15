import { spawnSync } from 'node:child_process';
import { mkdirSync, copyFileSync, readdirSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Build/package only. No model input, network download, profile creation or live mutation.
if (process.platform === 'win32') {
const root = fileURLToPath(new URL('..', import.meta.url));
const project = path.join(root, 'native/WindowsIsolationHost/CodexImSuite.WindowsIsolationHost.csproj');
const result = spawnSync('dotnet', ['build', project, '--configuration', 'Release', '--nologo', '-v', 'minimal'], {
  shell: false, windowsHide: true, stdio: 'inherit',
});
if (result.error || result.status !== 0) process.exit(result.status || 1);
const source = path.join(root, 'native/WindowsIsolationHost/bin/Release/net9.0-windows');
const destination = path.join(root, 'dist/windows-isolation');
mkdirSync(destination, { recursive: true });
if (lstatSync(destination).isSymbolicLink()) throw new Error('isolation_distribution_symlink');
for (const name of readdirSync(source)) {
  if (!/\.(?:dll|deps\.json|runtimeconfig\.json)$/u.test(name)) continue;
  const file = path.join(source, name);
  if (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink()) throw new Error('isolation_distribution_invalid');
  const target = path.join(destination, name);
  try { if (lstatSync(target).isSymbolicLink()) throw new Error('isolation_distribution_symlink'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  copyFileSync(file, target);
}
}
