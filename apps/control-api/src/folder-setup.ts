import { z } from 'zod'
import { BadRequestError, stableStringify } from '@ap/core'
import { blueprintMetaSchema } from '@ap/blueprints'
import { DEFAULT_ASSISTANT_SETTINGS, type Assistant } from '@ap/ports'
import { seedAssistantPrompts, seedBlueprintAssistants, seedBlueprintKnowledge } from './blueprints.ts'
import type { Platform } from './platform.ts'

/**
 * What a built system sets up besides its workflow: the collections of documents of its `knowledge.yaml` and the chat
 * assistants of its `assistants.yaml`. Both files have the entries a blueprint.yaml has, and they go through the same
 * functions a blueprint is set up with: a collection is made once, empty, with its settings; an assistant is made
 * through the assistant service.
 *
 * The setup writes down what it made (see `setUpBy`). An assistant this folder made follows its file: what the file
 * changed since the last setup is put into the workspace, and the setup says so. What a person made is left as the
 * person set it, and where it is not as the file says, the setup says that too.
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
    /** In the workspace already. One of them that this call changed is named under `changed` too. */
    there: string[]
    /** Not made yet, with the reason. The next setup makes them once the reason is gone. */
    waiting: { name: string; why: string }[]
    /** Made by this folder earlier and changed by this call to what the file now says. Left out when there is none. */
    changed?: string[]
  }
  /** What a person has to know or still has to do, in plain sentences. */
  notes: string[]
  /** Collections of the file that were in the workspace before this folder, for a person to confirm. Left out when there is none. */
  toConfirm?: string[]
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
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const same = (a: unknown, b: unknown) => stableStringify(a) === stableStringify(b)
const quoted = (names: string[]) => names.map((n) => `"${n}"`).join(', ')
const shown = (v: unknown) => {
  const text = JSON.stringify(v) ?? 'nothing'
  return text.length > 80 ? `${text.slice(0, 77)}...` : text
}

// ---- what a folder set up ----

/** The rows the setup writes, and the rows the stores write when a thing is made. */
const SET_UP = { collection: 'knowledge.folder-setup', assistant: 'assistant.folder-setup' } as const
const MADE = { collection: 'knowledge.create', assistant: 'assistant.created' } as const
type Kind = keyof typeof SET_UP

/**
 * What a folder set up in a workspace, by name: the collections or the assistants it made, each with what was written
 * down the last time (for an assistant, the entry of the file as it was applied). The setup writes one row into the
 * audit log of the workspace whenever it makes or changes a thing. That log is never thinned out, and it is the
 * workspace's own, so a folder that is copied to another computer claims nothing there. A thing that was made again
 * since (a person removed it and made one of the same name, or another folder did) is no longer this folder's.
 */
export async function setUpBy(p: Platform, tenantId: string, kind: Kind, folder: string): Promise<Map<string, Record<string, unknown>>> {
  const db = p.root.forTenant(tenantId)
  const rows = await db.query<{ target: string; id: number; detail: Record<string, unknown> }>(`select distinct on (target) target, id, detail from audit_log where action = $1 and detail->>'folder' = $2 order by target, id desc`, [SET_UP[kind], folder])
  if (!rows.length) return new Map()
  const made = new Map((await db.query<{ target: string; id: number }>('select target, max(id) as id from audit_log where action = $1 group by target', [MADE[kind]])).map((r) => [r.target, Number(r.id)]))
  return new Map(rows.filter((r) => (made.get(r.target) ?? 0) < Number(r.id)).map((r) => [r.target, r.detail ?? {}]))
}

/** Whether a folder ever set anything up here. A folder that did not is not looked at any further when it has neither file. */
export async function hasSetUp(p: Platform, tenantId: string, folder: string): Promise<boolean> {
  const rows = await p.root.forTenant(tenantId).query(`select 1 from audit_log where action = any($1::text[]) and detail->>'folder' = $2 limit 1`, [Object.values(SET_UP), folder])
  return rows.length > 0
}

async function writeDown(p: Platform, tenantId: string, kind: Kind, folder: string, name: string, by: string, detail: Record<string, unknown> = {}) {
  await p.root.forTenant(tenantId).query('insert into audit_log (tenant_id, actor, action, target, detail) values ($1,$2,$3,$4,$5::jsonb)', [tenantId, by, SET_UP[kind], name, JSON.stringify({ folder, ...detail })])
}

/**
 * Which of these collection names belong to a collection that was in the workspace before this folder: one the folder
 * did not make, that no person confirmed for it and that its blueprint does not bring. A collection of one customer is
 * left out, because it is never reached by its name. Deploy asks this before a step of the workflow may search one.
 */
