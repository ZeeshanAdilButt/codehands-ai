import { describe, expect, it } from 'vitest'
import { currentVersion, planPrompt, type SyncVersion } from '../src/prompt-sync.ts'

const NOTE = 'from clients/acme'
/** Versions newest first, as PromptService.versions returns them. */
const list = (...oldestFirst: [text: string, createdBy: string, note?: string, labels?: string[]][]): SyncVersion[] =>
  oldestFirst.map(([text, createdBy, note, labels = []], i) => ({ id: `pv${i + 1}`, version: i + 1, text, createdBy, note: note ?? null, labels })).reverse()

const imported = (text: string, labels: string[] = []): [string, string, string, string[]] => [text, 'builder', NOTE, labels]
const screen = (text: string, labels: string[] = []): [string, string, string, string[]] => [text, 'owner@example.test', 'edited in the console', labels]

describe('currentVersion', () => {
  it('is the draft, which is what a deployment pins, and the newest version when there is no draft', () => {
    expect(currentVersion(list(imported('a', ['draft']), screen('b', ['proposed'])))?.text).toBe('a')
    expect(currentVersion(list(imported('a', ['live']), screen('b')))?.text).toBe('b')
    expect(currentVersion([])).toBeUndefined()
  })
})

describe('planPrompt', () => {
  const plan = (versions: SyncVersion[], file: string) => planPrompt(versions, file, NOTE).action

  it('takes the file of a prompt that has no version yet', () => {
    expect(plan([], 'a')).toBe('import')
  })

  it('does nothing when the file and the screen say the same', () => {
    expect(plan(list(imported('a', ['draft'])), 'a')).toBe('none')
  })

  it('records a screen edit that was copied into the file as taken, so a later change asks only if both moved', () => {
    expect(plan(list(imported('a'), screen('b', ['draft'])), 'b')).toBe('record')
    const after = list(imported('a'), screen('b'), imported('b', ['draft']))
    expect(plan(after, 'b2')).toBe('import')
  })

  it('ignores Windows line endings and outer blank lines', () => {
    expect(plan(list(imported('one\ntwo', ['draft'])), 'one\r\ntwo\r\n')).toBe('none')
  })

  it('takes a changed file when nobody edited the prompt on screen', () => {
    expect(plan(list(imported('a', ['draft'])), 'a2')).toBe('import')
  })

  it('keeps a screen edit when the file did not change', () => {
    expect(plan(list(imported('a'), screen('b', ['draft'])), 'a')).toBe('keep')
  })

  it('asks when both the file and the screen changed', () => {
    expect(plan(list(imported('a'), screen('b', ['draft'])), 'c')).toBe('conflict')
  })

  it('asks when the file went back to older text after the screen changed', () => {
    expect(plan(list(imported('a'), imported('a2'), screen('b', ['draft'])), 'a')).toBe('conflict')
  })

  it('counts a kept file text as seen, so the same file does not ask again', () => {
    // "keep the screen text" records the file text and saves the screen text again on top of it
    const v = list(imported('a'), screen('b'), imported('c'), screen('b', ['draft']))
    expect(plan(v, 'c')).toBe('keep')
    expect(plan(v, 'd')).toBe('conflict')
  })

  it('keeps an older version the owner went back to while the file is unchanged', () => {
    expect(plan(list(imported('a'), imported('a2'), screen('a', ['draft'])), 'a2')).toBe('keep')
  })

  it('keeps a draft label moved back to an older version while the file is unchanged', () => {
    expect(plan(list(imported('a', ['draft']), imported('a2')), 'a2')).toBe('keep')
    expect(plan(list(imported('a', ['draft']), imported('a2')), 'a3')).toBe('conflict')
  })

  it('does not let a second folder with the same key replace words typed on screen, even once another folder took them', () => {
    const v = list(imported('a'), screen('s'), imported('s', ['draft']))
    expect(planPrompt(v, 'a', 'from clients/other').action).toBe('keep')
    expect(planPrompt(v, 'x', 'from clients/other').action).toBe('conflict')
  })

  it('takes the file when the current text came from another folder or a blueprint seed', () => {
    expect(plan(list(['seeded', 'seed', 'first version', ['draft']]), 'a')).toBe('import')
    expect(plan(list(imported('a'), ['other', 'builder', 'from clients/other', ['draft']]), 'a')).toBe('import')
  })

  it('with no earlier take from this folder, a file that matches an older version is unchanged and anything else asks', () => {
    const v = list(['seeded', 'seed', 'first version', ['live']], screen('b', ['draft']))
    expect(plan(v, 'seeded')).toBe('keep')
    expect(plan(v, 'c')).toBe('conflict')
  })
})
