import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('..', import.meta.url));
const directory = path.join(root, 'dist'), output = path.join(directory, 'isolated-mcp-worker.cjs');
fs.mkdirSync(directory, { recursive: true });
for (const file of [directory, output]) {
  try { if (fs.lstatSync(file).isSymbolicLink()) throw new Error('isolated_mcp_distribution_symlink'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}
await esbuild.build({ entryPoints: [path.join(root, 'src/isolated-mcp-worker.ts')], bundle: true,
  platform: 'node', format: 'cjs', target: 'node20', outfile: output, external: ['node:*'] });
console.log('Built private isolated MCP exchange worker');
