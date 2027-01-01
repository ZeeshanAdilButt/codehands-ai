/**
 * Review: GET /v1/assistants/tools, the list the Assistants screen offers as checkboxes under "Other tools".
 *
 * The screen says "A tool that writes is called only when it is ticked here", and the route gives `reads` so that
 * a tool that only reads can be told from one that writes ("Only reads." beside the checkbox).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, createPlatform, type Platform } from '@ap/control-api'
import { toolItems, type ToolList } from '../apps/console/web/src/assistants.ts'

let p: Platform
let app: ReturnType<typeof createApp>
const T = 'rv-tools'
let list: ToolList

beforeAll(async () => {
  p = await createPlatform({ worker: { retryInMs: 0 } })
  app = createApp(p, { apiKey: 'k-test' })
  await p.services.admin.ensureTenant(T)
  const r = await app.request('/v1/assistants/tools', { headers: { authorization: 'Bearer k-test', 'x-tenant-id': T, 'x-role': 'agency-owner' } })
  expect(r.status).toBe(200)
  list = await r.json() as ToolList
}, 120000)
afterAll(() => p.close())

describe('the list of tools an assistant may be given', () => {
  it('tells the tools that only read from the tools that write', () => {
    const reads = Object.fromEntries(list.tools.map((t) => [t.name, t.reads]))
    // these write rows
    expect(reads['table-insert']).toBe(false)
    expect(reads['table-update']).toBe(false)
    // this one only looks something up. (The only tools that say of themselves that they read, table-find and
    // list-knowledge, are left out of the list, so `reads` is true for no tool of the platform.)
    expect(reads['search-memory']).toBe(true)
  })

  it('gives the screen at least one checkbox that says "Only reads."', () => {
    const notes = toolItems(list, []).map((t) => t.note ?? '')
    expect(notes.some((n) => n.startsWith('Only reads.'))).toBe(true)
  })
})
