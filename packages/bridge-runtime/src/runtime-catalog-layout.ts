import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const RUNTIME_CATALOG_PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function isFile(file: string): boolean {
  return fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true;
}

function isInstalledRuntime(root: string): boolean {
  const skills = path.dirname(root);
  const tool = path.dirname(skills);
  return path.basename(root).toLowerCase() === 'claude-to-im'
    && path.basename(skills).toLowerCase() === 'skills'
    && ['.codex', '.claude'].includes(path.basename(tool).toLowerCase());
}

/** Select catalog ownership from the executing distribution, not from cwd or a nearby checkout. */
export function resolveRuntimeCatalogLayout(runtimeRoot = RUNTIME_CATALOG_PACKAGE_ROOT, explicitRoot = process.env.CODEX_IM_SUITE_ROOT) {
  const root = path.resolve(runtimeRoot);
  const isSuite = (candidate: string) => isFile(path.join(candidate, 'suite.manifest.json'));
  const configured = explicitRoot?.trim();
  const companion = configured && path.isAbsolute(configured) && isSuite(configured) ? path.resolve(configured) : undefined;
  if (isInstalledRuntime(root)) return {
    resourceRoot: companion ?? root,
    mcpDirectory: path.join(root, 'mcp.d'),
    configDirectory: path.join(root, 'config'),
  };

  const packages = path.dirname(root);
  const parent = path.dirname(packages);
  const ownSuite = path.basename(root).toLowerCase() === 'bridge-runtime' && path.basename(packages).toLowerCase() === 'packages' && isSuite(parent)
    ? parent : undefined;
  const ownPortable = ownSuite && isFile(path.join(ownSuite, 'CodexImSuiteControlPanel.exe'));
  const suite = (ownPortable ? ownSuite : companion ?? ownSuite) ?? root;
  return {
    resourceRoot: suite,
    mcpDirectory: path.join(suite, 'config', 'mcp.d'),
    configDirectory: path.join(suite, 'config'),
  };
}
