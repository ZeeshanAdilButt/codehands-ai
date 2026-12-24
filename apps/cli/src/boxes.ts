import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { closeBoxes, isolatedImporter, limitsFrom, loadClientComponents, preflight, setComponentImporter } from '@ap/builder'
import type { Platform } from '@ap/control-api'

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))

/**
 * The boxes of the client folders, on a server: `AP_CLIENTS_DIR/<workspace>/<name>/components/...`. Only deployments
 * that hold no code of their own (made before it was stored) run from them, each from its own folder. Each box runs in a
 * process of its own and is known only to its workspace. There is no switch to run them inside the server: one that
 * cannot be run apart does not load, and the log says why.
 */
export async function loadServerBoxes(p: Pick<Platform, 'registry' | 'log' | 'useMountedFolders'>, env: Record<string, string | undefined>): Promise<{ close(): void }> {
  const dir = env.AP_CLIENTS_DIR
  if (!dir) return { close: () => {} }
  if (!existsSync(dir)) {
    p.log.warn('AP_CLIENTS_DIR does not exist, so no client boxes are loaded', { dir })
    return { close: () => {} }
  }
  preflight() // also takes the server's own node option out of what the programs it starts inherit
  // the client folders are mounted read only; descriptions of boxes are kept here while this process lives
  const cacheDir = mkdtempSync(join(tmpdir(), 'ap-boxes-'))
  setComponentImporter(isolatedImporter({ repoRoot, zodDir: join(repoRoot, 'node_modules', 'zod'), cacheDir, limits: limitsFrom(env) }))
  for (const w of readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory())) {
    const report = await loadClientComponents(join(dir, w.name), p.registry.scoped(w.name), undefined, (client) => p.registry.folder(w.name, `clients/${w.name}/${client}`))
    for (const f of report.failed) p.log.warn('a client box could not be loaded, so it is not available', { workspace: w.name, file: f.file, error: f.error })
    if (report.loaded.length) p.log.info('client boxes loaded', { workspace: w.name, boxes: report.loaded.join(', ') })
  }
  p.useMountedFolders()
  return {
    close: () => {
      closeBoxes()
      setComponentImporter(undefined)
      rmSync(cacheDir, { recursive: true, force: true })
    },
  }
}
