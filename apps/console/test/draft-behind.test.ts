import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseWorkflowYaml } from '@ap/core'
import { filesAheadOf } from '../src/draft-behind.ts'
import type { SyncVersion } from '../src/prompt-sync.ts'
import { behindWords, modelWords } from '../web/src/draft-behind.ts'

const yaml = (model: string) => `workflow: tickets\nnodes:\n  start: { use: triggers/webhook }\n  sort: { use: agents/sort, config: { model: ${model}, prompt: sort.main } }\nedges: [start -> sort]\n`
const NOTE = 'from clients/tickets'
const taken = (id: string, version: number, text: string): SyncVersion => ({ id, version, text, note: NOTE, createdBy: 'builder', labels: ['draft'] })
const typed = (id: string, version: number, text: string): SyncVersion => ({ id, version, text, note: null, createdBy: 'owner', labels: ['draft'] })

let root: string | undefined
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }) })
const folder = (model: string, prompt: string) => {
  root = mkdtempSync(join(tmpdir(), 'draft-behind-'))
  mkdirSync(join(root, 'prompts'))
  writeFileSync(join(root, 'workflow.yaml'), yaml(model))
  writeFileSync(join(root, 'prompts', 'sort.main.md'), prompt)
  return root
}
const draft = (pinned: string) => ({ ir: parseWorkflowYaml(yaml('fake-fast')), tuning: { prompts: { 'sort.main': pinned } }, code: null })
const ahead = (dir: string, pinned: string, versions: SyncVersion[]) => filesAheadOf(draft(pinned), 'tickets', dir, async () => versions)

describe('the files a draft does not have yet', () => {
  it('is empty when the draft was made from these files', async () => {
    expect(await ahead(folder('fake-fast', 'Sort it.\r\n'), 'v1', [taken('v1', 1, 'Sort it.')])).toEqual([])
  })

  it('names the workflow and a prompt that changed in the files', async () => {
    expect(await ahead(folder('fake-reader', 'Sort it well.'), 'v1', [taken('v1', 1, 'Sort it.')])).toEqual(['prompts/sort.main.md', 'workflow.yaml'])
  })

  it('leaves out a prompt that was changed on screen: there the draft is the newer one', async () => {
    expect(await ahead(folder('fake-fast', 'Sort it.'), 'v2', [typed('v2', 2, 'Sort it by hand.'), { ...taken('v1', 1, 'Sort it.'), labels: [] }])).toEqual([])
  })

  it('says it in words', () => {
    expect(behindWords(['workflow.yaml'])).toBe('A test runs the draft, without your changes to the workflow.')
    expect(behindWords(['prompts/sort.main.md', 'workflow.yaml'])).toBe('A test runs the draft, without your changes to the prompt sort.main and the workflow.')
    expect(behindWords(['a.ts', 'b.ts', 'c.ts', 'd.ts'])).toBe('A test runs the draft, without your changes to a.ts, b.ts and 2 more files.')
    expect(modelWords([])).toBe('')
    expect(modelWords(['Sort', 'Draft'])).toBe(' Deploying puts the model you chose on screen for Sort and Draft back to the one in the files.')
  })
})
