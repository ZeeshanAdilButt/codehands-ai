import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { createPgliteDatabase } from '@ap/adapters'
import { defineComponent, library } from '@ap/components'
import { createPlatform } from '@ap/control-api'
import { keepHidden, workingValue } from '@ap/ports'
import { deploy, miniPlatform, T } from './helpers.ts'

type P = Awaited<ReturnType<typeof miniPlatform>>

const listIn = defineComponent({
  kind: 'trigger', name: 'triggers/list-in', config: z.object({}),
  input: z.object({ items: z.array(z.string()) }), output: z.object({ items: z.array(z.string()) }),
  async run({ input }) { return input },
})

describe('editing what a test case expects', () => {
  let p: P
  beforeAll(async () => {
    p = await miniPlatform([...library, listIn])
    await deploy(p, `
workflow: hidden-case
nodes:
  start: { use: triggers/list-in }
edges: []
`)
  }, 60000)
  afterAll(() => p.close())

  const row = async (id: string) => (await p.root.forTenant(T).query('select expected, private_expected from test_cases where id = $1', [id]))[0]
  const shownIn = async (id: string) => (await row(id)).expected.nodes.order
  const edit = (id: string, order: unknown) => p.services.tests.updateCase(T, id, { expected: { nodes: { order } } })
  const real = async (id: string) => {
    const r = await row(id)
    return workingValue([T, id, 'expected'], r.expected, r.private_expected, p.engineDeps.executionKey).nodes.order
  }
  const add = () => p.services.tests.addCase(T, 'hidden-case', { name: 'one', input: { items: [] }, expected: { nodes: { order: { email: 'buyer@acme.test', total: 120, lines: [{ contactEmail: 'a@acme.test', qty: 1 }, { contactEmail: 'b@acme.test', qty: 2 }] } } } })

  it('stores a case written by hand like a recorded one', async () => {
    const id = await add()
    expect(JSON.stringify((await row(id)).expected)).not.toContain('acme.test')
    expect(await real(id)).toMatchObject({ email: 'buyer@acme.test', lines: [{ contactEmail: 'a@acme.test' }, { contactEmail: 'b@acme.test' }] })
  })

  it('keeps the hidden values a person did not touch, and takes the ones they did', async () => {
    const id = await add()
    const shown = await shownIn(id)
    await edit(id, { ...shown, total: 130 })
    expect(await real(id)).toMatchObject({ email: 'buyer@acme.test', total: 130 })
    await edit(id, { ...(await shownIn(id)), email: 'new@acme.test' })
    expect(await real(id)).toMatchObject({ email: 'new@acme.test', total: 130, lines: [{ contactEmail: 'a@acme.test', qty: 1 }, { contactEmail: 'b@acme.test', qty: 2 }] })
    await edit(id, { total: 5 })
    expect(await real(id)).toEqual({ total: 5 })
    expect((await row(id)).private_expected).toBeNull()
  })

  it('refuses a marker it cannot match, and changes nothing', async () => {
    const id = await add()
    const shown = await shownIn(id)
    // without the first line, the second one would get the first one's address
    await expect(edit(id, { ...shown, lines: shown.lines.slice(1) })).rejects.toThrow('Type the real value')
    expect(await real(id)).toMatchObject({ total: 120, lines: [{ contactEmail: 'a@acme.test' }, { contactEmail: 'b@acme.test' }] })
  })

  it('only puts a value back in its own place', () => {
    const shown = { a: '[REDACTED_EMAIL]', b: 1 }
    const original = { a: 'x@y.test', b: 1 }
    expect(keepHidden({ a: '[REDACTED_EMAIL]', b: 2 }, shown, original)).toEqual({ a: 'x@y.test', b: 2 })
    expect(keepHidden({ c: '[REDACTED_EMAIL]' }, shown, original)).toEqual({ c: '[REDACTED_EMAIL]' })
  })
})

it('stops a resumed parallel for-each whose finished box returned a credential, instead of passing on a marker', async () => {
  const make = defineComponent({
    kind: 'code', name: 'code/make-token', config: z.object({}),
    input: z.object({ v: z.string() }), output: z.object({ token: z.string() }),
    async run({ input }) { return { token: input.v } },
  })
  const seen: string[] = []
  let failOnce = true
  const use = defineComponent({
    kind: 'code', name: 'code/use-token', config: z.object({}),
    input: z.object({ token: z.string() }), output: z.object({ ok: z.boolean() }),
    async run({ input }) {
      seen.push(input.token)
      if (failOnce) { failOnce = false; throw new Error('transient failure') }
      return { ok: true }
    },
  })
  const p = await miniPlatform([...library, listIn, make, use])
  try {
    await deploy(p, `
workflow: parallel-token
nodes:
  start: { use: triggers/list-in }
  loop: { use: flow/for-each, over: $.trigger.items, config: { parallel: 2 } }
  make: { use: code/make-token, in: { v: $.item } }
  use: { use: code/use-token, in: { token: $.nodes.make.token }, config: { tries: 1 } }
edges:
  - start -> loop
  - loop -> make
  - make -> use
`)
    const { runId } = await p.engine.createRun({ tenantId: T, workflow: 'parallel-token', input: { items: ['plain-words'] }, triggerKind: 'api' })
    expect((await p.engine.process(T, runId)).status).toBe('failed')
    await p.root.forTenant(T).query(`update runs set status = 'queued' where id = $1`, [runId])
    expect((await p.engine.process(T, runId)).status).toBe('failed')
    const [run] = await p.root.forTenant(T).query('select error from runs where id = $1', [runId])
    expect(run.error).toContain('hidden value that is never stored')
    expect(seen).toEqual(['plain-words'])
  } finally {
    await p.close()
  }
})

it('keeps the key in a file for a Postgres chosen on screen, and asks a server for the variable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jiffy-key-'))
  const file = join(dir, 'not made yet', 'db.execution-key')
  const before = process.env.AP_EXECUTION_KEY
  delete process.env.AP_EXECUTION_KEY
  const database = await createPgliteDatabase()
  try {
    // the address only says "this is a Postgres": the open database is used
    const options = { database, databaseUrl: 'postgres://u:p@db.example.test/x', env: {} }
    await expect(createPlatform(options)).rejects.toThrow('AP_EXECUTION_KEY')
    const one = await createPlatform({ ...options, executionKeyFile: file })
    const key = one.engineDeps.executionKey!.toString('hex')
    await one.close()
    expect(existsSync(file)).toBe(true)
    expect(readFileSync(file, 'utf8').trim()).toBe(key)
    const two = await createPlatform({ ...options, executionKeyFile: file })
    expect(two.engineDeps.executionKey!.toString('hex')).toBe(key)
    await two.close()
  } finally {
    if (before !== undefined) process.env.AP_EXECUTION_KEY = before
    await database.close()
    rmSync(dir, { recursive: true, force: true })
  }
}, 60000)
