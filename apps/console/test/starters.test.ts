import { describe, expect, it } from 'vitest'
import { onThisComputerOnly, slackUrl, startersFor, triggerWarnings, webhookCall } from '../web/src/starters'

describe('what a screen tells a person about a trigger', () => {
  it('gives the whole Slack address, with the workspace in it', () => {
    expect(slackUrl('https://app.example.test', 'acme', 'slack-events')).toBe('https://app.example.test/v1/ingress/slack/acme/slack-events')
  })

  it('gives a webhook sender the address and the two headers, and a request to try it with', () => {
    const call = webhookCall('https://app.example.test', 'acme', 'orders', 'jfw_abc')
    expect(call.url).toBe('https://app.example.test/v1/ingress/orders')
    expect(call.headers).toEqual(['authorization: Bearer jfw_abc', 'x-tenant-id: acme'])
    expect(call.curl).toContain("-H 'authorization: Bearer jfw_abc'")
    expect(call.curl).toContain("-H 'x-tenant-id: acme'")
    expect(call.curl).toContain('https://app.example.test/v1/ingress/orders')
  })

  it('says when an address cannot be reached from outside this computer', () => {
    for (const o of ['http://localhost:8787', 'http://127.0.0.1:8788', 'http://[::1]:80']) expect(onThisComputerOnly(o), o).toBe(true)
    expect(onThisComputerOnly('https://app.example.test')).toBe(false)
  })
})

const sources = [
  { name: 'inbox', kind: 'email', workflow: 'intake', enabled: true },
  { name: 'orders', kind: 'webhook', workflow: 'intake', enabled: false },
  { name: 'chat', kind: 'slack', workflow: 'other', enabled: true },
]
const schedules = [{ id: 's1', name: 'morning', workflow: 'intake', paused: false }, { id: 's2', name: 'nightly', workflow: 'other', paused: true }]

describe('what starts a workflow', () => {
  it('lists its triggers and schedules with whether each is on, and nothing of another workflow', () => {
    const list = startersFor('intake', sources, schedules)
    expect(list.map((x) => [x.type, x.name, x.on])).toEqual([['trigger', 'inbox', true], ['trigger', 'orders', false], ['schedule', 'morning', true]])
    expect(startersFor('unknown', sources, schedules)).toEqual([])
  })

  it('warns when an enabled trigger cannot work yet', () => {
    const live = new Set(['intake'])
    expect(triggerWarnings(sources[0], true, live)).toEqual([])
    expect(triggerWarnings(sources[0], false, live).join(' ')).toContain('Gmail is not connected')
    expect(triggerWarnings(sources[2], true, live).join(' ')).toContain('Not live yet')
    // paused, it starts nothing, so there is nothing to warn about
    expect(triggerWarnings(sources[1], false, new Set())).toEqual([])
  })
})
