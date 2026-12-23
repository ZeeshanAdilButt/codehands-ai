import { describe, expect, it } from 'vitest'
import { envOfLabel, practiceIn } from '../web/src/practice.ts'

describe('pretend systems a workflow would use', () => {
  const conns = [
    { name: 'erp', env: 'live', kind: 'pglite' },
    { name: 'erp-api', env: 'live', kind: 'fake' },
    { name: 'erp-api', env: 'staging', kind: 'fake' },
    { name: 'mail', env: 'live', kind: 'gmail' },
    { name: 'other', env: 'live', kind: 'fake' },
  ]
  const ir = { nodes: { a: { config: { connection: 'erp' } }, b: { config: { connection: 'erp-api' } }, c: { config: { connection: 'mail' } } } }
  it('names the stand-ins the workflow uses in that environment, and nothing real', () => {
    expect(practiceIn(conns, ir, 'live')).toEqual(['erp', 'erp-api'])
    expect(practiceIn(conns, ir, 'staging')).toEqual(['erp-api'])
  })
  it('a run used the systems of its label, so a test of the live version used the live ones', () => {
    expect(['draft', 'staging', 'live', 'canary'].map(envOfLabel)).toEqual(['staging', 'staging', 'live', 'live'])
  })
  it('says nothing before both are loaded', () => {
    expect(practiceIn(undefined, ir, 'live')).toEqual([])
    expect(practiceIn(conns, undefined, 'live')).toEqual([])
  })
})
