import { describe, expect, it } from 'vitest'
import { resumeBlueprint, resumeOf, type SavedInterview } from '../web/src/resume.ts'

const iv = (o: Partial<SavedInterview>): SavedInterview => ({ id: 'iv-aaaaaa', client: 'acme', title: 'Orders', phase: 'asking', updatedAt: '2026-12-25T10:00:00Z', steps: 4, known: 3, topics: 10, blueprint: 'Order intake', blueprintName: 'order-intake', ...o })

describe('going on where a person stopped', () => {
  it('opens the questions while they are open, and the workflow once it is written', () => {
    expect(resumeOf(iv({}))).toMatchObject({ label: 'Continue where you stopped', href: '#/ask/iv-aaaaaa', state: '3 of 10 topics known' })
    expect(resumeOf(iv({ phase: 'review' })).href).toBe('#/ask/iv-aaaaaa')
    expect(resumeOf(iv({ phase: 'generated', steps: 1 }))).toMatchObject({ label: 'Open the workflow', href: '#/clients/acme', ask: '#/ask/iv-aaaaaa', state: 'Workflow written, 1 step' })
  })

  it('takes the newest conversation of that blueprint, and none for another one', () => {
    const list = [iv({ id: 'iv-other1', blueprintName: 'invoice-matching' }), iv({ id: 'iv-newest' }), iv({ id: 'iv-oldest', phase: 'generated' })]
    expect(resumeBlueprint(list, 'order-intake')?.href).toBe('#/ask/iv-newest')
    expect(resumeBlueprint(list, 'lead-qualifying')).toBeUndefined()
    expect(resumeBlueprint([iv({ blueprint: null, blueprintName: null })], null)).toBeUndefined()
    expect(resumeBlueprint(undefined, 'order-intake')).toBeUndefined()
  })
})
