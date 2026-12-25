import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { defineComponent } from '@ap/core'
import { createRegistry } from '@ap/components'
import {
  REBUILD_FILE, catalogOf, generateFolder, interviewFromFolder, planWrite, readBlueprintSamples, rebuildCheck, writeClientFiles, writeRebuildRecord, type BlueprintSource, type ProcessSpec,
} from '../src/index.ts'

/**
 * The rebuild check: spec.json plus the recorded inputs of the last Generate must make exactly the same files again.
 * The fixture is the spec a real Ask AI interview wrote (supplier invoices).
 */
const here = fileURLToPath(new URL('.', import.meta.url))
const spec = JSON.parse(readFileSync(join(here, 'fixtures', 'invoice-review-exits.spec.json'), 'utf8')) as ProcessSpec
const catalog = catalogOf(createRegistry())
const notes = ['Not discussed yet: how late a goods receipt may arrive']

const bpDir = join(here, '..', '..', '..', 'blueprints', 'invoice-matching')
const invoiceBlueprint: BlueprintSource = {
  name: 'invoice-matching',
  title: 'Supplier invoice matching',
  samples: readBlueprintSamples(bpDir),
  prompts: { 'read-invoice.main': readFileSync(join(bpDir, 'prompts', 'read-invoice.main.md'), 'utf8') },
}
const noBlueprints = () => undefined

let clients: string
afterEach(() => clients && rmSync(clients, { recursive: true, force: true }))

/** Generates into a scratch folder the way the console's Generate does, and returns the folder. */
function generate(s: ProcessSpec = spec, bp?: BlueprintSource): string {
  clients = mkdtempSync(join(tmpdir(), 'rebuild-'))
  const g = generateFolder(s, catalog, { notes }, bp)
  const r = writeClientFiles(clients, 'acme', g.files)
  writeRebuildRecord(r.dir, g.record)
  return r.dir
}

describe('rebuild check', () => {
  it('a fresh folder comes out the same, file for file', () => {
    const dir = generate()
    const r = rebuildCheck(dir, catalog, noBlueprints)
    expect(r.reason).toBeUndefined()
    expect(r).toMatchObject({ ok: true, specEdited: false, differs: [], editedByHand: [] })
    const rec = JSON.parse(readFileSync(join(dir, REBUILD_FILE), 'utf8'))
    expect(r.checked).toBe(Object.keys(rec.files).length)
    expect(Object.keys(rec.files)).toEqual(expect.arrayContaining(['workflow.yaml', 'spec.json', 'README.md', 'tests/cases.yaml', 'components/agents/read-invoice/contract.ts']))
    expect(rec.inputs).toEqual({ notes })
  })

  it('the README notes are part of the record, so they are made again too', () => {
    const dir = generate()
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toContain('how late a goods receipt may arrive')
    expect(rebuildCheck(dir, catalog, noBlueprints).ok).toBe(true)
  })

  it('a file the owner edited is listed but does not fail the check', () => {
    const dir = generate()
    writeFileSync(join(dir, 'README.md'), '# my own notes\n')
    const r = rebuildCheck(dir, catalog, noBlueprints)
    expect(r.ok).toBe(true)
    expect(r.editedByHand).toEqual(['README.md'])
  })

  it('CRLF line ends from git or an editor are not an edit', () => {
    const dir = generate()
    const f = join(dir, 'workflow.yaml')
    writeFileSync(f, readFileSync(f, 'utf8').replace(/\n/g, '\r\n'))
    expect(planWrite(dir, [{ path: 'workflow.yaml', content: 'a new plan' }])[0].status).toBe('changed')
    const restored = interviewFromFolder(clients, { id: 'iv-resume', tenant: 'demo', client: 'acme', blueprint: noBlueprints })
    expect(restored.topics.trigger.status).toBe('partial')
    expect(restored.messages).toEqual([])
    expect(rebuildCheck(dir, catalog, noBlueprints)).toMatchObject({ ok: true, editedByHand: [] })
  })

  it('uses the installed blueprint and refuses missing blueprints or malformed context', () => {
    const dir = generate(spec, invoiceBlueprint)
    const opts = { id: 'iv-resume', tenant: 'demo', client: 'acme', blueprint: noBlueprints }
    expect(() => interviewFromFolder(clients, opts)).toThrow(/blueprint/)
    const bp = { name: invoiceBlueprint.name, title: invoiceBlueprint.title, summary: '', interview: [], peopleInTheLoop: [] }
    expect(interviewFromFolder(clients, { ...opts, blueprint: name => name === bp.name ? bp : undefined }).blueprint).toEqual(bp)
    writeFileSync(join(dir, REBUILD_FILE), '{broken')
    expect(() => interviewFromFolder(clients, opts)).toThrow()
  })

  it('spec.json edited by hand fails, and names the files it would change', () => {
    const dir = generate()
    const edited = { ...spec, steps: spec.steps.map((s) => (s.id === 'post_bill' ? { ...s, label: 'Pay the supplier' } : s)) }
    writeFileSync(join(dir, 'spec.json'), JSON.stringify(edited, null, 2) + '\n')
    const r = rebuildCheck(dir, catalog, noBlueprints)
    expect(r.ok).toBe(false)
    expect(r.specEdited).toBe(true)
    expect(r.differs.map((d) => d.path)).toEqual(expect.arrayContaining(['workflow.yaml', 'spec.json', 'README.md']))
    expect(r.differs.every((d) => d.was === 'changed')).toBe(true)
  })

  it('a library change that alters what the same spec generates fails, file by file', () => {
    const dir = generate()
    // the library gains a component the spec already names: its box no longer needs code, so its contract is not made
    const postBill = defineComponent({
      kind: 'action',
      name: 'actions/post-bill',
      config: z.object({}),
      input: z.object({}),
      output: z.object({}),
      async run() {
        return {}
      },
    })
    const r = rebuildCheck(dir, catalogOf(createRegistry([postBill])), noBlueprints)
    expect(r.ok).toBe(false)
    expect(r.specEdited).toBe(false)
    expect(r.differs).toEqual(expect.arrayContaining([{ path: 'components/actions/post-bill/contract.ts', was: 'gone' }]))
  })

  it('a folder made from a blueprint records it, and rebuilds with its samples and prompts', () => {
    const dir = generate(spec, invoiceBlueprint)
    const rec = JSON.parse(readFileSync(join(dir, REBUILD_FILE), 'utf8'))
    expect(rec.inputs.blueprint).toBe('invoice-matching')
    expect(Object.keys(rec.files)).toEqual(expect.arrayContaining(['blueprint.json', ...invoiceBlueprint.samples.fixtures.map((f) => f.path)]))
    expect(rebuildCheck(dir, catalog, (n) => (n === 'invoice-matching' ? invoiceBlueprint : undefined)).ok).toBe(true)
    expect(rebuildCheck(dir, catalog, noBlueprints).reason).toMatch(/blueprint "invoice-matching", which is not installed/)
  })

  it('says plainly when it cannot run', () => {
    const dir = generate()
    rmSync(join(dir, REBUILD_FILE))
    expect(rebuildCheck(dir, catalog, noBlueprints)).toMatchObject({ ok: false, reason: expect.stringMatching(/Press Generate once/) })
    expect(existsSync(join(dir, 'spec.json'))).toBe(true)
    rmSync(join(dir, 'spec.json'))
    expect(rebuildCheck(dir, catalog, noBlueprints).reason).toMatch(/no spec.json/)
  })
})
