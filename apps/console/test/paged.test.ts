import { describe, expect, it } from 'vitest'
import { mergeRows } from '../web/src/merge-rows.ts'

const r = (id: string, at: string, note = '') => ({ id, at, note })

describe('rows loaded page by page', () => {
  it('keeps what is loaded, takes the newer copy of a row and stays newest first', () => {
    const have = [r('c', '3'), r('b', '2'), r('a', '1')]
    const got = mergeRows(have, [r('d', '4'), r('c', '3', 'changed')], (x) => x.at)
    expect(got.map((x) => x.id)).toEqual(['d', 'c', 'b', 'a'])
    expect(got[1].note).toBe('changed')
  })
  it('does not list a row twice when new ones pushed it onto the next page', () => {
    expect(mergeRows([r('b', '2')], [r('b', '2'), r('a', '1')], (x) => x.at).map((x) => x.id)).toEqual(['b', 'a'])
  })
})
