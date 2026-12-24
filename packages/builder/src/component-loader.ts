import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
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

function buildError(e: unknown): never {
  const msg = (e as { errors?: { text: string; location?: { file: string; line: number } | null }[] }).errors
    ?.slice(0, 3)
    .map((x) => `${x.text}${x.location ? ` (${x.location.file}:${x.location.line})` : ''}`)
    .join('; ')
  throw new Error(msg || (e as Error).message)
}

/**
 * A box as one self-contained module, for a process that may read no file: its own files, the shapes it shares, zod and
 * the platform packages, all inside; only `node:` imports stay outside. Nothing runs here. The box's own files may
 * import only what is inside the client's folder, and every file that is read is checked again, so a bundle can never
 * carry a server file into the box.
 */
export async function bundleBox(file: string, o: { repoRoot: string; zodDir: string }): Promise<string> {
  const esbuild = await import('esbuild')
  const real = (p: string) => realpathSync.native(p)
  // <client>/components/<folder>/<name>/component.ts
  const client = real(resolve(file, '../../../..'))
  const inClient = (p: string) => p.startsWith(client + sep)
  const source = (name: string) => join(o.repoRoot, 'packages', name, 'src', 'index.ts')
  // the only places a file of a bundle may come from: the client's folder, the platform's packages, zod and yaml
  const roots = [client, ...['core', 'components', 'ports'].map((n) => join(o.repoRoot, 'packages', n, 'src')), o.zodDir, join(o.repoRoot, 'node_modules', 'yaml')].filter(existsSync).map(real)
  const SEEN = Symbol()
  const built = await esbuild
    .build({
      stdin: { contents: `import * as m from ${JSON.stringify(resolve(file))}; import { z } from 'zod'; export { m, z }`, resolveDir: dirname(file), loader: 'js' },
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      target: 'node22',
      logLevel: 'silent',
      absWorkingDir: dirname(file),
      tsconfigRaw: '{}',
      // the bundle is loaded from memory, where there is no real address to give
      define: { 'import.meta.url': '"file:///C:/box/box.mjs"' },
      plugins: [
        {
          name: 'box',
          setup(b) {
            // every file that is read passes here, also the ones esbuild finds by itself for a patterned import
            b.onLoad({ filter: /.*/, namespace: 'file' }, (a) => {
              const found = real(a.path)
              if (!roots.some((r) => found === r || found.startsWith(r + sep))) return { errors: [{ text: `takes in "${basename(a.path)}", which is outside the client's folder` }] }
              if (inClient(found) && a.with.type && a.with.type !== 'json') return { errors: [{ text: `"${basename(a.path)}" may not be read as ${a.with.type}: a component takes in code and JSON only` }] }
              return undefined
            })
            b.onResolve({ filter: /.*/ }, async (a) => {
              if (a.pluginData === SEEN || a.kind === 'entry-point') return
              const own = isAbsolute(a.importer) && inClient(real(a.importer))
              const platform = /^@ap\/(core|components|ports)$/.exec(a.path)
              if (platform) return { path: source(platform[1]) }
              const zod = /^zod($|\/)/.test(a.path)
              if (zod || (!own && a.path === 'yaml')) return b.resolve(a.path, { kind: a.kind, resolveDir: zod ? dirname(o.zodDir) : o.repoRoot, pluginData: SEEN })
              if (!own) return
              if (isBuiltin(a.path) || a.path.startsWith('node:')) return { path: a.path, external: true }
              if (!a.path.startsWith('.') && !isAbsolute(a.path)) return { errors: [{ text: `imports "${a.path}": components may import zod, @ap/core, @ap/components, @ap/ports and their own files, nothing else` }] }
              const found = await b.resolve(a.path, { kind: a.kind, resolveDir: a.resolveDir, pluginData: SEEN })
              if (!found.errors.length && !inClient(real(found.path))) return { errors: [{ text: `imports "${a.path}", which is outside the client's folder` }] }
              return found
            })
          },
        },
      ],
    })
    .catch(buildError)
  return built.outputFiles[0].text
}

export function esbuildImporter(o: { cacheDir: string }): ComponentImporter {
  return async (file) => {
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
      absWorkingDir: dirname(file),
      tsconfigRaw: '{}', // never read the project's tsconfig (its paths are for the type checker, not for loading)
      loader: { '.ts': 'ts' },
      plugins: [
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
    }).catch(buildError)
    const text = built.outputFiles[0].text
    mkdirSync(o.cacheDir, { recursive: true })
    const out = join(o.cacheDir, createHash('sha1').update(file).update(text).digest('hex').slice(0, 16) + '.mjs')
    writeFileSync(out, text)
    return import(/* @vite-ignore */ pathToFileURL(out).href)
  }
}
