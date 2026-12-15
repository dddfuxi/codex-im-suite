import * as esbuild from 'esbuild';
import { copyFileSync } from 'node:fs';
await import('./build-windows-isolation.mjs');
await import('./build-isolated-mcp.mjs');

const sharedExternals = [
  // SDKs must stay external because they resolve their own CLI/runtime files.
  '@anthropic-ai/claude-agent-sdk',
  '@openai/codex-sdk',
  'bufferutil', 'utf-8-validate', 'zlib-sync', 'erlpack',
  'fs', 'path', 'os', 'crypto', 'http', 'https', 'net', 'tls',
  'stream', 'events', 'url', 'util', 'child_process', 'worker_threads',
  'node:*',
];

const sharedBanner = { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" };

await esbuild.build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: 'dist/daemon.mjs',
  external: sharedExternals,
  banner: sharedBanner,
});
copyFileSync(new URL('../../../scripts/export-glb-asset-package.py', import.meta.url),
  new URL('../dist/export-glb-asset-package.py', import.meta.url));

await esbuild.build({
  entryPoints: ['src/local-isolation-check-cli.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: 'dist/local-isolation-check-cli.mjs',
  external: sharedExternals,
  banner: sharedBanner,
});

await esbuild.build({
  entryPoints: ['src/memory-optimizer-cli.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: 'dist/memory-optimizer-cli.mjs',
  external: sharedExternals,
  banner: sharedBanner,
});

await esbuild.build({
  entryPoints: ['src/skill-lifecycle-cli.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: 'dist/skill-lifecycle-cli.mjs',
  external: sharedExternals,
  banner: sharedBanner,
});

await esbuild.build({
  entryPoints: ['src/codex-model-catalog-cli.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: 'dist/codex-model-catalog-cli.mjs',
  external: sharedExternals,
  banner: sharedBanner,
});

await esbuild.build({
  entryPoints: ['src/memory-layout-migration-cli.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: 'dist/memory-layout-migration-cli.mjs',
  external: sharedExternals,
  banner: sharedBanner,
});

await esbuild.build({
  entryPoints: ['src/scheduled-task-cli.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: 'dist/scheduled-task-cli.mjs',
  external: sharedExternals,
  banner: sharedBanner,
});

await esbuild.build({
  entryPoints: ['src/memory-item-cli.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: 'dist/memory-item-cli.mjs',
  external: sharedExternals,
  banner: sharedBanner,
});

await esbuild.build({
  entryPoints: ['src/sticker-semantic-cli.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: 'dist/sticker-semantic-cli.mjs',
  external: sharedExternals,
  banner: sharedBanner,
});

await esbuild.build({
  entryPoints: ['src/cleanup-cli.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: 'dist/cleanup-cli.mjs',
  external: sharedExternals,
  banner: sharedBanner,
});

await esbuild.build({
  entryPoints: ['src/workflow-control-cli.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: 'dist/workflow-control-cli.mjs',
  external: sharedExternals,
  banner: sharedBanner,
});

await esbuild.build({
  entryPoints: ['src/speech/speech-control-cli.ts'], bundle: true, platform: 'node', format: 'esm',
  target: 'node20', outfile: 'dist/speech-control-cli.mjs', external: sharedExternals, banner: sharedBanner,
});
copyFileSync(new URL('../src/speech/managed-dependencies.json', import.meta.url),
  new URL('../dist/speech-managed-dependencies.json', import.meta.url));

await esbuild.build({
  entryPoints: ['src/mcp-credential-status-cli.ts'], bundle: true, platform: 'node', format: 'esm',
  target: 'node20', outfile: 'dist/mcp-credential-status-cli.mjs', external: sharedExternals, banner: sharedBanner,
});

await esbuild.build({
  entryPoints: ['src/usage-control-cli.ts'], bundle: true, platform: 'node', format: 'esm',
  target: 'node20', outfile: 'dist/usage-control.mjs', external: sharedExternals, banner: sharedBanner,
});

await esbuild.build({
  entryPoints: ['src/model-api-control-cli.ts'], bundle: true, platform: 'node', format: 'esm',
  target: 'node20', outfile: 'dist/model-api-control-cli.mjs', external: sharedExternals, banner: sharedBanner,
});
await esbuild.build({
  entryPoints: ['src/workspace-review-panel-cli.ts'], bundle: true, platform: 'node', format: 'esm',
  target: 'node20', outfile: 'dist/workspace-review-panel-cli.mjs', external: sharedExternals, banner: sharedBanner,
});
await esbuild.build({
  entryPoints: ['src/mcp-credential-set-cli.ts'], bundle: true, platform: 'node', format: 'esm',
  target: 'node20', outfile: 'dist/mcp-credential-set-cli.mjs', external: sharedExternals, banner: sharedBanner,
});
console.log('Built daemon and Runtime control CLI bundles');
