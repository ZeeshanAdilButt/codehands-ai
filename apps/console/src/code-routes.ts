import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Hono } from 'hono'
import { requestFields, type Env } from '@ap/control-api'
import { can } from '@ap/services'
import { parseWorkflowYaml, type ComponentRegistry, type WorkflowIR } from '@ap/core'
import { changedSinceDeploy, checkClient, clientSlug, explainFile, explainFiles, folderFile, listFolder, readClientIr, readFolderFile, textHash, type CheckLine, type FolderFile, type LoadReport } from '@ap/builder'
import { parse as parseYaml } from 'yaml'
import { z } from 'zod'
import type { ConsoleContext } from './context.ts'
import { HttpError } from './errors.ts'
import { copyStep, getCode } from './get-code.ts'
import type { Installed } from './launcher.ts'
import { STEP_NAME } from './step-source.ts'
import { fromThisComputer } from './this-computer.ts'

/** What the routes of a client folder share (`builderRoutes` makes them). Each one works in the workspace of the request. */
export interface FolderTools {
  tenant: () => string
  /** The workspace's folder that holds the client folders. */
  workspaceDir: () => string
  clientDir: (name: string) => string
  needClient: (name: string) => void
  componentsOf: (name: string) => ComponentRegistry
  loadOwn: (name: string) => Promise<LoadReport>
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

  /** Which files differ from the live version, or from the draft while nothing is live. */
  api.get('/clients/:name/changes', async (ctx) => {
    const name = ctx.req.param('name')
    h.needClient(name)
    const none = () => ctx.json({ since: null, files: {} })
    let ir: WorkflowIR
    try {
      ir = readClientIr(h.workspaceDir(), name)
    } catch {
      return none()
    }
    const s = c.p.services
    const labels = await s.deployments.labels(h.tenant(), ir.workflow)
    const since = labels.live ? 'live' : labels.draft ? 'draft' : undefined
    const bundle = since && (await s.deployments.get(h.tenant(), labels[since].bundleId))
    if (!bundle) return none()
    const root = h.clientDir(name)
    const files = listFolder(root).filter((f) => /^(workflow\.yaml|tables\.yaml|prompts\/.+|schemas\/.+|components\/.+)$/.test(f.path)).flatMap((f) => {
      const read = readFolderFile(root, f.path)
      return read && 'content' in read ? [{ path: f.path, text: read.content }] : []
    })
    const prompts: Record<string, string> = {}
    for (const f of files) {
      const key = /^prompts\/(.+)\.md$/.exec(f.path)?.[1]
      const pinned = key && bundle.tuning.prompts[key]
      const v = pinned && (await s.prompts.versions(h.tenant(), key)).find((x) => x.id === pinned)
      if (key && v) prompts[key] = v.text
    }
    return ctx.json({ since, files: changedSinceDeploy(ir, files, { ir: bundle.ir, nodeConfig: bundle.tuning.nodeConfig, prompts, code: bundle.code }) })
  })

  /** Saves one file of the list. `hash` is what the file held when it was opened: a change made meanwhile in an editor is never lost. */
  api.put('/clients/:name/file', async (ctx) => {
    const name = ctx.req.param('name')
    h.needClient(name)
    const b = z.object({ path: z.string(), content: z.string().max(200_000), hash: z.string() }).parse(await ctx.req.json().catch(() => ({})))
    const root = h.clientDir(name)
    const before = readFolderFile(root, b.path)
    if (!before) throw new HttpError(404, 'No such file.')
    if (!('content' in before)) throw new HttpError(400, 'This file cannot be changed here. Open it in your editor.')
    if (before.hash !== b.hash) throw new HttpError(409, 'This file was changed outside this page while you were editing.', { changed: true })
    if (b.content.includes('\0')) throw new HttpError(400, 'This is not text.')
    const text = b.content.replace(/\r\n/g, '\n')
    try {
      if (b.path === 'workflow.yaml') {
        const now = parseWorkflowYaml(text)
        const had = (() => { try { return readClientIr(h.workspaceDir(), name).workflow } catch { return now.workflow } })()
        if (now.workflow !== had) throw new Error(`the name of the workflow has to stay ${had}, because what is deployed is found by it`)
      } else if (/\.ya?ml$/.test(b.path)) parseYaml(text)
      else if (b.path.endsWith('.json')) JSON.parse(text)
      else if (!text.trim()) throw new Error('the file would be empty')
    } catch (e) {
      throw new HttpError(400, `Not saved: ${(e as Error).message}`)
    }
    // the line endings of the file stay as they are
    const written = before.content.includes('\r\n') ? text.replace(/\n/g, '\r\n') : text
    const step = /^components\/([^/]+\/[^/]+)\/component\.ts$/.exec(b.path)?.[1]
    let checks: CheckLine[] = []
    if (step && STEP_NAME.test(step)) checks = (await c.buildsFor(h.tenant()).saveCode(name, step, written)).checks
    else {
      const full = folderFile(root, b.path)
      if (!full) throw new HttpError(404, 'No such file.')
      writeFileSync(full + '.tmp', written)
      renameSync(full + '.tmp', full)
    }
    const load = /^(components|schemas)\//.test(b.path) ? await h.loadOwn(name) : undefined
    return ctx.json({
      path: b.path, hash: textHash(readFileSync(join(root, ...b.path.split('/')), 'utf8')), checks,
      failed: load?.failed.map((f) => f.error) ?? [], check: checkClient(h.workspaceDir(), name, h.componentsOf(name)),
    })
  })

  api.post('/clients/:name/steps/:id/copy', async (ctx) => {
    const name = ctx.req.param('name')
    h.needClient(name)
    return ctx.json(await copyStep(c, h, name, ctx.req.param('id')), 201)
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
