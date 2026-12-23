import { describe, expect, it } from 'vitest'
import { readDraft, writeDraft } from '../web/src/session-draft.ts'

const store = () => {
  const m = new Map<string, string>()
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), size: () => m.size }
}

describe('a form that is not sent yet', () => {
  it('comes back after leaving the screen, and is gone once cleared', () => {
    const s = store()
    writeDraft('k', { client: 'Acme', text: 'Orders arrive by email' }, s)
    expect(readDraft('k', { client: '', text: '' }, s)).toEqual({ client: 'Acme', text: 'Orders arrive by email' })
    writeDraft('k', { client: '', text: '' }, s)
    expect(s.size()).toBe(0)
  })
  it('starts empty when there is nothing, or storage is broken', () => {
    expect(readDraft('k', { text: '' }, store())).toEqual({ text: '' })
    const broken = { getItem: () => { throw new Error('blocked') }, setItem: () => { throw new Error('blocked') }, removeItem: () => {} }
    expect(readDraft('k', { text: '' }, broken)).toEqual({ text: '' })
    expect(() => writeDraft('k', { text: 'x' }, broken)).not.toThrow()
  })
})
