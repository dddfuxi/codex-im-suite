import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';

const panelVersion = readFileSync(new URL('../CodexImSuite.ControlPanel.csproj', import.meta.url), 'utf8')
  .match(/<Version>(\d+\.\d+\.\d+)<\/Version>/)?.[1];
if (!panelVersion) throw new Error('Missing panel build version');

export default defineConfig({
  base: './',
  define: { __PANEL_VERSION__: JSON.stringify(panelVersion) },
  plugins: [react()],
  build: {
    outDir: '../wwwroot',
    emptyOutDir: true,
    // Keep the framework cacheable across feature-only panel updates.
    rollupOptions: { output: { manualChunks: { react: ['react', 'react-dom/client'] } } },
  },
});
