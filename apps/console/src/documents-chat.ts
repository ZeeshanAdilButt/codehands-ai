import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Hono } from 'hono'
import { parse as parseYaml } from 'yaml'
import { parseWorkflowYaml } from '@ap/core'
import { ASSISTANTS_FILE, KNOWLEDGE_FILE, clientSlug, type WorkspaceFacts } from '@ap/builder'
import { applyDocumentsChat, embeddingReady, hasSetUp, type DocumentsChatSetup, type Env, type Platform } from '@ap/control-api'
import type { FolderTools } from './code-routes.ts'
import type { ConsoleContext } from './context.ts'
import { HttpError } from './errors.ts'

/**
 * Documents and chat of a built system. Ask AI decides whether a system needs collections of documents or a chat
 * assistant, and writes them into `knowledge.yaml` and `assistants.yaml` of the client folder. Here the two files are
 * applied to the workspace, and the interview is told what the workspace has.
 */

/** What Ask AI is told about the workspace: its own tables, and whether search by meaning can work at all. */
export async function workspaceFacts(p: Platform, tenant: string): Promise<WorkspaceFacts> {
  return { tables: (await p.services.clientTables.applied(tenant)).map((t) => t.name).sort(), embedding: await embeddingReady(p) }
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
 * Makes the collections and assistants a client folder asks for, through the same services a blueprint is set up
 * with. Nothing is made twice, so it runs on every deploy. An assistant this folder made earlier is brought to what
 * its file now says. A folder with neither file that never set anything up gets nothing back, and nothing in the
 * workspace is touched.
 */
export async function setUpDocumentsChat(p: Platform, tenant: string, folder: string, dir: string): Promise<DocumentsChatSetup | undefined> {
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
  const done = await applyDocumentsChat(p, tenant, { folder, files, assistantBox, by: 'console' })
  return neither && !done.notes.length ? undefined : done
}

/** Setting the two files up again without a deploy: after the workflow went live, or after a table was applied. */
export function documentsChatRoutes(c: ConsoleContext, h: Pick<FolderTools, 'tenant' | 'clientDir' | 'needClient'>) {
  const api = new Hono<Env>()
  api.post('/clients/:name/documents-chat', async (ctx) => {
    const name = ctx.req.param('name')
    h.needClient(name)
    const done = await setUpDocumentsChat(c.p, h.tenant(), clientSlug(name), h.clientDir(name))
    return ctx.json(done ?? { collections: { made: [], there: [], notMade: [] }, assistants: { made: [], there: [], waiting: [] }, notes: [] })
  })
  return api
}
