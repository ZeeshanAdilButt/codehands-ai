import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { defineComponent } from '@ap/core'
import { createRegistry } from '@ap/components'
import { catalogOf, checkClient, contractStubs, generateClientFiles, plainIssues, writeClientFiles, type ProcessSpec } from '../src/index.ts'

/**
 * A box that still needs code is checked against its generated contract, at Generate time. The fixture is the spec a
 * real Ask AI interview wrote (leave requests); its workflow had two mapping errors that used to show up only at deploy.
 */
const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..', '..')
const spec = JSON.parse(readFileSync(join(here, 'fixtures', 'leave-requests.spec.json'), 'utf8')) as ProcessSpec

// the same contract as the document-intake blueprint's extract-fields: `fields` is a free-form record
const extractFields = defineComponent({
  kind: 'agent',
  name: 'agents/extract-fields',
  config: z.object({ model: z.string(), docType: z.string(), fields: z.array(z.any()), tries: z.number().default(2) }),
  input: z.object({ text: z.string() }),
  output: z.object({ docType: z.string(), fields: z.record(z.string(), z.any()), missing: z.array(z.string()), missingCount: z.number(), confidence: z.number() }),
  async run() {
    throw new Error('not run in this test')
  },
})
const registry = createRegistry([extractFields])
const catalog = catalogOf(registry)
let clients: string

const generate = (client: string, s: ProcessSpec = spec) => writeClientFiles(clients, client, generateClientFiles(s, catalog).files)

beforeAll(() => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  clients = mkdtempSync(join(repoRoot, '.data', 'cc-'))
})
afterAll(() => rmSync(clients, { recursive: true, force: true }))

describe('checking boxes that need code against their contracts', () => {
  it('finds the mappings the code could never accept, and still lists the boxes as needing code', () => {
    generate('leave')
    const check = checkClient(clients, 'leave', registry)
    expect(check.ok).toBe(false)
    expect(check.needsCode.map((n) => n.nodeId)).toEqual(['check_balance', 'record_leave'])
    const texts = check.errors.map((e) => e.text)
    for (const f of ['employeeName', 'startDate', 'endDate', 'leaveType']) expect(texts.some((t) => t.includes(`input "${f}"`) && /may be missing/.test(t))).toBe(true)
    expect(check.errors.find((e) => /"first" takes paths/.test(e.text))).toMatchObject({ box: 'record_leave', hint: expect.stringMatching(/only paths/) })
  })

  it('names the box by its label, so the owner and the builder can fix it', () => {
    const check = checkClient(clients, 'leave', registry)
    expect(check.errors[0].text).toMatch(/^The step "Check balance and manager in BambooHR" \(check_balance\)/)
  })

  it('passes once the contract accepts what the workflow gives it', () => {
    const fixed = structuredClone(spec)
    const cb = fixed.steps.find((s) => s.id === 'check_balance')!
    for (const f of cb.inputFields ?? []) if (f.name !== 'senderEmail') f.optional = true
    const rl = fixed.steps.find((s) => s.id === 'record_leave')!
    rl.inputs = { ...rl.inputs, approvedBy: '$.nodes.manager_review.by' }
    for (const f of rl.inputFields ?? []) if (f.name === 'approvedBy') f.optional = true
    generate('leave-fixed', fixed)
    const check = checkClient(clients, 'leave-fixed', registry)
    expect(check.errors).toEqual([])
    expect(check.ok).toBe(true)
    expect(check.needsCode).toHaveLength(2)
  })

  it('trusts a contract.ts edited by hand, and checks only the rest', () => {
    generate('leave-edited')
    const file = join(clients, 'leave-edited', 'components', 'code', 'check-balance', 'contract.ts')
    writeFileSync(file, readFileSync(file, 'utf8') + '\n// edited by hand\n')
    const check = checkClient(clients, 'leave-edited', registry)
    expect(check.errors.some((e) => e.box === 'check_balance')).toBe(false)
    expect(check.errors.some((e) => e.box === 'record_leave')).toBe(true)
  })

  it('behaves as before when the folder has no spec.json', () => {
    generate('leave-nospec')
    rmSync(join(clients, 'leave-nospec', 'spec.json'))
    const check = checkClient(clients, 'leave-nospec', registry)
    expect(check.ok).toBe(true)
    expect(check.needsCode).toHaveLength(2)
  })

  it('gives each stub the exits the spec names and refuses to run it', async () => {
    const ir = generateClientFiles(spec, catalog).ir
    const stub = contractStubs(spec, ir, registry).find((c) => c.name === 'code/check-balance')!
    expect(stub.ports).toEqual(['ok', 'down'])
    await expect(stub.run({ input: {}, config: {}, ctx: {} })).rejects.toThrow(/Build it/)
    expect(registry.has('code/check-balance')).toBe(false)
  })
})

describe('the problems shown above the steps', () => {
  it('call them steps, and leave the names in quotes alone', () => {
    const [issue] = plainIssues(['box "a" exit "box" goes to two boxes; use a for-each'], undefined)
    expect(issue!.text).toBe('The step "a" (a) exit "box" goes to two steps; use a for-each')
    expect(issue!.hint).toBe('Each exit can lead to only one step. Use a for-each to run things for many items.')
  })
})
