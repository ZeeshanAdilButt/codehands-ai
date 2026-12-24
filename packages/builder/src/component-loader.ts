import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, posix } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Loader, Plugin } from 'esbuild'
import type { ComponentImporter } from './client.ts'

/**
 * The loader for a component that lives in a project folder.
 *
 * A project has no `node_modules`, and a component imports `zod`, `@ap/core`, `@ap/components` and `@ap/ports`. This loader
 * compiles the component's TypeScript with esbuild (its own files and the relative imports are bundled) and points
 * those four names at the copies the running app already has, so there is exactly one `zod` and one platform in the
 * process. Two copies would make the engine refuse the component's shapes. The same loader runs in the packaged app,
 * in `pnpm start` and in the tests, so a component loads the same way everywhere.
 */
const HOST = '__jiffyHost'

/** Tells the loader which module an import of `name` means. Call once with the app's own copies. */
export function registerHostModules(mods: Record<string, object>) {
  const g = globalThis as Record<string, unknown>
  g[HOST] = { ...((g[HOST] as object | undefined) ?? {}), ...mods }
}

/** The packages a component may import: the ones this loader gives it. */
export const HOST_NAME = /^(zod|@ap\/(core|components|ports))$/

/** Files that are not on disk: every import between them is answered from `files`, and nothing else is ever read. */
function fromMemory(files: Record<string, string>): Plugin {
  const find = (p: string) => [p, p.replace(/\.js$/, '.ts'), ...['.ts', '.tsx', '.js', '.jsx', '.json', '/index.ts', '/index.js'].map((e) => p + e)].find((x) => Object.hasOwn(files, x))
  return {
    name: 'from-memory',
    setup(b) {
      b.onResolve({ filter: /.*/ }, (a) => {
        if (HOST_NAME.test(a.path)) return undefined
        const path = a.kind === 'entry-point' ? find(a.path) : a.path.startsWith('.') ? find(posix.join(posix.dirname(a.importer), a.path)) : undefined
        return path ? { path, namespace: 'memory' } : { errors: [{ text: `"${a.path}" is not part of this deployment.` }] }
      })
      b.onLoad({ filter: /.*/, namespace: 'memory' }, (a) => ({ contents: files[a.path], loader: (/\.(tsx|jsx?|json)$/.exec(a.path)?.[1] ?? 'ts') as Loader }))
    },
  }
}

export const esbuildImporter = (o: { cacheDir: string }): ComponentImporter => (file) => compileComponent(file, o)

/** Compiles one component and imports it: a file on disk, or with `files` one of those. */
export async function compileComponent(file: string, o: { cacheDir: string; files?: Record<string, string>; scope?: string }): Promise<{ default?: unknown } & Record<string, unknown>> {
  const esbuild = await import('esbuild')
  const host = ((globalThis as Record<string, unknown>)[HOST] ?? {}) as Record<string, Record<string, unknown>>
  const built = await esbuild.build({
    entryPoints: [file],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    logLevel: 'silent',
    ...(o.files ? {} : { absWorkingDir: dirname(file) }),
    tsconfigRaw: '{}', // never read the project's tsconfig (its paths are for the type checker, not for loading)
    loader: { '.ts': 'ts' },
    plugins: [
      ...(o.files ? [fromMemory(o.files)] : []),
      {
        name: 'jiffy-host',
        setup(b) {
          b.onResolve({ filter: HOST_NAME }, (a) => ({ path: a.path, namespace: 'jiffy-host' }))
          b.onLoad({ filter: /.*/, namespace: 'jiffy-host' }, (a) => {
            const ns = host[a.path]
            if (!ns) return { errors: [{ text: `${a.path} is not available to components in this app.` }] }
            const names = Object.keys(ns).filter((k) => k !== 'default' && /^[A-Za-z_$][\w$]*$/.test(k))
            // `export { v as catch }` is legal where `export const catch` is not (zod has a `catch`)
            const lines = [`const m = globalThis[${JSON.stringify(HOST)}][${JSON.stringify(a.path)}];`, ...names.map((n, i) => `const v${i} = m[${JSON.stringify(n)}]; export { v${i} as ${n} };`), 'export default m.default ?? m;']
            return { contents: lines.join(String.fromCharCode(10)), loader: 'js' }
          })
        },
      },
    ],
  }).catch((e) => {
    const msg = (e as { errors?: { text: string; location?: { file: string; line: number } | null }[] }).errors
      ?.slice(0, 3)
      .map((x) => `${x.text}${x.location ? ` (${x.location.file}:${x.location.line})` : ''}`)
      .join('; ')
    throw new Error(msg || (e as Error).message)
  })
  const text = built.outputFiles[0].text
  mkdirSync(o.cacheDir, { recursive: true })
  const out = join(o.cacheDir, createHash('sha1').update(`${o.scope ?? ''}|${file}`).update(text).digest('hex').slice(0, 16) + '.mjs')
  writeFileSync(out, text)
  return import(/* @vite-ignore */ pathToFileURL(out).href)
}
