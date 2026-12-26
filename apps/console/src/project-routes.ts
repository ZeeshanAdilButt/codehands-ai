import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { Hono } from 'hono'
import type { Env } from '@ap/control-api'
import { z } from 'zod'
import { GitError, createGithubRepo, gitCommit, gitIdentity, gitInstalled, gitLog, gitPush, gitStatus, githubState, planGithubRepo, setRepoIdentity, validIdentity, projectSlug, type Identity } from '@ap/builder'
import type { ConsoleContext } from './context.ts'
import { HttpError } from './errors.ts'

const IdentityIn = z.object({ name: z.string().max(200), email: z.string().max(200) }).partial()

/** Where a new project goes unless the owner picks another place. */
export const defaultProjectsLocation = (env: NodeJS.ProcessEnv = process.env) => env.JIFFY_PROJECTS_DIR ?? join(env.USERPROFILE ?? env.HOME ?? homedir(), 'Documents', 'Code Hands AI', 'projects')

/**
 * The Projects area: pick or create the folder the whole console works in, see its repo status, commit what was accepted,
 * and (only when asked) create a GitHub repo or push. Every one of these is a separate click; none runs by itself.
 */
export function projectRoutes(c: ConsoleContext) {
  const api = new Hono<Env>()
  const gitEnv = () => c.projects.gitEnv
  const need = () => {
    if (!c.projects.enabled) throw new HttpError(400, "Projects are part of the desktop app. This console works in the repository's own clients folder.")
  }
  const current = () => {
    need()
    const p = c.projects.current
    if (!p) throw new HttpError(409, 'Open or create a project first.', { noProject: true })
    return p
  }
  const body = async <S extends z.ZodTypeAny>(ctx: { req: { json: () => Promise<unknown> } }, s: S): Promise<z.infer<S>> => s.parse(await ctx.req.json().catch(() => ({})))
  const asHttp = <T>(f: () => Promise<T>) =>
    f().catch((e) => {
      if (e instanceof GitError) throw new HttpError(409, e.message, e.detail ? { detail: e.detail } : {})
      throw e
    })
  const merged = (have: { name?: string; email?: string }, given?: { name?: string; email?: string }) => ({ ...have, ...Object.fromEntries(Object.entries(given ?? {}).filter(([, v]) => !!v)) })
  const NEEDS_ID = 'Git does not know who you are yet. Give your name and email, they are used for the commits.'

  api.get('/', async (ctx) => {
    const cur = c.projects.current
    return ctx.json({
      enabled: c.projects.enabled,
      current: cur ? { name: cur.name, root: cur.root, key: cur.key, blueprint: cur.meta.blueprint ?? null } : null,
      recent: c.projects.enabled ? c.projects.registry.recent() : [],
      defaultLocation: defaultProjectsLocation(c.env),
      git: { installed: gitInstalled({ env: gitEnv() }), identity: await gitIdentity(cur?.root, { env: gitEnv() }) },
    })
  })

  /** Is this folder a project? (The picker shows the name before opening.) */
  api.post('/inspect', async (ctx) => {
    need()
    const b = await body(ctx, z.object({ root: z.string().min(1) }))
    return ctx.json(c.projects.inspect(b.root))
  })

  api.post('/', async (ctx) => {
    need()
    const b = await body(ctx, z.object({ name: z.string().min(1), location: z.string().optional(), blueprint: z.string().optional(), identity: IdentityIn.optional() }))
    if (!projectSlug(b.name)) throw new HttpError(400, 'Give the project a name with letters or digits.')
    if (b.blueprint && !c.blueprints.get(b.blueprint)) throw new HttpError(400, `There is no blueprint called ${b.blueprint}.`)
    const have = await gitIdentity(undefined, { env: gitEnv() })
    if (!validIdentity(merged(have, b.identity))) throw new HttpError(409, NEEDS_ID, { needsIdentity: true, identity: have })
    const p = await asHttp(() => c.projects.create({ name: b.name, location: b.location?.trim() ? resolve(b.location) : defaultProjectsLocation(c.env), blueprint: b.blueprint, identity: b.identity ?? {} }))
    return ctx.json({ project: { name: p.name, root: p.root, key: p.key }, status: await gitStatus(p.root, { env: gitEnv() }), log: await gitLog(p.root, 3, { env: gitEnv() }) }, 201)
  })

  api.post('/open', async (ctx) => {
    need()
    const b = await body(ctx, z.object({ root: z.string().min(1) }))
    const p = await asHttp(() => c.projects.open(b.root))
    return ctx.json({ project: { name: p.name, root: p.root, key: p.key } })
  })

  api.post('/close', (ctx) => {
    need()
    c.projects.close()
    return ctx.json({ ok: true })
  })

  api.post('/forget', async (ctx) => {
    need()
    const b = await body(ctx, z.object({ root: z.string().min(1) }))
    c.projects.registry.forget(b.root)
    return ctx.json({ ok: true })
  })

  /** The header: name, folder, branch, clean or the changed files, the last commits, and where it is pushed. */
  api.get('/current', async (ctx) => {
    const p = current()
    const [st, log, identity] = await Promise.all([gitStatus(p.root, { env: gitEnv() }), gitLog(p.root, 5, { env: gitEnv() }), gitIdentity(p.root, { env: gitEnv() })])
    return ctx.json({
      project: { name: p.name, root: p.root, key: p.key, blueprint: p.meta.blueprint ?? null },
      status: st,
      log: st.hasCommits ? log : [],
      identity,
      runs: c.projects.runs(10),
    })
  })

  api.post('/current/commit', async (ctx) => {
    const p = current()
    const b = await body(ctx, z.object({ message: z.string(), files: z.array(z.string()).max(2000), identity: IdentityIn.optional(), projectKey: z.string().optional() }))
    if (b.projectKey !== undefined && b.projectKey !== p.key) throw new HttpError(409, 'The open project changed. Review the files again.')
    const have = await gitIdentity(p.root, { env: gitEnv() })
    const id = merged(have, b.identity)
    if (!validIdentity(id)) throw new HttpError(409, NEEDS_ID, { needsIdentity: true, identity: have })
    if (b.identity && validIdentity(b.identity)) await setRepoIdentity(p.root, b.identity as Identity, { env: gitEnv() }) // this repository only, not the machine
    const r = await asHttp(() => gitCommit(p.root, { files: b.files, message: b.message, identity: id as Identity, env: gitEnv() }))
    return ctx.json({ commit: r, status: await gitStatus(p.root, { env: gitEnv() }) }, 201)
  })

  // ---- GitHub: a plan first (what the dialog shows), then the click that carries the plan back ----
  api.get('/github', async (ctx) => {
    const p = current()
    const st = await gitStatus(p.root, { env: gitEnv() })
    return ctx.json({ ...(await githubState({ env: gitEnv() })), remote: st.remote, suggestedName: projectSlug(p.name) })
  })
  api.post('/current/github/plan', async (ctx) => {
    const p = current()
    const b = await body(ctx, z.object({ name: z.string().optional(), visibility: z.enum(['private', 'public']).optional() }))
    return ctx.json(await asHttp(() => planGithubRepo({ name: b.name?.trim() || projectSlug(p.name), visibility: b.visibility ?? 'private', env: gitEnv() })))
  })
  api.post('/current/github', async (ctx) => {
    const p = current()
    const b = await body(ctx, z.object({ name: z.string(), visibility: z.enum(['private', 'public']), account: z.string(), confirmed: z.literal(true) }))
    // the click must carry exactly what the dialog showed: the repository name, the visibility and the account
    const plan = await asHttp(() => planGithubRepo({ name: b.name, visibility: b.visibility, env: gitEnv() }))
    if (plan.account !== b.account) throw new HttpError(409, `The GitHub account changed from ${b.account} to ${plan.account}. Look at the dialog again.`)
    const made = await asHttp(() => createGithubRepo(p.root, plan, { env: gitEnv() }))
    return ctx.json({ ...made, plan, status: await gitStatus(p.root, { env: gitEnv() }) }, 201)
  })
  api.post('/current/push', async (ctx) => {
    const p = current()
    const out = await asHttp(() => gitPush(p.root, { env: gitEnv() }))
    return ctx.json({ output: out, status: await gitStatus(p.root, { env: gitEnv() }) })
  })

  api.post('/current/open-folder', (ctx) => {
    c.launcher.openFolder(current().root)
    return ctx.json({ ok: true })
  })
  api.post('/current/open-codex', async (ctx) => {
    await c.launcher.openCodex(current().root, gitEnv() ?? c.env)
    return ctx.json({ ok: true })
  })
  api.post('/current/open-claude', (ctx) => {
    c.launcher.openClaude(current().root, gitEnv() ?? c.env)
    return ctx.json({ ok: true })
  })
  api.get('/current/runs', (ctx) => {
    current()
    return ctx.json(c.projects.runs(50))
  })

  return api
}
