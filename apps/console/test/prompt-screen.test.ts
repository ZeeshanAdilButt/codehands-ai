import { describe, expect, it } from 'vitest'
import { activeLayers, draftOf, writtenBy } from '../web/src/prompt-view.ts'

describe('what the prompt screen shows', () => {
  const v = (version: number, labels: string[]) => ({ version, labels })

  it('opens on the draft, which Deploy as draft takes, not on the live version', () => {
    expect(draftOf([v(3, []), v(2, ['draft']), v(1, ['live'])])?.version).toBe(2)
    expect(draftOf([v(2, []), v(1, ['live'])])?.version).toBe(2)
    expect(draftOf([])).toBeUndefined()
  })

  it('lists one current text per customer, by name', () => {
    const rows = [
      { customer: 'zed', text: 'z', active: true },
      { customer: 'acme', text: 'new', active: true },
      { customer: 'acme', text: 'old', active: false },
    ]
    expect(activeLayers(rows).map((l) => [l.customer, l.text])).toEqual([['acme', 'new'], ['zed', 'z']])
  })

  it('says a version came from files instead of naming the deploy', () => {
    expect(writtenBy('builder')).toBe('from files')
    expect(writtenBy('seed')).toBe('from files')
    expect(writtenBy('console')).toBe('console')
    expect(writtenBy('owner@example.test')).toBe('owner@example.test')
    expect(writtenBy(null)).toBe('')
  })
})
