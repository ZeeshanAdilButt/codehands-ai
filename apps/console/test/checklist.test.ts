import { describe, expect, it } from 'vitest'
import { aiReady, checklist, homeState, isLive, nextStep, serverChecklist, stepNumber, wantedConnections, type HomeFacts, type ServerFacts } from '../web/src/checklist.ts'

const none: HomeFacts = { aiReady: false, hasProject: false, desktop: true, interviews: 0, generated: 0, builtBox: false, ranSample: false, live: false }

describe('first-run checklist', () => {
  it('starts with nothing done and points at the AI provider', () => {
    const s = checklist(none)
    expect(s.map((x) => x.done)).toEqual([false, false, false, false, false, false, false])
    expect(nextStep(s)?.id).toBe('ai')
  })
  it('follows real state, in order', () => {
    expect(nextStep(checklist({ ...none, aiReady: true }))?.id).toBe('project')
    expect(nextStep(checklist({ ...none, aiReady: true, hasProject: true, interviews: 1 }))?.id).toBe('generate')
    expect(nextStep(checklist({ aiReady: true, hasProject: true, desktop: true, interviews: 2, generated: 1, builtBox: true, ranSample: false, live: false }))?.id).toBe('run')
  })
  it('the run step goes to the workflow page where Run a test is, not round in a circle', () => {
    const run = (runTarget?: string) => checklist({ ...none, aiReady: true, hasProject: true, interviews: 1, generated: 1, builtBox: true, runTarget }).find((x) => x.id === 'run')!
    expect(run('order-intake')).toMatchObject({ href: '#/workflow/order-intake?test=1', cta: 'Run a test', title: 'Run a test of a workflow' })
    expect(run()).toMatchObject({ href: '#/workflows', cta: 'Open workflows' })
  })
  it('numbers the next step as the list does, not by how many are done', () => {
    const s = checklist({ ...none, hasProject: true, interviews: 1, generated: 1, builtBox: true, ranSample: true })
    expect(stepNumber(s, nextStep(s)!)).toBe(1)
  })
  it('counts an AI provider as ready only when a real one is', () => {
    expect(aiReady(undefined)).toBe(false)
    expect(aiReady([{ id: 'scripted', ready: true }, { id: 'claude-cli', ready: false }])).toBe(false)
    expect(aiReady([{ id: 'codex-cli', ready: true }])).toBe(true)
  })
  it('is finished when every fact is true', () => {
    expect(nextStep(checklist({ aiReady: true, hasProject: true, desktop: false, interviews: 1, generated: 1, builtBox: true, ranSample: true, live: true }))).toBeUndefined()
  })
  it('is not finished until a workflow is live', () => {
    const tried = { aiReady: true, hasProject: true, desktop: false, interviews: 1, generated: 1, builtBox: true, ranSample: true, live: false }
    expect(nextStep(checklist(tried))).toMatchObject({ id: 'live', href: '#/deployments' })
  })
  it('asks for a client workspace with the sidebar action in the browser, and a project on the desktop', () => {
    expect(checklist({ ...none, desktop: false })[1]).toMatchObject({ event: 'jiffy:new-workspace', cta: 'New client workspace' })
    expect(checklist(none)[1].event).toBeUndefined()
  })
  it('words the project step for the browser and the desktop app', () => {
    expect(checklist(none)[1].title).toBe('Create or open a project')
    expect(checklist({ ...none, desktop: false })[1].title).toBe('Pick a client workspace')
  })
})

describe('what Home can show', () => {
  const loading = {}
  const got = { data: [] }
  const all = { ai: got, interviews: got, clients: got, workflows: got, runs: got }

  it('waits until everything has answered', () => {
    expect(homeState({ ...all, ai: loading })).toBe('loading')
    expect(homeState({ ...all, runs: loading })).toBe('loading')
    expect(homeState(all)).toBe('ready')
  })
  it('a hosted server has no builder routes: the rest is shown without waiting for them', () => {
    const gone = { status: 404 }
    expect(homeState({ ai: gone, interviews: gone, clients: gone, workflows: got, runs: got })).toBe('no-builder')
    expect(homeState({ ai: gone, interviews: loading, clients: loading, workflows: got, runs: got })).toBe('no-builder')
    expect(homeState({ ai: gone, interviews: gone, clients: gone, workflows: loading, runs: got })).toBe('loading')
  })
  it('a server error or a later failed reload does not take the builder away', () => {
    expect(homeState({ ...all, ai: { status: 502 } })).toBe('loading')
    expect(homeState({ ...all, clients: { data: [], status: 404 } })).toBe('ready')
  })
})

describe('the checklist on a server, which has no builder', () => {
  const all: ServerFacts = { hasWorkspace: true, imported: true, wanted: ['erp', 'mail'], connected: ['mail', 'erp'], live: true, invited: true }

  it('goes from workspace to import, connect, live and invite', () => {
    expect(serverChecklist(all).map((s) => s.id)).toEqual(['workspace', 'import', 'connect', 'live', 'invite'])
    expect(nextStep(serverChecklist({ hasWorkspace: true, imported: false, wanted: [], connected: [], live: false, invited: false }))?.id).toBe('import')
    expect(nextStep(serverChecklist({ ...all, connected: ['mail'] }))).toMatchObject({ id: 'connect', why: expect.stringContaining('erp') })
    expect(nextStep(serverChecklist({ ...all, invited: false }))?.id).toBe('invite')
    expect(nextStep(serverChecklist(all))).toBeUndefined()
  })
  it('leaves out connecting for a workflow that asks for no system', () => {
    expect(serverChecklist({ ...all, wanted: [], connected: [] }).map((s) => s.id)).toEqual(['workspace', 'import', 'live', 'invite'])
  })
  it('reads the systems a deployed workflow asks for from its boxes', () => {
    const components = [
      { name: 'code/verify-erp', connections: ['erp'], config: { properties: { connection: { default: 'erp' } } } },
      { name: 'actions/send-email', connections: ['config.connection'], config: { properties: { connection: { default: 'mail' } } } },
      { name: 'actions/http-request', connections: ['*'] },
      { name: 'code/plain' },
    ]
    const ir = { nodes: { a: { use: 'code/verify-erp' }, b: { use: 'actions/send-email', config: {} }, c: { use: 'actions/http-request', config: { connection: 'shop' } }, d: { use: 'code/plain' }, e: {} } }
    expect(wantedConnections(ir, components)).toEqual(['erp', 'mail', 'shop'])
  })
})

describe('whether something of yours is live', () => {
  const workflows = [{ name: 'order-intake', labels: { live: {} } }, { name: 'returns', labels: { draft: {} } }]

  it('does not count the sample workflow of the Demo workspace', () => {
    expect(isLive({ desktop: false, demo: true, workflows, folders: ['order-intake'] })).toBe(false)
    expect(isLive({ desktop: false, demo: false, workflows, folders: [] })).toBe(true)
  })
  it('on the desktop, where that workspace is the one you work in, counts what a client folder of yours made', () => {
    expect(isLive({ desktop: true, demo: true, workflows, folders: ['returns'] })).toBe(false)
    expect(isLive({ desktop: true, demo: true, workflows, folders: ['order-intake'] })).toBe(true)
  })
})
