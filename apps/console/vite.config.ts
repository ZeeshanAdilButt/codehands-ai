import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The console is served by apps/console/src/main.ts. For development, `pnpm console:dev` runs Vite and
// forwards /v1 and /api to the console server on 8788.
export default defineConfig({
  root: 'web',
  plugins: [react()],
  // one stylesheet: the order of the rules must not depend on which part of the page is loaded first
  build: { outDir: '../dist', emptyOutDir: true, sourcemap: false, cssCodeSplit: false, chunkSizeWarningLimit: 900 },
  server: { port: 5188, proxy: { '/v1': 'http://127.0.0.1:8788', '/api': 'http://127.0.0.1:8788', '/healthz': 'http://127.0.0.1:8788' } },
})
