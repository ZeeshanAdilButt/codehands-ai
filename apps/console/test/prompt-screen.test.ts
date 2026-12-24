import { describe, expect, it } from 'vitest'
import { draftOf, editedText, gapLines, linesOfUse, shownPieces, textState, versionInUse, writtenBy, type CustomerText, type PromptUse } from '../web/src/prompt-view.ts'

describe('what the prompt screen shows', () => {
  const v = (version: number, labels: string[]) => ({ version, labels })

  it('opens on the draft, which Deploy as draft takes, not on the live version', () => {
    expect(draftOf([v(3, []), v(2, ['draft']), v(1, ['live'])])?.version).toBe(2)
    expect(draftOf([v(2, []), v(1, ['live'])])?.version).toBe(2)
    expect(draftOf([])).toBeUndefined()
  })

  it('says a version came from files instead of naming the deploy', () => {
    expect(writtenBy('builder')).toBe('from files')
    expect(writtenBy('seed')).toBe('from files')
    expect(writtenBy('console')).toBe('console')
    expect(writtenBy('owner@example.test')).toBe('owner@example.test')
    expect(writtenBy(null)).toBe('')
  })

  it("edits a customer's draft, else their live text, and starts empty once it was switched off", () => {
    const t = (live?: number, draft?: number): CustomerText => ({
      key: 'k', customer: 'contoso', name: 'Contoso', live: live ?? null, draft: draft ?? null,
      versions: [2, 1].map((n) => ({ id: `t${n}`, version: n, text: `text ${n}`, mode: 'add', note: null, createdBy: null, createdAt: '', live: n === live, draft: n === draft })),
    })
    expect(editedText(t(1, 2))?.version).toBe(2)
    expect(editedText(t(1))?.version).toBe(1)
    expect(editedText(t())).toBeUndefined()
    expect(editedText(undefined)).toBeUndefined()
    expect([t(1, 2), t(1), t()].map(textState)).toEqual(['version 1 live, version 2 draft', 'version 1 live', 'not in use'])
  })

  it('names the version live runs use from the deployments, and none when they differ', () => {
    const use = (workflow: string, label: string, version: number | null): PromptUse => ({ workflow, label, version, boxes: [{ id: 'draft', label: 'Draft the reply' }] })
    expect(versionInUse([use('a', 'live', 2), use('a', 'draft', 4), use('b', 'live', 2)])).toBe(2)
    expect(versionInUse([use('a', 'live', 2), use('b', 'live', 3)])).toBeUndefined()
    expect(versionInUse([use('a', 'draft', 4)])).toBeUndefined()
    expect(linesOfUse([use('a', 'live', 2), use('a', 'draft', 4)])).toEqual([{ workflow: 'a', boxes: 'Draft the reply', versions: 'live uses version 2, draft uses version 4' }])
  })

  it('says per value who has none', () => {
    const c = (name: string, ...missing: string[]) => ({ id: name, name, missing, stops: true })
    expect(gapLines({ customers: [c('Contoso', 'zip'), c('Fabrikam', 'zip', 'vat')], nobody: { missing: ['zip'], stops: true } })).toEqual(['zip: Contoso, Fabrikam and messages without a customer', 'vat: Fabrikam'])
    expect(gapLines({ customers: ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((n) => c(n, 'zip')), nobody: null })).toEqual(['zip: A, B, C, D, E and 2 more'])
    expect(gapLines({ customers: [], nobody: null })).toEqual([])
  })

  it('sets the places the box fills in apart, and drops the empty lines that only join the parts', () => {
    expect(shownPieces([{ from: 'text', text: '\n\nBe short. {{subject}}' }, { from: 'value', name: 'tone', text: 'dry' }, { from: 'text', text: ' end' }])).toEqual([
      { from: 'text', text: 'Be short. ' }, { from: 'box', text: '{{subject}}' }, { from: 'value', name: 'tone', text: 'dry' }, { from: 'text', text: ' end' },
    ])
  })
})
