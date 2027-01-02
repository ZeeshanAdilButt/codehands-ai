import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Hono } from 'hono'
import { parse as parseYaml } from 'yaml'
import { z } from 'zod'
import { parseWorkflowYaml } from '@ap/core'
import { ASSISTANTS_FILE, KNOWLEDGE_FILE, clientSlug, type WorkspaceFacts } from '@ap/builder'
import { TEST_MAKES_NONE, applyDocumentsChat, collectionsNotOfFolder, embeddingReady, hasSetUp, readDocumentsChat, setUpBy, type DocumentsChatSetup, type Env, type Platform } from '@ap/control-api'
import type { FolderTools } from './code-routes.ts'
import type { ConsoleContext } from './context.ts'
import { HttpError } from './errors.ts'

/**
 * Documents and chat of a built system. Ask AI decides whether a system needs collections of documents or a chat
 * assistant, and writes them into `knowledge.yaml` and `assistants.yaml` of the client folder. Here the two files are
 * applied to the workspace, and the interview is told what the workspace has.
 */

/** The folder a setup is for, and the collections that are its own though no setup made them: the ones its blueprint brings. */
export interface FolderOfSetup {
  name: string
  known?: string[]
}

/**
 * What Ask AI is told about the workspace: its own tables, whether search by meaning can work at all, and the names
 * of the collections that are there already and that this folder did not make. A collection that belongs to one
 * customer is left out: it is never reached by its name.
 */
export async function workspaceFacts(p: Platform, tenant: string, folder?: FolderOfSetup): Promise<WorkspaceFacts> {
  const own = new Set([...(folder ? (await setUpBy(p, tenant, 'collection', folder.name)).keys() : []), ...(folder?.known ?? [])])
  return {
    tables: (await p.services.clientTables.applied(tenant)).map((t) => t.name).sort(),
    embedding: await embeddingReady(p),
    collections: (await p.knowledge.list(tenant)).filter((k) => !k.customer && !own.has(k.name)).map((k) => k.name).sort(),
  }
}

function read(dir: string, file: string): unknown {
  const path = join(dir, file)
  if (!existsSync(path)) return undefined
  try {
    return parseYaml(readFileSync(path, 'utf8')) ?? {}
  } catch (e) {
    throw new HttpError(409, `${file} cannot be read: ${(e as Error).message}`)
  }
}

/**
 * The names of the collections and assistants the folder's spec.json has. That file is what the owner was told the
 * system has, so a setup makes nothing the spec does not ask for, whatever the two files say after a change by hand.
 * Nothing when the folder has no spec.json or it cannot be read: then the files are all there is to go by.
 */
function askedBySpec(dir: string): { collections: string[]; assistants: string[] } | undefined {
  const names = (list: unknown) => (Array.isArray(list) ? list.flatMap((x) => (typeof x?.name === 'string' ? [x.name as string] : [])) : [])
  try {
    const spec = JSON.parse(readFileSync(join(dir, 'spec.json'), 'utf8'))
    return spec && typeof spec === 'object' ? { collections: names(spec.knowledge), assistants: names(spec.assistants) } : undefined
  } catch {
    return undefined
  }
}

/**
 * The assistants of a folder's `assistants.yaml` that are not in the workspace, with why, for a test run: it makes
 * none, and says so. A file that cannot be read says nothing here, because Deploy is where that is told.
 */
export async function assistantsOfFolderNotMade(p: Platform, tenant: string, dir: string): Promise<{ name: string; why: string }[]> {
  let wanted: { name: string; workflow?: string }[]
  try {
    const asked = askedBySpec(dir)
    wanted = readDocumentsChat({ assistants: read(dir, ASSISTANTS_FILE) }).assistants.filter((a) => !asked || asked.assistants.includes(a.name))
  } catch {
    return []
  }
  const have = new Set(wanted.length ? (await p.assistants.list(tenant)).map((a) => a.name) : [])
  const out: { name: string; why: string }[] = []
  for (const a of wanted.filter((x) => !have.has(x.name))) {
    const other = a.workflow && a.workflow !== `assistant-${a.name}` ? a.workflow : undefined
    const notLive = other && !(await p.services.deployments.labels(tenant, other)).live
    out.push({ name: a.name, why: notLive ? `the workflow "${other}" is not live in this workspace yet` : TEST_MAKES_NONE })
  }
  return out
}

/** The entries of a folder's `assistants.yaml` that answer with this workflow, as the file has them. A file that cannot be read gives none. */
export function assistantsOfFolderFor(dir: string, workflow: string): { name: string; settings: Record<string, unknown> }[] {
  try {
    return readDocumentsChat({ assistants: read(dir, ASSISTANTS_FILE) }).assistants.filter((a) => a.workflow === workflow).map((a) => ({ name: a.name, settings: a.settings }))
  } catch {
    return []
  }
}

/**
 * The collections a step of the workflow searches by name that its folder asks for and did not make: they were in the
 * workspace before, and nobody confirmed them. Their documents are what somebody else put there, so Deploy waits for
 * a person, as an assistant of the folder does. A workflow that searches a collection its folder does not ask for at
 * all, in `knowledge.yaml` and its spec both, is not looked at: whoever wrote that step named a collection that is there.
 */
