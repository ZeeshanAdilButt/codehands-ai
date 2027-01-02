// Builds the app folder (the "stage"): everything the packaged Code Hands AI needs, with no source checkout.
//   node apps/desktop/scripts/build.mjs [--stage DIR] [--skip-web]
// Result: <stage>/ with package.json, main.cjs, preload.cjs, server.mjs, web/, repo/, tools/, node_modules/.
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rewriteImportMetaUrl } from './import-meta-url.mjs'
import { licenceForBuild } from './licence-build.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const desktop = resolve(here, '..')
const root = resolve(desktop, '..', '..')
const arg = (n) => {
  const i = process.argv.indexOf(`--${n}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const stage = resolve(arg('stage') ?? join(desktop, '.build', 'stage'))
const fwd = (p) => p.replace(/\\/g, '/')

const seller = licenceForBuild(process.env)

const step = (m) => console.log(`\n== ${m}`)

// 1. the web app
if (!process.argv.includes('--skip-web')) {
  step('Build the console web app')
  const vite = join(realpathSync(join(root, 'apps', 'console', 'node_modules', 'vite')), 'bin', 'vite.js')
  execFileSync(process.execPath, [vite, 'build'], { cwd: join(root, 'apps', 'console'), stdio: 'inherit' })
}
if (!existsSync(join(root, 'apps', 'console', 'dist', 'index.html'))) throw new Error('apps/console/dist is missing')

rmSync(stage, { recursive: true, force: true })
mkdirSync(stage, { recursive: true })

// 2. the bundles. Files that read their own folder through import.meta.url (the blueprints, the demo emails, the fake agent)
//    get a path inside the app's repo/ folder instead, which holds the same layout as the repository.
step('Bundle the server, the shell and the preload')
const importMetaUrl = {
  name: 'import-meta-url',
  setup(b) {
    b.onLoad({ filter: /\.ts$/ }, (a) => {
      const rel = fwd(relative(root, a.path))
      if (rel.startsWith('..') || rel.includes('node_modules') || rel.startsWith('apps/desktop/')) return undefined
      const text = readFileSync(a.path, 'utf8')
      if (!text.includes('import.meta.url')) return undefined
      return { contents: rewriteImportMetaUrl(text, `(globalThis.__JIFFY_APP_ROOT + ${JSON.stringify(rel)})`), loader: 'ts', resolveDir: dirname(a.path) }
    })
  },
}
const common = { bundle: true, platform: 'node', target: 'node22', logLevel: 'warning', sourcemap: false, legalComments: 'none' }
await build({
  ...common,
  entryPoints: [join(desktop, 'src', 'server-main.ts')],
  outfile: join(stage, 'server.mjs'),
  format: 'esm',
  plugins: [importMetaUrl],
  // pglite loads its own wasm files; esbuild is the component loader; pg-native is an optional extra of pg
  external: ['@electric-sql/pglite', 'esbuild', 'pg-native', 'cloudflare:sockets'],
  banner: {
    js: [
      "import { createRequire as __jiffyCreateRequire } from 'node:module';",
      'globalThis.require ??= __jiffyCreateRequire(import.meta.url);',
      "globalThis.__JIFFY_APP_ROOT = new URL('./repo/', import.meta.url).href;",
    ].join('\n'),
  },
})
await build({ ...common, entryPoints: [join(desktop, 'src', 'main.ts')], outfile: join(stage, 'main.cjs'), format: 'cjs', external: ['electron'] })
await build({ ...common, entryPoints: [join(desktop, 'src', 'preload.ts')], outfile: join(stage, 'preload.cjs'), format: 'cjs', external: ['electron'] })

// 3. files
step('Copy the web app, the shipped data and the tools')
const copy = (from, to, filter) => cpSync(from, join(stage, to), { recursive: true, dereference: true, filter })
copy(join(root, 'apps', 'console', 'dist'), 'web')
copy(join(desktop, 'status.html'), 'status.html')
copy(join(desktop, 'assets', 'icon.png'), 'icon.png')
copy(join(desktop, 'assets', 'tray.png'), 'tray.png')
// the same layout as the repository, for the files the code reads at run time
const notModules = (p) => !/[\\/](node_modules|\.data|dist)([\\/]|$)/.test(p)
for (const d of ['blueprints', 'fixtures', 'packages/components/src', 'packages/core/src', 'packages/ports/src', 'packages/documents/python']) copy(join(root, d), join('repo', d), notModules)
copy(join(root, 'packages', 'adapters', 'src', 'runner', 'fake-agent.mjs'), 'repo/packages/adapters/src/runner/fake-agent.mjs')

const real = (p) => realpathSync(p)
// the folder of an installed package, found the way Node does (some packages hide package.json from require.resolve)
const pkgDir = (dir, name) => {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, 'node_modules', name, 'package.json'))) return join(d, 'node_modules', name)
    if (dirname(d) === d) throw new Error(`${name} is not installed (looked up from ${dir})`)
  }
}
const nm = (name, from) => copy(real(from), join('node_modules', name))
nm('@electric-sql/pglite', pkgDir(root, '@electric-sql/pglite'))
// pdf.js loads its worker from beside the bundle; without it every PDF fails
copy(join(real(pkgDir(join(root, 'packages', 'documents'), 'pdfjs-dist')), 'legacy', 'build', 'pdf.worker.min.mjs'), 'pdf.worker.mjs')
nm('zod', pkgDir(root, 'zod')) // vendored into each project as its copy of zod
// The isolated box loader resolves and allows YAML under repoRoot/node_modules.
// The packaged repoRoot is stage/repo, one level below the server bundle.
copy(real(pkgDir(root, 'yaml')), join('repo', 'node_modules', 'yaml'))
const esb = real(pkgDir(join(root, 'packages', 'builder'), 'esbuild'))
nm('esbuild', esb)
nm('@esbuild/win32-x64', join(dirname(esb), '@esbuild', 'win32-x64'))
// the type checker: the native tsc and the lib files it needs beside it
const ts = real(pkgDir(root, 'typescript'))
copy(join(dirname(ts), '@typescript', 'typescript-win32-x64', 'lib'), join('tools', 'tsc', 'lib'))

const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
writeFileSync(
  join(stage, 'package.json'),
  JSON.stringify({ name: 'jiffy-ai', productName: 'Code Hands AI', version: rootPkg.version, description: 'Code Hands AI desktop app', main: 'main.cjs', private: true, jiffy: { built: new Date().toISOString(), pnpm: rootPkg.packageManager } }, null, 2) + '\n',
)

if (seller) writeFileSync(join(stage, 'licence.json'), JSON.stringify(seller, null, 2) + '\n')
console.log(seller ? `Licences are sold through Polar (${seller.JIFFY_POLAR_SERVER}).` : 'No licence is sold: JIFFY_POLAR_ORGANIZATION is not set.')

const size = (d) => readdirSync(d, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? size(join(d, e.name)) : statSync(join(d, e.name)).size), 0)
console.log(`\nStage ready: ${stage} (${Math.round(size(stage) / 1e6)} MB)`)