export async function collectionsNotOfFolder(p: Platform, tenantId: string, folder: string, names: string[], known: string[] = []): Promise<string[]> {
  if (!names.length) return []
  const own = new Set([...(await setUpBy(p, tenantId, 'collection', folder)).keys(), ...known])
  const there = new Set((await p.knowledge.list(tenantId)).filter((k) => !k.customer).map((k) => k.name))
  return [...new Set(names)].filter((n) => there.has(n) && !own.has(n))
}

// ---- an assistant and its entry in the file ----

/** An assistant as its file entry says it. */
interface Entry { title: string; workflow: string; settings: Record<string, unknown> }
/** The settings the assistant service lays over the saved ones value by value. Every other setting is replaced whole. */
const PARTS = ['show', 'handover']

/** Each value an entry names, by its place: `title`, `workflow`, `api`, `show.customer`. */
function valuesOf(e: Entry): Map<string, unknown> {
  const out = new Map<string, unknown>([['title', e.title], ['workflow', e.workflow]])
  for (const [key, value] of Object.entries(e.settings)) {
    if (PARTS.includes(key) && isObject(value)) for (const [sub, v] of Object.entries(value)) out.set(`${key}.${sub}`, v)
    else out.set(key, value)
  }
  return out
}

const at = (o: unknown, place: string): unknown => place.split('.').reduce<unknown>((v, k) => (isObject(v) ? v[k] : undefined), o)
const savedAt = (a: Assistant, place: string) => (place === 'title' || place === 'workflow' ? a[place] : at(a.settings, place))

/** Where an assistant in the workspace is not what the entry says, in words: `show.customer is "quotes" (the file says "none")`. */
function differences(cur: Assistant, want: Entry): string[] {
  return [...valuesOf(want)].filter(([place, value]) => !same(savedAt(cur, place), value)).map(([place, value]) => `${place} is ${shown(savedAt(cur, place))} (the file says ${shown(value)})`)
}

/**
 * What the file changed since this folder last applied it, as a change for the assistant service. Only that is put
 * into the workspace: a setting a person changed on the screen and the file did not touch stays as the person set it.
 * A setting the file no longer names goes back to its default, because the service lays a change over what is saved.
 * What is saved as the file says already is left out.
 */
function changeSince(last: Entry, want: Entry, cur: Assistant): { change: { title?: string; workflow?: string; settings?: Record<string, unknown> }; places: string[] } {
  const before = valuesOf(last)
  const now = valuesOf(want)
  const change: { title?: string; workflow?: string; settings?: Record<string, unknown> } = {}
  const places: string[] = []
  for (const place of new Set([...before.keys(), ...now.keys()])) {
    if (same(before.get(place), now.get(place))) continue
    const value = now.has(place) ? now.get(place) : at(DEFAULT_ASSISTANT_SETTINGS, place)
    if (value === undefined || same(savedAt(cur, place), value)) continue
    places.push(place)
    if (place === 'title' || place === 'workflow') change[place] = value as string
    else {
      const [key, sub] = place.split('.') as [string, string | undefined]
      change.settings ??= {}
      if (sub) change.settings[key] = { ...(change.settings[key] as Record<string, unknown> | undefined), [sub]: value }
      else change.settings[key] = value
    }
  }
  return { change, places }
}

const soft = (e: unknown) => ['bad_request', 'conflict', 'not_found'].includes((e as { kind?: string })?.kind ?? '')

/**
 * Sets up the collections and assistants of a client folder in a workspace. Safe to run again: nothing is made twice.
 * `folder` names the folder in what is written down, `workflow` is the workflow of the folder, and `assistantBox`
 * says that this workflow has the assistant box, so its prompts have to be there before the workflow is deployed.
 */
export interface DocumentsChatOptions {
  folder: string
  files: DocumentsChatFiles
  assistantBox?: boolean
  by?: string
  /** Collections that are the folder's own though this setup did not make them: the ones its blueprint brings. */
  known?: string[]
  /** Collections that were in the workspace before, which a person now says the assistants of this folder may read. */
  confirm?: string[]
  /**
   * The names the folder's spec.json has, which is what the owner was told the system has. An entry of a file that is
   * not among them is not made: the file was changed by hand, or Generate kept it because it was. Left out when the
   * folder has no spec.json, and then every entry counts.
   */
  spec?: { collections: string[]; assistants: string[] }
  /**
   * `leave`: no assistant is made or changed. For the deploy a test run makes when a folder has no draft yet: the
   * test needs the collections and the prompts, and somebody who pressed "test" did not ask for an assistant that
   * customers or other products can reach.
   */
  assistants?: 'set-up' | 'leave'
}

