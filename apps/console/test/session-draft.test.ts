import { describe, expect, it } from 'vitest'
import { readChanges, readDraft, writeChanges, writeDraft } from '../web/src/session-draft.ts'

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

describe('changes to a workflow that are not saved yet', () => {
  it('come back after another tab or screen, and are gone once saved or undone', () => {
    const s = store()
    writeChanges('try:t:w', { 'route.kind': 'new text\nsecond line' }, { route: 'claude-code' }, s)
    expect(readChanges('try:t:w', s)).toEqual({ texts: { 'route.kind': 'new text\nsecond line' }, models: { route: 'claude-code' } })
    expect(readChanges('try:t:other', s)).toEqual({ texts: {}, models: {} })
    writeChanges('try:t:w', {}, {}, s)
    expect(s.size()).toBe(0)
  })
  it('keep a prompt that was emptied on purpose', () => {
    const s = store()
    writeChanges('k', { p: '' }, {}, s)
    expect(readChanges('k', s).texts).toEqual({ p: '' })
  })
})
