import * as esbuild from 'esbuild';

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

console.log('Built daemon, memory optimizer, memory item, sticker semantic, memory layout migration, workspace cleanup, skill lifecycle, scheduled task, and Codex model catalog CLI bundles');
