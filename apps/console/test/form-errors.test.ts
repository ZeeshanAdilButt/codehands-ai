import { afterEach, describe, expect, it, vi } from 'vitest'
import { PUT } from '../web/src/api'
import { linkPatch } from '../web/src/screens/ReviewNotices'

afterEach(() => vi.unstubAllGlobals())

describe('a refused form says which field was wrong', () => {
  it('shows the list of what was wrong, not only "bad request"', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: 'bad request', issues: ['linkHours: Too small: expected number to be >=1'] }), { status: 400 }))
    await expect(PUT('/v1/review-notices', {})).rejects.toThrow('bad request: linkHours: Too small: expected number to be >=1')
  })

  it('leaves the hours out when answering from the email is off, so it can always be switched off', () => {
    expect(linkPatch(false, 0)).toEqual({ answerLinks: false })
  })

  it('sends the hours when links are on, and names the field when they are out of range', () => {
    expect(linkPatch(true, 48)).toEqual({ answerLinks: true, linkHours: 48 })
    for (const bad of [0, 169, 1.5]) expect(linkPatch(true, bad)).toEqual({ error: 'Hours a link works must be a whole number from 1 to 168.' })
  })
})
