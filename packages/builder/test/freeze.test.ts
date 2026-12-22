import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { componentOf, freezeComponents, frozenDrift, frozenWrites, markStale, readFrozen, refreezeCode } from '../src/freeze.ts'

let dir: string
const put = (rel: string, text: string) => {
  mkdirSync(dirname(join(dir, rel)), { recursive: true })
  writeFileSync(join(dir, rel), text)
}
const C = 'components/code/sum'

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'freeze-'))
  put(`${C}/contract.ts`, 'export const contract = 1\n')
  put(`${C}/tests/cases.yaml`, 'cases: []\n')
  put(`${C}/README.md`, '# Sum\n')
  put(`${C}/component.ts`, 'export default {}\n')
  // a box that needs code but is not built yet
  put('components/code/later/contract.ts', 'export const contract = 2\n')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('accepted code is frozen', () => {
  it('records the contract, cases and code of accepted components, not their README, and only built ones', () => {
    const r = freezeComponents(dir, ['code/sum', 'code/later'], { build: 'b1', now: 'T' })
    expect(Object.keys(r.components)).toEqual(['code/sum'])
    expect(r.components['code/sum']).toMatchObject({ build: 'b1', acceptedAt: 'T' })
    expect(Object.keys(r.components['code/sum'].files).sort()).toEqual([`${C}/component.ts`, `${C}/contract.ts`, `${C}/tests/cases.yaml`])
    expect(readFrozen(dir)).toEqual(r)
    expect(frozenDrift(dir)).toEqual([])
  })

  it('names built components whose contract or cases Generate would rewrite, and ignores README and unbuilt ones', () => {
    const plan = [
      { path: `${C}/contract.ts`, status: 'changed' as const },
      { path: `${C}/README.md`, status: 'changed' as const },
      { path: `${C}/tests/cases.yaml`, status: 'kept' as const },
      { path: 'components/code/later/contract.ts', status: 'changed' as const },
      { path: 'workflow.yaml', status: 'changed' as const },
    ]
    // built before freezing existed counts too: component.ts is there
    expect(frozenWrites(dir, plan)).toEqual([{ use: 'code/sum', files: [`${C}/contract.ts`] }])
    expect(frozenWrites(dir, [{ path: `${C}/contract.ts`, status: 'same' }])).toEqual([])
  })

  it('once the owner agrees, the component is marked to be built again and is not asked about again; accepting a new build clears it', () => {
    freezeComponents(dir, ['code/sum'])
    markStale(dir, ['code/sum'], 'T2')
    expect(readFrozen(dir).stale).toEqual({ 'code/sum': { since: 'T2' } })
    expect(frozenWrites(dir, [{ path: `${C}/contract.ts`, status: 'changed' }])).toEqual([])
    put(`${C}/contract.ts`, 'export const contract = 3\n')
    expect(frozenDrift(dir)).toEqual([]) // a stale component is waiting for its new build
    freezeComponents(dir, ['code/sum'])
    expect(readFrozen(dir).stale).toEqual({})
    expect(frozenDrift(dir)).toEqual([])
  })

  it('reports accepted code changed outside the console, but not a Code tab save or CRLF line ends', () => {
    freezeComponents(dir, ['code/sum'])
    put(`${C}/contract.ts`, 'export const contract = 1\r\n')
    expect(frozenDrift(dir)).toEqual([])
    put(`${C}/component.ts`, 'export default { changed: true }\n')
    expect(frozenDrift(dir)).toEqual([{ use: 'code/sum', files: [{ path: `${C}/component.ts`, was: 'changed' }] }])
    refreezeCode(dir, 'code/sum')
    expect(frozenDrift(dir)).toEqual([])
    rmSync(join(dir, C, 'tests'), { recursive: true })
    expect(frozenDrift(dir)).toEqual([{ use: 'code/sum', files: [{ path: `${C}/tests/cases.yaml`, was: 'gone' }] }])
  })

  it('reads a broken or missing record as empty, and finds the component of a path', () => {
    expect(readFrozen(dir)).toEqual({ version: 1, components: {}, stale: {} })
    put('.jiffy/frozen.json', '{not json')
    expect(readFrozen(dir).components).toEqual({})
    expect(componentOf('components/code/sum/tests/cases.yaml')).toBe('code/sum')
    expect(componentOf('components\\code\\sum\\contract.ts')).toBe('code/sum')
    expect(componentOf('workflow.yaml')).toBeUndefined()
    expect(readFileSync(join(dir, '.jiffy', 'frozen.json'), 'utf8')).toBe('{not json')
  })
})
