import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig, loadEnv } from 'vite'
import { configured, ingestion } from './csp.ts'

const path = (name: string) => fileURLToPath(new URL(name, import.meta.url))
const dist = path('../../site/dist/')
export default defineConfig(({ mode }) => {
  const enabled = configured(loadEnv(mode, path('.')).VITE_PUBLIC_POSTHOG_TOKEN)
  return {
    root: path('.'),
    publicDir: path('../../site/public'),
    build: {
      outDir: dist, emptyOutDir: true,
      lib: { entry: path('page/site-analytics.ts'), formats: ['es'], fileName: () => 'analytics.js', cssFileName: 'analytics' },
    },
    plugins: [{
      name: 'optional-site-analytics',
      writeBundle() {
        if (!enabled) return
        const index = readFileSync(dist + 'index.html', 'utf8')
        writeFileSync(dist + 'index.html', index.replace('</head>', '<link rel="stylesheet" href="/analytics.css">\n<script type="module" src="/analytics.js"></script>\n</head>'))
        const headers = readFileSync(dist + '_headers', 'utf8')
        writeFileSync(dist + '_headers', headers.replace("connect-src 'self';", `connect-src 'self' ${ingestion};`))
      },
    }],
  }
})
