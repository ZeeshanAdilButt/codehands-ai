import { describe, expect, it } from 'vitest'
import { CLIENT_NAV, GROUPS, NAV, activeItem, navFor, needsBuilder, rankCommands, worksWithoutProject } from '../web/src/nav.ts'

describe('navigation', () => {
  it('groups every item under one of the four task groups', () => {
    for (const n of NAV) expect(GROUPS).toContain(n.group)
    expect(NAV.filter((n) => n.group === 'Home').map((n) => n.label)).toEqual(['Home', 'Runs', 'Review'])
    expect(NAV.filter((n) => n.group === 'Build').map((n) => n.label)).toEqual(['Projects', 'Ask AI', 'Blueprints', 'Workflows', 'Playground', 'Prompts', 'Data', 'Knowledge', 'Assistants', 'Customers'])
    expect(NAV.filter((n) => n.group === 'Operate').map((n) => n.label)).toEqual(['Deployments', 'Tests', 'Quality', 'Schedules', 'Alerts', 'Cost'])
    expect(NAV.filter((n) => n.group === 'Settings').map((n) => n.label)).toEqual(['Setup', 'Connections', 'Models', 'Memory', 'People', 'API keys', 'Security', 'Data retention', 'AI settings', 'Database', 'Licence'])
  })
  it('shows API keys to the owner only, also in the desktop app and on a hosted server', () => {
    const labels = (o: { owner: boolean; desktop: boolean; hosted?: boolean }) => navFor(o).map((n) => n.label)
    expect(labels({ owner: false, desktop: false })).not.toContain('API keys')
    for (const o of [{ owner: true, desktop: false }, { owner: true, desktop: true }, { owner: true, desktop: false, hosted: true }]) expect(labels(o)).toContain('API keys')
    expect(rankCommands(NAV, 'revoke')[0]?.label).toBe('API keys')
  })
  it('hides owner and desktop items from people who cannot use them', () => {
    const labels = (o: { owner: boolean; desktop: boolean }) => navFor(o).map((n) => n.label)
    expect(labels({ owner: false, desktop: false })).not.toContain('People')
    expect(labels({ owner: false, desktop: false })).not.toContain('Projects')
    expect(labels({ owner: true, desktop: true })).toContain('People')
    expect(labels({ owner: true, desktop: true })).toContain('Projects')
  })
  it('shows Security to the owner where people sign in: on the web, not in the desktop app', () => {
    const labels = (o: { owner: boolean; desktop: boolean; hosted?: boolean }) => navFor(o).map((n) => n.label)
    expect(labels({ owner: true, desktop: false })).toContain('Security')
    expect(labels({ owner: true, desktop: false, hosted: true })).toContain('Security')
    expect(labels({ owner: true, desktop: true })).not.toContain('Security')
    expect(labels({ owner: false, desktop: false })).not.toContain('Security')
  })
  it('shows Licence only to the owner of a desktop app that was told who sells it', () => {
    const has = (o: { desktop: boolean; licence?: boolean; owner?: boolean }) => navFor({ owner: true, ...o }).some((n) => n.label === 'Licence')
    expect(has({ desktop: true, licence: true })).toBe(true)
    expect(has({ desktop: true })).toBe(false)
    expect(has({ desktop: false, licence: true })).toBe(false)
    expect(has({ desktop: true, licence: true, owner: false })).toBe(false)
  })
  it('hides what cannot work on a hosted server, which has no builder', () => {
    const labels = navFor({ owner: true, desktop: false, hosted: true }).map((n) => n.label)
    for (const gone of ['Ask AI', 'Blueprints', 'AI settings', 'Database']) expect(labels).not.toContain(gone)
    for (const kept of ['Home', 'Workflows', 'Runs', 'Review', 'Deployments', 'Connections', 'People']) expect(labels).toContain(kept)
    for (const path of ['/ask', '/ask/iv-1', '/clients/acme', '/settings', '/database', '/projects', '/blueprints']) expect(needsBuilder(path), path).toBe(true)
    for (const path of ['/', '/workflows', '/workflow/x', '/runs/r1', '/review?x=1']) expect(needsBuilder(path), path).toBe(false)
  })
  it('opens the settings and the blueprints before a project is open, and nothing that lives in one', () => {
    for (const path of ['/settings', '/setup', '/connections', '/database', '/blueprints']) expect(worksWithoutProject(path), path).toBe(true)
    for (const path of ['', '/', '/projects', '/ask', '/ask/iv-1', '/workflows', '/runs/r1', '/playground']) expect(worksWithoutProject(path), path).toBe(false)
  })
  it('keeps the right item highlighted on a nested screen', () => {
    const items = navFor({ owner: true, desktop: true })
    expect(activeItem(items, '/')?.label).toBe('Home')
    expect(activeItem(items, '/workflow/order-intake?x=1')?.label).toBe('Workflows')
    expect(activeItem(items, '/clients/acme')?.label).toBe('Workflows')
    expect(activeItem(items, '/proposals')?.label).toBe('Quality')
    expect(activeItem(items, '/prompts/reply.draft?for=contoso')?.label).toBe('Prompts')
    expect(activeItem(items, '/customers/contoso')?.label).toBe('Customers')
    expect(activeItem(items, '/assistants/help-desk')?.label).toBe('Assistants')
    expect(activeItem(items, '/feedback')?.label).toBe('Quality')
    expect(activeItem(items, '/runs/abc')?.label).toBe('Runs')
    expect(activeItem(items, '/nowhere')).toBeUndefined()
  })
  it('gives clients only their own screens', () => {
    expect(CLIENT_NAV.map((n) => n.label)).toEqual(['Overview', 'Runs', 'Waiting for you', 'Costs', 'People'])
  })
  it('has no two items that use the same go key', () => {
    const keys = NAV.map((n) => n.go).filter(Boolean)
    expect(new Set(keys).size).toBe(keys.length)
  })
})

describe('command search', () => {
  const items = [
    { label: 'Runs', keywords: 'executions' }, { label: 'Review queue', keywords: 'approve' }, { label: 'Ask AI' }, { label: 'Order intake', group: 'Workflows' }, { label: 'Open full screen canvas' },
  ]
  it('returns everything for an empty query', () => expect(rankCommands(items, '  ')).toHaveLength(5))
  it('ranks a label that starts with the word before one that only contains it', () => {
    expect(rankCommands(items, 'r').map((i) => i.label)).toEqual(['Runs', 'Review queue', 'Order intake', 'Open full screen canvas'])
  })
  it('needs every word to match', () => {
    expect(rankCommands(items, 'full canvas').map((i) => i.label)).toEqual(['Open full screen canvas'])
    expect(rankCommands(items, 'full banana')).toEqual([])
  })
  it('finds an item by its keywords and its group', () => {
    expect(rankCommands(items, 'approve')[0].label).toBe('Review queue')
    expect(rankCommands(items, 'workflows')[0].label).toBe('Order intake')
  })
})
