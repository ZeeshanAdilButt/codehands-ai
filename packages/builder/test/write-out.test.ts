import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { parseWorkflowYaml } from '@ap/core'
import { makeFolder, plainPath, renameStep, renderWorkflow, writeOut, type WriteOutInput } from '../src/write-out.ts'

const ir = parseWorkflowYaml(`workflow: bills
description: Bills are read and posted.
nodes:
  start: { use: triggers/document, label: A bill arrives }
  read: { use: agents/read-bill, label: Read it, config: { model: fake-reader, prompt: read-bill.main }, in: { text: $.trigger.text } }
  ok: { use: decisions/rules, config: { rules: [data.total < 100] }, in: { data: { first: [$.nodes.read, $.trigger] } }, max_visits: 2 }
  post: { use: actions/post-bill, in: { bill: $.nodes.read } }
edges:
  - start -> read
  - read -> ok
  - ok.yes -> post
`)
const source = (name: string) => `import { defineComponent } from '@ap/components'\nimport { Bill } from './schemas.ts'\nexport default defineComponent({\n  name: '${name}',\n})\n`
const step = (use: string) => ({ use, as: `${use}-copy`, what: 'Does it.', source: source(use), shapes: 'export const Bill = 1\n' })
const input = (o: Partial<WriteOutInput> = {}): WriteOutInput => ({ ir, prompts: { 'read-bill.main': 'Read the bill.' }, copied: [step('agents/read-bill'), step('actions/post-bill')], connections: [], ...o })
const textOf = (o: WriteOutInput, path: string) => writeOut(o).files.find((f) => f.path === path)?.content

describe('the files of a workflow that had none', () => {
  it('writes a workflow that reads back the same', () => {
    expect(parseWorkflowYaml(renderWorkflow(ir))).toEqual(ir)
  })

  it('copies the steps under new names and keeps the step ids, the prompts and the shared shapes', () => {
    const out = writeOut(input())
    expect(out.files.map((f) => f.path).sort()).toEqual([
      'README.md', 'components/actions/post-bill-copy/README.md', 'components/actions/post-bill-copy/component.ts',
      'components/agents/read-bill-copy/README.md', 'components/agents/read-bill-copy/component.ts',
      'connections.yaml', 'prompts/read-bill.main.md', 'schemas/index.ts', 'tests/cases.yaml', 'workflow.yaml',
    ])
    const back = parseWorkflowYaml(textOf(input(), 'workflow.yaml')!)
    expect(Object.keys(back.nodes)).toEqual(Object.keys(ir.nodes))
    expect([back.nodes.read.use, back.nodes.ok.use]).toEqual(['agents/read-bill-copy', 'decisions/rules'])
    expect(textOf(input(), 'components/agents/read-bill-copy/component.ts')).toContain(`from '../../../schemas/index.ts'`)
  })

  it('puts settings changed on the screen into the workflow', () => {
    const back = parseWorkflowYaml(textOf(input({ nodeConfig: { read: { model: 'fake-fast' } } }), 'workflow.yaml')!)
    expect(back.nodes.read.config).toEqual({ model: 'fake-fast', prompt: 'read-bill.main' })
  })

  it('takes the code a deployment carries, without the folder it came from', () => {
    const file = 'old-folder/components/agents/read-bill/component.ts'
    const out = writeOut(input({ copied: [], code: { version: 1, components: { 'agents/read-bill': file }, files: { [file]: 'x', 'old-folder/tables.yaml': 'tables: []\n' } } }))
    expect(out.files.map((f) => f.path)).toEqual(expect.arrayContaining(['components/agents/read-bill/component.ts', 'tables.yaml']))
    expect(out.ir.nodes.read.use).toBe('agents/read-bill')
  })

  it.each(['f/../../evil.ts', 'f/..\\evil.ts', 'f/C:/evil.ts', 'f/.env', 'f/components/../x.ts', 'f/a:b.ts', 'f/nul.ts', 'evil.ts', 'f//x.ts'])('refuses stored code called %j', (path) => {
    expect(() => writeOut(input({ code: { version: 1, components: {}, files: { [path]: 'x' } } }))).toThrow(/cannot be used/)
  })

  it('refuses a prompt whose name is a path, and two files Windows takes for one', () => {
    expect(() => writeOut(input({ prompts: { '../x': 'a' } }))).toThrow(/cannot be used/)
    expect(() => writeOut(input({ prompts: { 'Read.main': 'a', 'read.main': 'b' } }))).toThrow(/Two different files/)
  })

  it('refuses a step made of several platform files, or one that does not say its name once', () => {
    expect(() => renameStep({ ...step('code/x'), source: `import './more.ts'\n${source('code/x')}` })).toThrow(/several files/)
    expect(() => renameStep({ ...step('code/x'), source: 'export default 1' })).toThrow(/name in one place/)
  })

  it('knows a plain path', () => {
    expect(['workflow.yaml', 'prompts/read.main.md'].every(plainPath)).toBe(true)
    expect(['', '..', 'a/..', '/a', 'a/', 'a\\b', 'a.', 'com1.ts'].some(plainPath)).toBe(false)
  })
})

describe('making the folder', () => {
  let top: string
  beforeEach(() => { top = mkdtempSync(join(tmpdir(), 'write-out-')) })
  afterEach(() => rmSync(top, { recursive: true, force: true }))

  it('writes the files', () => {
    makeFolder(join(top, 'shop', 'bills'), writeOut(input()).files)
    expect(readFileSync(join(top, 'shop', 'bills', 'prompts', 'read-bill.main.md'), 'utf8')).toBe('Read the bill.\n')
  })
  it('never touches a folder that is there', () => {
    mkdirSync(join(top, 'bills'))
    writeFileSync(join(top, 'bills', 'mine.txt'), 'mine')
    expect(() => makeFolder(join(top, 'bills'), writeOut(input()).files)).toThrow()
    expect(readdirSync(join(top, 'bills'))).toEqual(['mine.txt'])
  })
  it('leaves nothing behind when a file cannot be written', () => {
    expect(() => makeFolder(join(top, 'bills'), [{ path: 'a.txt', content: '' }, { path: '../evil.txt', content: '' }])).toThrow()
    expect(existsSync(join(top, 'bills'))).toBe(false)
    expect(existsSync(join(top, 'evil.txt'))).toBe(false)
  })
})
