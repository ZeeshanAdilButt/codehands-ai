import { describe, expect, it } from 'vitest'
import { canMakeNow, needsLooking, otherWaiting, setupLines, testWaitingWords, type DocumentsChat } from '../web/src/setup-report.ts'

/** What the screens say about the documents and chat of a folder after a deploy, a test that deployed and a first draft. */
const nothing: DocumentsChat = { collections: { made: [], there: [], notMade: [] }, assistants: { made: [], there: [], waiting: [] }, notes: [] }

describe('what a setup made, left and changed', () => {
  it('says nothing of a setup that did and left nothing', () => {
    expect(setupLines(nothing)).toEqual([])
    expect(needsLooking(nothing, [])).toBe(false)
  })

  it('names what was made, what was there, what was changed and what waits, each with why', () => {
    const s: DocumentsChat = {
      collections: { made: ['articles'], there: ['prices', 'terms'], notMade: [{ name: 'contracts', why: 'each customer has one of their own' }] },
      assistants: { made: ['desk'], there: ['help', 'shop'], changed: ['shop'], waiting: [{ name: 'tariff-help', why: 'the workspace does not have the table "orders" yet' }] },
      notes: [],
    }
    expect(setupLines(s)).toEqual([
      'Made the collection "articles" and the chat assistant "desk".',
      'Already there: the collections "prices", "terms" and the chat assistant "help".',
      'Changed the chat assistant "shop".',
      'Not made: the collection "contracts": each customer has one of their own.',
      'Waiting: the chat assistant "tariff-help": the workspace does not have the table "orders" yet.',
    ])
    expect(needsLooking(s, [])).toBe(true)
  })

  it('does not name a waiting assistant twice', () => {
    const s = { ...nothing, assistants: { made: [], there: [], waiting: [{ name: 'help', why: 'a' }] } }
    expect(otherWaiting([{ name: 'help', why: 'b' }, { name: 'desk', why: 'c' }], s)).toEqual([{ name: 'desk', why: 'c' }])
    expect(otherWaiting(undefined, undefined)).toEqual([])
  })
})

describe('what a test run or a try says about the assistants it did not make', () => {
  const ofTest = [{ name: 'help', why: 'a test run makes no assistant' }]

  it('says why, and for a folder what makes one', () => {
    expect(testWaitingWords(ofTest, true)).toBe('The chat assistant "help" was not made: a test run makes no assistant. Deploy as draft makes an assistant of the folder.')
    expect(testWaitingWords(ofTest, false)).toBe('The chat assistant "help" was not made: a test run makes no assistant.')
    expect(testWaitingWords([], true)).toBeUndefined()
  })

  it('offers to make one now only for an assistant that a test left', () => {
    expect(canMakeNow(ofTest)).toBe(true)
    expect(canMakeNow([{ name: 'help', why: 'the workflow "a" is not live in this workspace yet' }])).toBe(false)
  })
})
