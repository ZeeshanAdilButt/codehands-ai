import { describe, expect, it } from 'vitest'
import { onThisComputerOnly, slackUrl, webhookCall } from '../web/src/starters'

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
