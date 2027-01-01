import { describe, expect, it } from 'vitest'
import { licenceSeller } from '../../console/src/licence.ts'
// @ts-expect-error a build script without types
import { licenceForBuild } from '../scripts/licence-build.mjs'

const ID = '11111111-2222-4333-8444-555555555555'
const live = { JIFFY_POLAR_ORGANIZATION: ID, JIFFY_POLAR_SERVER: 'production', JIFFY_POLAR_BENEFIT: ID, JIFFY_POLAR_CHECKOUT: 'https://buy.polar.sh/polar_cl_x' }

describe('the seller in a packaged app', () => {
  it('is left out when nothing is set, also when the release passes empty values', () => {
    expect(licenceForBuild({})).toBeUndefined()
    expect(licenceForBuild({ JIFFY_POLAR_ORGANIZATION: '', JIFFY_POLAR_SERVER: '' })).toBeUndefined()
  })
  it('is what the app reads', () => {
    expect(licenceSeller(licenceForBuild({ ...live, PATH: 'x' }))).toEqual({ server: 'production', organization: ID, benefit: ID, checkout: live.JIFFY_POLAR_CHECKOUT })
  })
  it('stops the build at a wrong or a forgotten value', () => {
    for (const wrong of [{ JIFFY_POLAR_ORGANIZATION: '' }, { JIFFY_POLAR_SERVER: '' }, { JIFFY_POLAR_BENEFIT: '' }, { JIFFY_POLAR_CHECKOUT: 'http://polar.sh/x' }]) expect(() => licenceForBuild({ ...live, ...wrong })).toThrow(/JIFFY_POLAR/)
  })
})
