import { z } from 'zod'
import { BadRequestError } from '@ap/core'
import { blueprintMetaSchema } from '@ap/blueprints'
import { seedAssistantPrompts, seedBlueprintAssistants, seedBlueprintKnowledge } from './blueprints.ts'
import type { Platform } from './platform.ts'

/**
 * What a built system sets up besides its workflow: the collections of documents of its `knowledge.yaml` and the chat
 * assistants of its `assistants.yaml`. Both files have the entries a blueprint.yaml has, and they go through the same
 * functions a blueprint is set up with: a collection is made once, empty, with its settings; an assistant is made
 * through the assistant service; what is there already is left as a person set it.
 */

/** What the two files add to the entries of a blueprint: each is a fact the setup has to tell a person about. */
const Extras = z.object({ name: z.string(), per_customer: z.boolean().optional(), search_by_meaning: z.boolean().optional() })

export interface DocumentsChatFiles {
  /** `knowledge.yaml`, read: `{ knowledge: [...] }`. Left out when the folder has no such file. */
  knowledge?: unknown
  /** `assistants.yaml`, read: `{ assistants: [...] }`. */
  assistants?: unknown
}

export interface DocumentsChatSetup {
  collections: {
    /** Made by this call, empty and ready for documents. */
    made: string[]
    /** In the workspace already, left as they are. */
    there: string[]
    /** Not made, with the reason. */
    notMade: { name: string; why: string }[]
  }
  assistants: {
    made: string[]
    there: string[]
    /** Not made yet, with the reason. The next setup makes them once the reason is gone. */
    waiting: { name: string; why: string }[]
  }
  /** What a person still has to do, in plain sentences. */
  notes: string[]
}

const problems = (file: string, e: z.ZodError) => new BadRequestError(`${file} is not right: ${e.issues.map((i) => `${i.path.join('.') || 'file'}: ${i.message}`).join('; ')}`)

/** The entries of the two files, checked. A file that is left out has none. */
export function readDocumentsChat(files: DocumentsChatFiles) {
  const k = z.object({ knowledge: blueprintMetaSchema.shape.knowledge }).safeParse(files.knowledge ?? {})
  if (!k.success) throw problems('knowledge.yaml', k.error)
  const a = z.object({ assistants: blueprintMetaSchema.shape.assistants }).safeParse(files.assistants ?? {})
  if (!a.success) throw problems('assistants.yaml', a.error)
  const extras = z.object({ knowledge: z.array(Extras).default([]) }).safeParse(files.knowledge ?? {})
  const extraOf = new Map((extras.success ? extras.data.knowledge : []).map((x) => [x.name, x]))
  return {
    knowledge: k.data.knowledge.map((x) => ({ ...x, perCustomer: extraOf.get(x.name)?.per_customer === true, meaning: extraOf.get(x.name)?.search_by_meaning === true })),
    assistants: a.data.assistants,
  }
}

/** Whether the workspace can turn text into vectors at all, which search by meaning needs. Each collection still chooses its own model. */
export async function embeddingReady(p: Platform): Promise<boolean> {
  const ready = await Promise.all(p.chatProviders.filter((x) => x.id !== 'deepseek').map(async (x) => {
    const v = await x.configuration()
    return !!v.baseUrl && (x.id !== 'openai' || !!v.apiKey)
  }))
  return ready.some(Boolean)
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

/**
 * Sets up the collections and assistants of a client folder in a workspace. Safe to run again: nothing is made twice.
 * `folder` names the folder in what is written down, `workflow` is the workflow of the folder, and `assistantBox`
 * says that this workflow has the assistant box, so its prompts have to be there before the workflow is deployed.
 */
export async function applyDocumentsChat(p: Platform, tenantId: string, o: { folder: string; files: DocumentsChatFiles; assistantBox?: boolean; by?: string }): Promise<DocumentsChatSetup> {
  const by = o.by ?? 'console'
  const { knowledge, assistants } = readDocumentsChat(o.files)
  const out: DocumentsChatSetup = { collections: { made: [], there: [], notMade: [] }, assistants: { made: [], there: [], waiting: [] }, notes: [] }
  const named = { meta: { name: o.folder } }

  for (const k of knowledge) {
    if (k.perCustomer) {
      out.collections.notMade.push({ name: k.name, why: 'each customer has one of their own' })
      out.notes.push(`The collection "${k.name}" is one per customer, so none was made here. Make it for a customer under Knowledge, with that customer chosen as its owner. An assistant reads it only in that customer's conversations.`)
      continue
    }
    let made: string[]
    try {
      made = await seedBlueprintKnowledge(p, { ...named, knowledge: [{ name: k.name, title: k.title, documents: [], questions: [], ...(k.settings ? { settings: k.settings } : {}), ...(k.access ? { access: k.access } : {}), ...(k.api === undefined ? {} : { api: k.api }) }] }, tenantId)
    } catch (e) {
      // the shared function speaks of a blueprint; here the entry is a line of the folder's own file
      if (e instanceof BadRequestError) throw new BadRequestError(e.message.replace(/^blueprint [^:]*: /, 'knowledge.yaml: '))
      throw e
    }
    if (made.length) {
      out.collections.made.push(k.name)
      out.notes.push(`The collection "${k.name}" is made and empty. Add its documents under Knowledge.`)
    } else out.collections.there.push(k.name)
    if (k.meaning) {
      const chosen = (await p.knowledge.get(tenantId, k.name)).settings.embedding
      if (!chosen) out.notes.push(`The collection "${k.name}" is meant to be searched by meaning too. That needs an embedding model, which only a person can choose: open it under Knowledge, choose the model and add "meaning" to the ways it is searched.`)
    }
  }

  if (assistants.length || o.assistantBox) await seedAssistantPrompts(p, { ...named, prompts: {} }, tenantId, by)

  const have = new Set((await p.assistants.list(tenantId)).map((a) => a.name))
  const tables = new Set((await p.services.clientTables.applied(tenantId)).map((t) => t.name))
  const ready: typeof assistants = []
  for (const a of assistants) {
    if (have.has(a.name)) {
      out.assistants.there.push(a.name)
      continue
    }
    const missing = strings(a.settings.tables).filter((t) => !tables.has(t))
    if (missing.length) {
      out.assistants.waiting.push({ name: a.name, why: `the workspace does not have the table ${missing.map((t) => `"${t}"`).join(', ')} yet` })
      continue
    }
    ready.push(a)
  }
  const seeded = await seedBlueprintAssistants(p, { assistants: ready.map((a) => ({ name: a.name, title: a.title, workflow: a.workflow ?? `assistant-${a.name}`, settings: a.settings })) }, tenantId, { by, soft: true })
  out.assistants.made.push(...seeded.made)
  out.assistants.waiting.push(...seeded.waiting)
  for (const w of out.assistants.waiting) out.notes.push(`The assistant "${w.name}" is not made yet: ${w.why}. It is made the next time this folder is set up after that.`)
  return out
}
