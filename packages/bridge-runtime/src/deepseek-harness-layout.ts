import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Inspect the official Windows installer layout, never execute a shell stub,
// search PATH or accept a profile, executable or extra arguments.
const entry = String.raw`app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js`;
const launchLine = String.raw`"%~dp0..\..\..\..\DeepSeek Harness.exe" --expose-internals "%~dp0..\..\..` + '\\' + entry + '" %*';

function regular(file: string) {
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.size === 0 || info.nlink !== 1 || info.isSymbolicLink()
      || path.relative(file, fs.realpathSync.native(file))) throw new Error();
  for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const part = fs.lstatSync(dir);
    if (!part.isDirectory() || part.isSymbolicLink()) throw new Error();
  }
  return info;
}

export function deepSeekDesktopCommand() {
  try {
    if (process.platform !== 'win32') throw new Error();
    const local = process.env.LOCALAPPDATA;
    if (!local || !/^[a-z]:[\\/]/iu.test(local) || path.relative(path.join(os.userInfo().homedir, 'AppData', 'Local'), local)) throw new Error();
    const root = path.join(local, 'Programs', 'DeepSeek Harness');
    const resources = path.join(root, 'resources');
    const executable = path.join(root, 'DeepSeek Harness.exe');
    const marker = path.join(resources, 'runtime', 'cli', 'bin', 'dsh.cmd');
    regular(executable);
    regular(path.join(resources, 'app.asar'));
    if (regular(marker).size > 4096 || !fs.readFileSync(marker, 'utf8').split(/\r?\n/u).includes(launchLine)) throw new Error();
    return { executable, args: ['--expose-internals', path.join(resources, entry), '--profile', 'cti', '--json', '-'] };
  } catch {
    throw new Error('未执行：未找到受支持的 DeepSeek Harness 桌面版命令行入口，请检查本机安装。');
  }
}
