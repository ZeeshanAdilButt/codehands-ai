import { describe, expect, it } from 'vitest'
import { checklist, nextStep, type HomeFacts } from '../web/src/checklist.ts'

const none: HomeFacts = { aiReady: false, hasProject: false, desktop: true, interviews: 0, generated: 0, builtBox: false, ranSample: false }

describe('first-run checklist', () => {
  it('starts with nothing done and points at the AI provider', () => {
    const s = checklist(none)
    expect(s.map((x) => x.done)).toEqual([false, false, false, false, false, false])
    expect(nextStep(s)?.id).toBe('ai')
  })
  it('follows real state, in order', () => {
    expect(nextStep(checklist({ ...none, aiReady: true }))?.id).toBe('project')
    expect(nextStep(checklist({ ...none, aiReady: true, hasProject: true, interviews: 1 }))?.id).toBe('generate')
    expect(nextStep(checklist({ aiReady: true, hasProject: true, desktop: true, interviews: 2, generated: 1, builtBox: true, ranSample: false }))?.id).toBe('run')
  })
  it('the run step goes to the workflow page where Run a test is, not round in a circle', () => {
    const run = (runTarget?: string) => checklist({ ...none, aiReady: true, hasProject: true, interviews: 1, generated: 1, builtBox: true, runTarget }).find((x) => x.id === 'run')!
    expect(run('order-intake')).toMatchObject({ href: '#/workflow/order-intake?test=1', cta: 'Run a test', title: 'Run a test of a workflow' })
    expect(run()).toMatchObject({ href: '#/workflows', cta: 'Open workflows' })
  })
  it('is finished when every fact is true', () => {
    expect(nextStep(checklist({ aiReady: true, hasProject: true, desktop: false, interviews: 1, generated: 1, builtBox: true, ranSample: true }))).toBeUndefined()
  })
  it('words the project step for the browser and the desktop app', () => {
    expect(checklist(none)[1].title).toBe('Create or open a project')
    expect(checklist({ ...none, desktop: false })[1].title).toBe('Pick a client workspace')
  })
})