export async function applyDocumentsChat(p: Platform, tenantId: string, o: DocumentsChatOptions): Promise<DocumentsChatSetup> {
  const by = o.by ?? 'console'
  const { knowledge, assistants } = readDocumentsChat(o.files)
  const out: DocumentsChatSetup = { collections: { made: [], there: [], notMade: [] }, assistants: { made: [], there: [], waiting: [] }, notes: [] }
  const named = { meta: { name: o.folder } }
  const mine = { collections: await setUpBy(p, tenantId, 'collection', o.folder), assistants: await setUpBy(p, tenantId, 'assistant', o.folder) }
  const known = new Set(o.known ?? [])
  const confirm = new Set(o.confirm ?? [])
  /**
   * Collections of the file that somebody else made under the same name and no person has confirmed for this folder.
   * Their documents and their readers are what somebody else chose (staff documents, say), so no assistant of this
   * folder is put on one of them until a person has looked.
   */
  const strange = new Set<string>()

  const asked = o.spec ? { collections: new Set(o.spec.collections), assistants: new Set(o.spec.assistants) } : undefined
  const NOT_ASKED = 'the spec of this folder does not ask for it'

  for (const k of knowledge) {
    if (asked && !asked.collections.has(k.name)) {
      if (mine.collections.has(k.name)) continue
      out.collections.notMade.push({ name: k.name, why: NOT_ASKED })
      out.notes.push(`knowledge.yaml has the collection "${k.name}", and the spec of this folder has no collection of that name, so it was not made. The file was changed by hand, or the decision was changed after it and the file was kept because of a change by hand. Add the collection in Ask AI if it is wanted, or take it out of the file.`)
      continue
    }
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
      await writeDown(p, tenantId, 'collection', o.folder, k.name, by)
      out.collections.made.push(k.name)
      out.notes.push(`The collection "${k.name}" is made and empty. Add its documents under Knowledge.`)
    } else {
      out.collections.there.push(k.name)
      if (!mine.collections.has(k.name) && !known.has(k.name)) {
        if (confirm.has(k.name)) {
          await writeDown(p, tenantId, 'collection', o.folder, k.name, by, { confirmed: true })
          out.notes.push(`The collection "${k.name}" was in the workspace before this folder was set up. It is confirmed for this folder now, so its assistants may read it.`)
        } else {
          strange.add(k.name)
          const title = (await p.knowledge.get(tenantId, k.name)).title
          out.notes.push(`The collection "${k.name}" was in the workspace before this folder was set up${title && title !== k.title ? `, under the title "${title}"` : ''}. It was left as it is: its documents and who may read them are what somebody else chose, not what knowledge.yaml says. Look at it under Knowledge. If it is the collection this system is meant to read, confirm it for this folder. If it is not, give the collection of this system another name in Ask AI and generate again.`)
        }
      }
    }
    if (k.meaning) {
      const chosen = (await p.knowledge.get(tenantId, k.name)).settings.embedding
      if (!chosen) out.notes.push(`The collection "${k.name}" is meant to be searched by meaning too. That needs an embedding model, which only a person can choose: open it under Knowledge, choose the model and add "meaning" to the ways it is searched.`)
    }
  }

  if (assistants.length || o.assistantBox) await seedAssistantPrompts(p, { ...named, prompts: {} }, tenantId, by)

  const have = new Map((await p.assistants.list(tenantId)).map((a) => [a.name, a]))
  const tables = new Set((await p.services.clientTables.applied(tenantId)).map((t) => t.name))
  const entryOf = (a: (typeof assistants)[number]): Entry => ({ title: a.title, workflow: a.workflow ?? `assistant-${a.name}`, settings: a.settings })
  const ready: typeof assistants = []
  /** An assistant that is not made now. The sentence after the reason says when it will be. */
  const wait = (name: string, why: string, then = 'It is made the next time this folder is set up after that.') => {
    out.assistants.waiting.push({ name, why })
    out.notes.push(`The assistant "${name}" is not made yet: ${why}. ${then}`)
  }
  for (const a of assistants) {
    const cur = have.get(a.name)
    if (asked && !asked.assistants.has(a.name)) {
      // one this folder made earlier is told about below, with the things its files no longer have
      if (cur && mine.assistants.has(a.name)) continue
      out.assistants.waiting.push({ name: a.name, why: NOT_ASKED })
      out.notes.push(`assistants.yaml has the assistant "${a.name}", and the spec of this folder has no assistant of that name, so it was ${cur ? 'not looked at' : 'not made'}. The file was changed by hand, or the owner took the assistant out after that and the file was kept because of the change by hand. Add the assistant in Ask AI if it is wanted, or take it out of the file.`)
      continue
    }
    if (o.assistants === 'leave') {
      if (cur) out.assistants.there.push(a.name)
      else wait(a.name, 'a test run sets up the collections of the folder and makes no assistant', 'It is made when the folder is deployed.')
      continue
    }
    if (cur) {
      out.assistants.there.push(a.name)
      await follow(cur, entryOf(a))
      continue
    }
    const unsure = strings(a.settings.knowledge).filter((k) => strange.has(k))
    if (unsure.length) {
      wait(a.name, `it would read the collection ${quoted(unsure)}, which was in the workspace before this folder was set up`, 'It is made once a person has confirmed that collection for this folder, or once the collection of this system has another name.')
      continue
    }
    const missing = strings(a.settings.tables).filter((t) => !tables.has(t))
    if (missing.length) {
      wait(a.name, `the workspace does not have the table ${quoted(missing)} yet`)
      continue
    }
    ready.push(a)
  }
  const seeded = await seedBlueprintAssistants(p, { assistants: ready.map((a) => ({ name: a.name, ...entryOf(a) })) }, tenantId, { by, soft: true })
  for (const name of seeded.made) await writeDown(p, tenantId, 'assistant', o.folder, name, by, { entry: entryOf(assistants.find((a) => a.name === name)!) })
  out.assistants.made.push(...seeded.made)
  for (const w of seeded.waiting) wait(w.name, w.why)

  // what this folder made earlier and its files no longer have: nothing is removed here, because removing an
  // assistant takes its conversations with it and a collection its documents, so a person is told and decides
  const wanted = (kind: 'collections' | 'assistants', names: string[]) => new Set(names.filter((n) => !asked || asked[kind].has(n)))
  const inFile = { collections: wanted('collections', knowledge.map((k) => k.name)), assistants: wanted('assistants', assistants.map((a) => a.name)) }
  const gone = (file: string, name: string, kind: 'collections' | 'assistants') => (asked && !asked[kind].has(name) ? 'the spec of this folder no longer has it' : `${file} no longer has it`)
  for (const name of mine.assistants.keys()) {
    const left = have.get(name)
    if (!left || inFile.assistants.has(name)) continue
    out.notes.push(`The assistant "${name}" was made by this folder, and ${gone('assistants.yaml', name, 'assistants')}. It is still in the workspace, with its conversations${left.settings.api ? ', and other products can still reach it with a key' : ''}. Remove it under Assistants if it is not wanted any more.`)
  }
  const collections = mine.collections.size ? new Set((await p.knowledge.list(tenantId)).map((k) => k.name)) : new Set<string>()
  for (const [name, detail] of mine.collections) {
    // one a person confirmed was never this folder's to speak of
    if (detail.confirmed || !collections.has(name) || inFile.collections.has(name)) continue
    out.notes.push(`The collection "${name}" was made by this folder, and ${gone('knowledge.yaml', name, 'collections')}. It is still in the workspace, with the documents that were added to it. Remove it under Knowledge if it is not wanted any more.`)
  }
  if (strange.size) out.toConfirm = [...strange]
  return out

  /** An assistant that is there: brought to what the file now says when this folder made it, else left and told about. */
  async function follow(cur: Assistant, want: Entry) {
    const last = mine.assistants.get(cur.name)?.entry as Entry | undefined
    if (!last) {
      const differs = differences(cur, want)
      if (differs.length) out.notes.push(`The assistant "${cur.name}" was in the workspace before this folder set it up, so it was left as it is. It is not as assistants.yaml says: ${differs.join('; ')}. Change it under Assistants, or remove it there and set this folder up again.`)
      return
    }
    if (same(last, want)) return
    const { change, places } = changeSince(last, want, cur)
    const unsure = strings(change.settings?.knowledge).filter((k) => strange.has(k) && !cur.settings.knowledge.includes(k))
    if (unsure.length) {
      out.notes.push(`The assistant "${cur.name}" was not changed to what assistants.yaml now says: it would read the collection ${quoted(unsure)}, which was in the workspace before this folder was set up. It is still as it was. It is changed once a person has confirmed that collection for this folder.`)
      return
    }
    if (places.length) {
      try {
        await p.assistants.update(tenantId, cur.name, change, by)
      } catch (e) {
        if (!soft(e)) throw e
        out.notes.push(`The assistant "${cur.name}" could not be changed to what assistants.yaml now says (${places.join(', ')}): ${(e as Error).message} It is still as it was.`)
        return
      }
      ;(out.assistants.changed ??= []).push(cur.name)
      out.notes.push(`The assistant "${cur.name}" was changed to what assistants.yaml now says: ${places.map((place) => `${place} is now ${shown(place === 'title' || place === 'workflow' ? change[place] : at(change.settings, place))}`).join('; ')}.`)
    }
    await writeDown(p, tenantId, 'assistant', o.folder, cur.name, by, { entry: want })
  }
}
