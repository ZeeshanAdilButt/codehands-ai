import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MAX_SHOWN_BYTES, folderFile, listFolder, readFolderFile } from '../src/folder-files.ts'

let top: string
let dir: string
const put = (path: string, text: string | Buffer) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

beforeEach(() => {
  top = mkdtempSync(join(tmpdir(), 'folder-files-'))
  dir = join(top, 'shop', 'orders')
  put(join(dir, 'workflow.yaml'), 'workflow: orders\n')
  put(join(dir, 'prompts', 'read.main.md'), 'Read it.\n')
  put(join(dir, '.jiffy', 'manifest.json'), '{}')
  put(join(dir, '.env'), 'KEY=made-up\n')
  put(join(top, 'shop', 'other', 'workflow.yaml'), 'workflow: other\n')
  put(join(top, 'outside.txt'), 'outside\n')
})
afterEach(() => rmSync(top, { recursive: true, force: true }))

describe('the files of a client folder', () => {
  it('lists the files, without what programs hide', () => {
    expect(listFolder(dir).map((f) => f.path)).toEqual(['prompts/read.main.md', 'workflow.yaml'])
  })

  it('gives a file of the list and what it holds', () => {
    expect(readFolderFile(dir, 'prompts/read.main.md')).toMatchObject({ content: 'Read it.\n', size: 9 })
  })

  it.each([
    '../other/workflow.yaml', '..\\other\\workflow.yaml', '../../outside.txt', 'prompts/../../other/workflow.yaml', 'prompts/../workflow.yaml',
    './workflow.yaml', '/workflow.yaml', 'prompts\\read.main.md', 'prompts//read.main.md', '.env', '.jiffy/manifest.json', '', '.', 'prompts',
    'workflow.yaml ', 'workflow.yaml::$DATA', 'workflow.yaml\0', 'WORKFLOW.YAML', 'file:///etc/hosts', 'C:\\Windows\\win.ini', '\\\\server\\share\\x',
  ])('refuses %j', (path) => {
    expect(folderFile(dir, path)).toBeUndefined()
    expect(readFolderFile(dir, path)).toBeUndefined()
  })

  it('refuses the full path of a file, also of one inside', () => {
    expect(readFolderFile(dir, join(top, 'outside.txt'))).toBeUndefined()
    expect(readFolderFile(dir, join(dir, 'workflow.yaml'))).toBeUndefined()
  })

  it('leaves out a linked folder that leads outside', () => {
    symlinkSync(join(top, 'shop', 'other'), join(dir, 'linked'), 'junction')
    expect(listFolder(dir).some((f) => f.path.startsWith('linked'))).toBe(false)
    expect(readFolderFile(dir, 'linked/workflow.yaml')).toBeUndefined()
  })

  it('does not show a very large file or one that is not text', () => {
    put(join(dir, 'fixtures', 'big.txt'), 'x'.repeat(MAX_SHOWN_BYTES + 1))
    put(join(dir, 'fixtures', 'scan.pdf'), Buffer.from([1, 0, 2]))
    expect(readFolderFile(dir, 'fixtures/big.txt')).toMatchObject({ notShown: 'large' })
    expect(readFolderFile(dir, 'fixtures/scan.pdf')).toMatchObject({ notShown: 'not text' })
  })
})
