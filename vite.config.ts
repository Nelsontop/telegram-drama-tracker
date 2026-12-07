import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Frontend source lives in web/, build output is consumed by the Fastify server
// from public/ (single-container deployment, see docs/nas-drama-system-plan.md §10).
//
// Chunking is three layers, from longest-lived to shortest-lived:
//   1. `react-vendor` — react/react-dom/scheduler. It changes only on a React
//      upgrade, so it earns its own long-cache URL instead of being invalidated
//      every time app code changes.
//   2. the entry — shell, boot API, router. Everything a logged-out or
//      first-paint visitor needs, nothing more.
//   3. route chunks — `React.lazy` in `web/src/App.tsx`; a page module and its
//      transitive imports load only when that route renders.
export default defineConfig({
  root: 'web',
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: '../public',
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'react-vendor';
          return undefined;
        },
      },
    },
  },
});