export async function searchedWithoutConfirmation(p: Platform, tenant: string, folder: string, dir: string, nodes: { use: string; config?: Record<string, unknown> }[], known: string[] = []): Promise<string[]> {
  const searched = new Set(nodes.flatMap((n) => (n.use === 'code/search-knowledge' && typeof n.config?.base === 'string' ? [n.config.base] : [])))
  if (!searched.size) return []
  // exactly the entries that the setup looks at, because only for those is a confirmation written down
  const spec = askedBySpec(dir)
  const asked = readDocumentsChat({ knowledge: read(dir, KNOWLEDGE_FILE) }).knowledge.filter((k) => !k.perCustomer && (!spec || spec.collections.includes(k.name))).map((k) => k.name)
  return collectionsNotOfFolder(p, tenant, folder, asked.filter((n) => searched.has(n)), known)
}

/**
 * What Generate would do to the two files it writes only when the spec asks for them, and that are in the folder while
 * these new files have none: taken away when nobody edited it since the last Generate, else kept. The plan of the other
 * files does not list them, so the preview asks here. It follows the rule of `writeClientFiles`.
 */
export function takenAway(dir: string, files: { path: string }[]): { path: string; status: 'removed' | 'kept' }[] {
  const textOf = (file: string) => (existsSync(join(dir, file)) ? readFileSync(join(dir, file), 'utf8') : undefined)
  const manifest: Record<string, string> = JSON.parse(textOf('.jiffy/manifest.json') ?? '{}')
  const sha = (s: string) => createHash('sha256').update(s).digest('hex')
  return [KNOWLEDGE_FILE, ASSISTANTS_FILE].flatMap((path) => {
    const text = files.some((f) => f.path === path) ? undefined : textOf(path)
    if (text === undefined) return []
    const own = !!manifest[path] && [text, text.replace(/\r\n/g, '\n')].some((t) => sha(t) === manifest[path])
    return [{ path, status: own ? ('removed' as const) : ('kept' as const) }]
  })
}

export interface SetUpChoices {
  /** Collections the folder's blueprint brings. They are there before the setup and are the folder's own. */
  known?: string[]
  /** Collections that were in the workspace before, which a person now says the assistants of this folder may read. */
  confirm?: string[]
  /** `leave` for the deploy a test run makes: the collections are set up, and no assistant is made or changed. */
  assistants?: 'set-up' | 'leave'
}

/**
 * Makes the collections and assistants a client folder asks for, through the same services a blueprint is set up
 * with. Nothing is made twice, so it runs on every deploy. An assistant this folder made earlier is brought to what
 * its file now says. A folder with neither file that never set anything up gets nothing back, and nothing in the
 * workspace is touched.
 */
export async function setUpDocumentsChat(p: Platform, tenant: string, folder: string, dir: string, o: SetUpChoices = {}): Promise<(DocumentsChatSetup & { folder?: string }) | undefined> {
  const files = { knowledge: read(dir, KNOWLEDGE_FILE), assistants: read(dir, ASSISTANTS_FILE) }
  const neither = files.knowledge === undefined && files.assistants === undefined
  // a folder that set something up earlier is still looked at when both files are gone: what it made is still in the workspace
  if (neither && !(await hasSetUp(p, tenant, folder))) return undefined
  // a workflow that is the chat itself needs the prompts of the assistant box before it is deployed
  let assistantBox = false
  try {
    assistantBox = Object.values(parseWorkflowYaml(readFileSync(join(dir, 'workflow.yaml'), 'utf8')).nodes).some((n) => n.use === 'agents/assistant')
  } catch {
    assistantBox = false
  }
  const done = await applyDocumentsChat(p, tenant, { folder, files, assistantBox, by: 'console', spec: askedBySpec(dir), ...o })
  if (neither && !done.notes.length) return undefined
  // the screens confirm a collection through the route of this folder, so they need its name
  return done.toConfirm ? { ...done, folder } : done
}

/**
 * Setting the two files up again without a deploy: after the workflow went live, or after a table was applied. With
 * `confirm` a person says that a collection which was in the workspace before this folder is the one its system is
 * meant to read, so the assistants that wait for that are made.
 */
export function documentsChatRoutes(c: ConsoleContext, h: Pick<FolderTools, 'tenant' | 'clientDir' | 'needClient'> & { known: (name: string) => string[] }) {
  const api = new Hono<Env>()
  api.post('/clients/:name/documents-chat', async (ctx) => {
    const name = ctx.req.param('name')
    h.needClient(name)
    const b = z.object({ confirm: z.array(z.string()).max(50).optional() }).safeParse(await ctx.req.json().catch(() => ({})))
    if (!b.success) throw new HttpError(400, '"confirm" is a list of the names of collections.')
    const done = await setUpDocumentsChat(c.p, h.tenant(), clientSlug(name), h.clientDir(name), { known: h.known(name), confirm: b.data.confirm })
    return ctx.json(done ?? { collections: { made: [], there: [], notMade: [] }, assistants: { made: [], there: [], waiting: [] }, notes: [] })
  })
  return api
}
