import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  // `pnpm observe` answers these; the page itself is served by Vite while you change it
  server: { port: 8796, proxy: { '/api': 'http://127.0.0.1:8795', '/v1': 'http://127.0.0.1:8795' } },
})
