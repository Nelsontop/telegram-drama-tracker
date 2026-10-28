import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Frontend source lives in web/, build output is consumed by the Fastify server
// from public/ (single-container deployment, see docs/nas-drama-system-plan.md §10).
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
  },
});
