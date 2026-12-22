import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  worker: {
    format: 'es',
  },
  build: {
    outDir: 'dist/web',
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (/\/(?:remark-|micromark|mdast-|hast-|react-markdown|unified)/u.test(id)) return 'markdown';
          // Let Rollup keep @pierre/diffs, shiki, and @shikijs/* split along their own
          // dynamic import boundaries so grammars, themes, and backends load on demand.
        },
        onlyExplicitManualChunks: true,
      },
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:4173',
    },
  },
});
