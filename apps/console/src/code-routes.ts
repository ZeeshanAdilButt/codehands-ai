import { resolve } from 'node:path'
import { Hono } from 'hono'
import { requestFields, type Env } from '@ap/control-api'
import { can } from '@ap/services'
import type { ComponentRegistry, WorkflowIR } from '@ap/core'
import { clientSlug, explainFile, explainFiles, folderFile, listFolder, readClientIr, readFolderFile, type FolderFile } from '@ap/builder'
import { z } from 'zod'
import type { ConsoleContext } from './context.ts'
import { HttpError } from './errors.ts'
import { getCode } from './get-code.ts'
import type { Installed } from './launcher.ts'
import { fromThisComputer } from './this-computer.ts'

/** What the routes of a client folder share (`builderRoutes` makes them). Each one works in the workspace of the request. */
export interface FolderTools {
  tenant: () => string
  /** The workspace's folder that holds the client folders. */
  workspaceDir: () => string
  clientDir: (name: string) => string
  needClient: (name: string) => void
  componentsOf: (name: string) => ComponentRegistry
  loadOwn: (name: string) => Promise<unknown>
  /** The client folder that holds this workflow, by the workflow's name. */
  folderOf: (workflow: string) => string | undefined
}

const PROGRAMS = ['folder', 'editor', 'claude', 'codex'] as const

/** The Code tab: the real files of a workflow, which step each belongs to, and opening them in a program on this computer. */
export function codeRoutes(c: ConsoleContext, h: FolderTools) {
  const api = new Hono<Env>()
  const env = () => c.projects.gitEnv ?? c.env

  let found: { at: number; programs: Installed } | undefined
  const programs = () => {
    if (!found || Date.now() - found.at > 30_000) found = { at: Date.now(), programs: c.launcher.installed(env()) }
    return found.programs
  }

  /** The code of each folder as it was last loaded, so a change made in an editor is taken in once. */
  const loaded = new Map<string, string>()
  const takeIn = (name: string, files: FolderFile[], ctx: Parameters<typeof requestFields>[0]) => {
    const key = [c.projects.tag() ?? '', h.tenant(), clientSlug(name)].join('|')
    const now = files.filter((f) => f.path.startsWith('components/') || f.path.startsWith('schemas/')).map((f) => `${f.path} ${f.size} ${f.changedAt}`).join('\n')
    if (loaded.get(key) === now) return
    loaded.set(key, now)
    // not waited for: the list is shown at once, and the next look at the workflow has the new check
    void h.loadOwn(name).catch((e) => c.p.log.warn('the changed code of a client folder could not be loaded', requestFields(ctx, e, 500)))
  }

  api.get('/workflows/:name/folder', (ctx) => ctx.json({ folder: h.folderOf(ctx.req.param('name')) ?? null }))

  /** One at a time for each workflow, so pressing the button twice does not make two folders. */
  const making = new Map<string, ReturnType<typeof getCode>>()
  api.post('/workflows/:name/folder', async (ctx) => {
    const name = ctx.req.param('name')
    const key = JSON.stringify([c.projects.tag() ?? '', h.tenant(), name])
    const run = making.get(key) ?? getCode(c, h, name).finally(() => making.delete(key))
    making.set(key, run)
    return ctx.json(await run, 201)
  })

  api.get('/clients/:name/files', (ctx) => {
    const name = ctx.req.param('name')
    h.needClient(name)
    const files = listFolder(h.clientDir(name))
    takeIn(name, files, ctx)
    let ir: WorkflowIR | undefined
    let problem: string | undefined
    try {
      ir = readClientIr(h.workspaceDir(), name)
    } catch (e) {
      problem = (e as Error).message
    }
    const explained = explainFiles(ir, h.componentsOf(name), files.map((f) => f.path))
    return ctx.json({
      name: clientSlug(name),
      workflow: ir?.workflow ?? null,
      problem,
      folder: resolve(h.clientDir(name)),
      // only the owner, and only on the computer the console runs on
      open: can(ctx.get('role'), 'programs.open') && fromThisComputer(ctx) ? { folder: true, ...programs() } : null,
      files: files.map((f, i) => ({ ...f, what: explained.files[i].what, steps: explained.files[i].steps })),
      steps: explained.steps,
    })
  })

  api.get('/clients/:name/file', (ctx) => {
    const name = ctx.req.param('name')
    const path = ctx.req.query('path') ?? ''
    h.needClient(name)
    // the same answer for a path outside, a hidden file and a link: none of them is a file of the workflow
    if (path.split(/[\\/]/).some((p) => p.startsWith('.')) || /^([a-z]:|[\\/])/i.test(path)) throw new HttpError(403, 'That path is outside the client folder.')
    const file = readFolderFile(h.clientDir(name), path)
    if (!file) throw new HttpError(404, 'No such file.')
    return ctx.json({ ...file, what: explainFile(path) })
  })

  api.post('/clients/:name/open', async (ctx) => {
    if (!fromThisComputer(ctx)) throw new HttpError(403, 'Programs are opened only on the computer the console runs on.')
    const name = ctx.req.param('name')
    h.needClient(name)
    const b = z.object({ program: z.enum(PROGRAMS), path: z.string().optional() }).parse(await ctx.req.json().catch(() => ({})))
    const root = resolve(h.clientDir(name))
    if (b.program === 'folder') c.launcher.openFolder(root)
    else if (b.program === 'editor') {
      const file = b.path === undefined ? undefined : folderFile(root, b.path)
      if (b.path !== undefined && !file) throw new HttpError(404, 'No such file.')
      c.launcher.openEditor(root, file, env())
    } else if (b.program === 'claude') c.launcher.openClaude(root, env())
    else await c.launcher.openCodex(root, env())
    return ctx.json({ ok: true })
  })

  return api
}
