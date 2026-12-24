import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vendorSdk } from '../src/project/sdk.ts'

const repo = join(__dirname, '..', '..', '..')
const root = mkdtempSync(join(tmpdir(), 'jiffy-copy-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('copying a folder to a path outside ASCII', () => {
  it('puts the files in that folder, on Node 22 too', () => {
    const zodDir = join(root, 'zod')
    mkdirSync(join(zodDir, 'v4'), { recursive: true })
    writeFileSync(join(zodDir, 'package.json'), '{}')
    writeFileSync(join(zodDir, 'v4', 'index.js'), '')
    const project = join(root, 'José 中')
    vendorSdk(project, { root: repo, zodDir })
    expect(existsSync(join(project, '.jiffy', 'sdk', 'node_modules', 'zod', 'v4', 'index.js'))).toBe(true)
    expect(readdirSync(root).sort()).toEqual(['José 中', 'zod'])
  })
})
