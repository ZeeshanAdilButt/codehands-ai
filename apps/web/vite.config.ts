import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import { configured, csp } from './csp.ts'

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url)).split(sep).join('/')
const repo = here('../../')
const inRepo = (file: string) => relative(repo, file).split(sep).join('/')

/** Each Node module the server names, and the file that stands in for it. */
const NODE: Record<string, string> = {
  fs: 'fs', 'fs/promises': 'fs-promises', path: 'path', crypto: 'crypto', buffer: 'buffer', async_hooks: 'async-hooks',
  child_process: 'small', dns: 'small', 'dns/promises': 'small', events: 'small', http: 'small', https: 'small', module: 'small', net: 'small', os: 'small', tls: 'small', url: 'small', util: 'small',
}
/** Libraries that need a computer or a server of their own. See node/left-out.ts. */
const LEFT_OUT = /^(esbuild|typescript|pg|mysql2|mssql|imapflow|nodemailer|mailparser|@modelcontextprotocol\/sdk|@hono\/node-server)(\/|$)/

function serverInBrowser(): Plugin {
  const files = '\0repo-files'
  return {
    name: 'server-in-browser',
    enforce: 'pre',
    /** The empty database that worker/pglite.ts copies, made by the same PGlite that opens it. */
    async buildStart() {
      const file = here('node_modules/.cache/empty-database.data')
      const { version } = JSON.parse(readFileSync(`${repo}node_modules/@electric-sql/pglite/package.json`, 'utf8'))
      const made = `${file}.version`
      if (existsSync(file) && existsSync(made) && readFileSync(made, 'utf8') === version) return
      const { PGlite } = await import('@electric-sql/pglite')
      const db = await PGlite.create()
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, new Uint8Array(await (await db.dumpDataDir('gzip')).arrayBuffer()))
      writeFileSync(made, version)
      await db.close()
    },
    async resolveId(id, importer, o) {
      if (id === 'virtual:repo-files') return files
      const node = id.startsWith('node:') ? id.slice(5) : NODE[id] ? id : undefined
      if (node) {
        if (!NODE[node]) this.error(`${importer} uses node:${node}, which has no stand-in in apps/web/node`)
        return here(`node/${NODE[node]}.ts`)
      }
      if (LEFT_OUT.test(id)) return '\0left-out'
      // the database is opened by a wrapper that knows the browser's storage; the wrapper itself gets the real one
      if (id === '@electric-sql/pglite' && importer && !importer.includes('/apps/web/')) return here('worker/pglite.ts')
      if (id === 'pdfjs-dist/legacy/build/pdf.mjs' && importer && !importer.includes('/apps/web/')) return here('worker/pdf.ts')
      // the build of LangGraph that does not ask for Node's async context
      if (id === '@langchain/langgraph') return this.resolve('@langchain/langgraph/web', importer, o)
    },
    load(id) {
      if (id === '\0left-out') return { code: `export { default, __moduleExports } from ${JSON.stringify(here('node/left-out.ts'))}`, syntheticNamedExports: '__moduleExports' }
      if (id !== files) return
      // the samples are read from their folders at run time, and the Code tab shows the source of the steps
      const list = execFileSync('git', ['ls-files', 'blueprints', 'packages/components/src', 'packages/adapters/src/runner/fake-agent.mjs'], { cwd: repo, encoding: 'utf8' }).split('\n').filter((f) => f && !/(^|\/)(test|tests)\/.*\.ts$/.test(f))
      const text: Record<string, string> = {}
      const bytes: Record<string, string> = {}
      for (const f of list) {
        this.addWatchFile(repo + f)
        if (/\.(pdf|xlsx|docx|png|jpg)$/.test(f)) bytes[f] = readFileSync(repo + f).toString('base64')
        else text[f] = readFileSync(repo + f, 'utf8')
      }
      return `export const text = ${JSON.stringify(text)}\nexport const bytes = ${JSON.stringify(bytes)}`
    },
    transform(code, id) {
      const file = id.split('?')[0]!
      // the browser build of this Word reader takes the same bytes under another name than the one the server uses
      if (file.endsWith('/mammoth/browser/unzip.js')) return { code: code.replaceAll('options.arrayBuffer', '(options.arrayBuffer || options.buffer)'), map: null }
      if (!file.startsWith(repo) || file.includes('/node_modules/') || file.includes('/apps/web/') || !code.includes('import.meta.url')) return
      // the server finds its own files from here, and in the browser they are under /repo (node/fs.ts)
      return { code: code.replaceAll('import.meta.url', JSON.stringify(`file:///repo/${inRepo(file)}`)), map: null }
    },
  }
}

const pkgs = ['core', 'ports', 'runtime', 'adapters', 'services', 'quality', 'components', 'connectors', 'documents', 'blueprints', 'ai-providers', 'builder']
const alias = [
  ...pkgs.map((p) => ({ find: `@ap/${p}`, replacement: here(`../../packages/${p}/src/index.ts`) })),
  { find: '@ap/console', replacement: here('../console/src/index.ts') },
  { find: '@ap/control-api', replacement: here('../control-api/src/index.ts') },
]

/** The page carries the policy itself, for a host that sends no headers. Workers take theirs from the header alone (dist/_headers). Cloudflare compresses text only, and the database's files are 11 MB: so they are sent as text. */
const policy = (analytics: boolean): Plugin => ({
  name: 'policy',
  apply: 'build',
  transformIndexHtml: () => [{ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: csp({ meta: true, analytics }) }, injectTo: 'head-prepend' }],
  generateBundle() {
    this.emitFile({ type: 'asset', fileName: '_headers', source: `/*\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: no-referrer\n  Permissions-Policy: camera=(), geolocation=()\n  Strict-Transport-Security: max-age=31536000\n/index.html\n  Content-Security-Policy: ${csp({ analytics })}\n/\n  Content-Security-Policy: ${csp({ analytics })}\n  Cache-Control: public, max-age=0, must-revalidate, no-transform\n/assets/*\n  Content-Security-Policy: ${csp()}\n  Cache-Control: public, max-age=31536000, immutable\n/assets/*.data\n  Content-Type: text/plain\n` })
  },
})

export default defineConfig(({ mode }) => ({
  root: here('.'),
  // so the folder can be served from any address
  base: './',
  plugins: [serverInBrowser(), react(), policy(configured(loadEnv(mode, here('.')).VITE_PUBLIC_POSTHOG_TOKEN))],
  resolve: { alias },
  worker: { format: 'es', plugins: () => [serverInBrowser()] },
  optimizeDeps: { exclude: ['@electric-sql/pglite'] },
  build: { target: 'es2022', outDir: 'dist', emptyOutDir: true, assetsInlineLimit: 0, chunkSizeWarningLimit: 4000 },
}))
