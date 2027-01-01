import { describe, expect, it } from 'vitest'
import { createRegistry } from '@ap/components'
import { toJson } from '@ap/runtime'
import { newRow, plainFields, savedSettings, splitSettings } from '../web/src/plain-settings.ts'

const registry = createRegistry()
const part = (name: string) => registry.get(name)!
const fieldsOf = (name: string) => plainFields(toJson(part(name).config, 'input'))

describe('the settings of a step without JSON', () => {
  it('lets a person write the checklist of a judge: a question and whether it must be met, no id', () => {
    const fields = fieldsOf('agents/judge')
    expect(fields.map((f) => [f.key, f.label, f.kind])).toEqual([['checks', 'Questions', 'rows'], ['as', 'Read it as', 'text'], ['votes', 'Times to ask', 'number']])
    const checks = fields[0]!
    expect(checks.of!.map((f) => [f.label, f.kind, f.fallback])).toEqual([['Question', 'long', undefined], ['Must be met', 'yes', true], ['A yes needs a quote', 'yes', undefined]])
    const one: Record<string, unknown> = { ...newRow(checks, []), question: 'Does it answer the question?' }
    const two: Record<string, unknown> = { ...newRow(checks, [one]), question: 'Is it short?', must: false }
    // the first one is deleted and another added: the id of the second is not used twice
    const three: Record<string, unknown> = { ...newRow(checks, [two]), question: 'Is it polite?' }
    expect([one.id, two.id, three.id]).toEqual(['q1', 'q2', 'q3'])
    const saved = savedSettings(fields, { checks: [two, three, newRow(checks, [two, three])], as: ' ', votes: '3' })
    expect(saved).toEqual({ checks: [two, three], votes: 3 })
    expect(part('agents/judge').config.parse({ model: 'fake', ...saved })).toMatchObject({ votes: 3, checks: [{ id: 'q2', must: false }, { id: 'q3', must: true }] })
  })

  it.each([
    ['agents/extract-fields', ['Kind of document', 'Fields to take out', 'Each value must come with its words from the text']],
    ['code/fill-letter', ['The letter', 'Subject', 'Values that are money']],
    ['code/gather', ['Take the result of', 'Only this field of it', 'Keep apart what left through', 'Field that holds the name', 'Names that have to be there', 'Sort by this field', 'In this order']],
    ['code/compare-answers', ['Questions to compare', 'Field that holds the answers', 'Field that names a source', 'Numbers may differ by']],
    ['code/reconcile', ['Fields that tell one record from another', 'Fields to compare', 'Fields to add up', 'A number in a record may differ by']],
  ])('%s has a name for each setting', (name, labels) => expect(fieldsOf(name).map((f) => f.label)).toEqual(labels))

  it('keeps what a field cannot show in the JSON, and every setting it does not know', () => {
    const fields = fieldsOf('code/reconcile')
    const { shown, plain, rest } = splitSettings(fields, { key: ['number'], within: '$.x', strange: { a: 1 } })
    expect(shown.map((f) => f.key)).toEqual(['key', 'fields', 'totals'])
    expect([plain, rest]).toEqual([{ key: ['number'] }, { within: '$.x', strange: { a: 1 } }])
  })

  it('leaves empty fields out, keeps a list that was emptied, and refuses a number that is none', () => {
    const fields = fieldsOf('code/fill-letter')
    expect(savedSettings(fields, { text: 'hi', subject: '', money: ['', ' '] })).toEqual({ text: 'hi', money: [] })
    expect(savedSettings(fieldsOf('code/reconcile'), { key: [' number ', ''], fields: [''] })).toEqual({ key: ['number'] })
    expect(() => savedSettings(fieldsOf('code/reconcile'), { within: 'a lot' })).toThrow('"A number in a record may differ by" must be a number.')
  })

  it('shows nothing new for a part that names no setting', () => expect(fieldsOf('code/claim-once')).toEqual([]))
})
