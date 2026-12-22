import { createHmac } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import { parseWorkflowYaml } from '@ap/core'
import { createApp, createPlatform } from '@ap/control-api'

function signSlack(secret: string, body: string, ts = Math.floor(Date.now() / 1000)) {
  const sig = 'v0=' + createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')
  return { 'x-slack-request-timestamp': String(ts), 'x-slack-signature': sig, 'content-type': 'application/json' }
}

describe('automatic email polling and Slack Events API ingress', () => {
  it('polls enabled Gmail ingress sources via Vault OAuth tokens and deduplicates repeats', async () => {
    const store = new Map<string, string>()
    const vault = {
      get: async (ref: string) => store.get(ref),
      set: async (ref: string, val: string) => { store.set(ref, val) },
      delete: async (ref: string) => store.delete(ref),
      names: async () => [...store.keys()],
    }

    const rawMime = Buffer.from('From: buyer@acme.test\r\nTo: orders@acme.test\r\nSubject: Order #500\r\nMessage-ID: <msg-500@acme.test>\r\n\r\nSend 3 widgets.').toString('base64url')
    let listCalls = 0

    const p = await createPlatform({
      vault,
      connectorFetch: async (url) => {
        if (url.endsWith('/profile')) {
          return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ emailAddress: 'orders@acme.test', historyId: 'h-1' }) } as any
        }
        if (url.includes('/messages?')) {
          listCalls++
          return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ messages: [{ id: 'g-500' }] }) } as any
        }
        if (url.includes('/messages/g-500?format=raw')) {
          return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ id: 'g-500', threadId: 't-500', labelIds: ['INBOX'], historyId: 'h-1', raw: rawMime }) } as any
        }
        if (url.includes('/history?')) {
          return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ history: [{ messagesAdded: [{ message: { id: 'g-500' } }] }], historyId: 'h-2' }) } as any
        }
        throw new Error(`unexpected fetch ${url}`)
      },
    })

    try {
      await p.services.admin.ensureTenant('acme')
      await p.services.admin.ensureTenant('other')
      await vault.set('mcp:acme:email', JSON.stringify({ accessToken: 'acc-live', expiresAt: Date.now() + 3600_000 }))

      const ir = parseWorkflowYaml(`
workflow: auto-email
nodes:
  email: { use: triggers/email, config: { mailbox: orders } }
edges: []
`)
      const b = await p.services.deployments.createBundle('acme', { workflow: 'auto-email', ir })
      await p.services.deployments.setLabel('acme', 'auto-email', 'live', b.id)

      await p.services.ingress.defineSource('acme', { name: 'inbox', kind: 'email', workflow: 'auto-email' })
      await p.services.ingress.defineSource('other', { name: 'inbox', kind: 'email', workflow: 'auto-email' }) // no token -> skipped gracefully

      const app = createApp(p, { apiKey: 'k-test' })

      // Verify PUT /v1/sources/:name stores signingSecret in Vault and not in ingress_sources
      const putSrc = await app.request('/v1/sources/slack-orders', {
        method: 'PUT',
        headers: { authorization: 'Bearer k-test', 'x-tenant-id': 'acme', 'x-role': 'agency-owner', 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'slack', workflow: 'slack-triage', signingSecret: 'slack-sec-1' }),
      })
      expect(putSrc.status).toBe(200)
      expect(store.get('slack-signing:acme:slack-orders')).toBe('slack-sec-1')
      const rows = await p.services.ingress.sources('acme')
      expect(JSON.stringify(rows)).not.toContain('slack-sec-1')
      const pollRes = await app.request('/v1/ingress/poll', {
        method: 'POST',
        headers: { authorization: 'Bearer k-test', 'x-tenant-id': 'acme', 'x-role': 'agency-owner' },
      })
      expect(pollRes.status).toBe(200)
      expect(await pollRes.json()).toEqual({ polled: 1, started: 1, failed: 0 })

      await p.worker.drain()
      const list = await p.services.runs.list('acme', { workflow: 'auto-email' })
      expect(list).toHaveLength(1)
      expect(list[0].status).toBe('finished')

      // Second poll sees the same Message-ID and deduplicates it
      const second = await p.pollMailboxes()
      expect(second).toEqual({ polled: 1, started: 0, failed: 0 })
      expect(listCalls).toBe(1)
    } finally {
      await p.close()
    }
  })

  it('verifies Slack signatures, handles url_verification, deduplicates events, and ignores bots', async () => {
    const store = new Map<string, string>()
    const vault = {
      get: async (ref: string) => store.get(ref),
      set: async (ref: string, val: string) => { store.set(ref, val) },
      delete: async (ref: string) => store.delete(ref),
      names: async () => [...store.keys()],
    }
    const p = await createPlatform({ vault })
    try {
      await p.services.admin.ensureTenant('acme')
      await vault.set('slack-signing:acme:slack-orders', 'slack-sec-1')

      const ir = parseWorkflowYaml(`
workflow: slack-triage
nodes:
  msg: { use: triggers/slack }
edges: []
`)
      const b = await p.services.deployments.createBundle('acme', { workflow: 'slack-triage', ir })
      await p.services.deployments.setLabel('acme', 'slack-triage', 'live', b.id)
      await p.services.ingress.defineSource('acme', { name: 'slack-orders', kind: 'slack', workflow: 'slack-triage' })

      const app = createApp(p, { apiKey: 'k-test' })

      // Verify PUT /v1/sources/:name stores signingSecret in Vault and not in ingress_sources
      const putSrc = await app.request('/v1/sources/slack-orders', {
        method: 'PUT',
        headers: { authorization: 'Bearer k-test', 'x-tenant-id': 'acme', 'x-role': 'agency-owner', 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'slack', workflow: 'slack-triage', signingSecret: 'slack-sec-1' }),
      })
      expect(putSrc.status).toBe(200)
      expect(store.get('slack-signing:acme:slack-orders')).toBe('slack-sec-1')
      const rows = await p.services.ingress.sources('acme')
      expect(JSON.stringify(rows)).not.toContain('slack-sec-1')

      // 1. Rejects invalid signature and stale timestamp
      const badRes = await app.request('/v1/ingress/slack/acme/slack-orders', {
        method: 'POST',
        headers: signSlack('wrong-secret', '{"type":"url_verification","challenge":"abc"}'),
        body: '{"type":"url_verification","challenge":"abc"}',
      })
      expect(badRes.status).toBe(401)

      const staleBody = JSON.stringify({ type: 'url_verification', challenge: 'abc' })
      const staleRes = await app.request('/v1/ingress/slack/acme/slack-orders', {
        method: 'POST',
        headers: signSlack('slack-sec-1', staleBody, Math.floor(Date.now() / 1000) - 600),
        body: staleBody,
      })
      expect(staleRes.status).toBe(401)

      // 2. Accepts valid url_verification
      const verRes = await app.request('/v1/ingress/slack/acme/slack-orders', {
        method: 'POST',
        headers: signSlack('slack-sec-1', staleBody),
        body: staleBody,
      })
      expect(verRes.status).toBe(200)
      expect(await verRes.json()).toEqual({ challenge: 'abc' })

      // 3. Ignores bot messages to prevent loops
      const botBody = JSON.stringify({ type: 'event_callback', event_id: 'EvBot1', event: { type: 'message', bot_id: 'B1', text: 'bot echo', channel: 'C1', ts: '1.1' } })
      const botRes = await app.request('/v1/ingress/slack/acme/slack-orders', {
        method: 'POST',
        headers: signSlack('slack-sec-1', botBody),
        body: botBody,
      })
      expect(botRes.status).toBe(202)
      expect(await botRes.json()).toEqual({ ignored: true, reason: 'bot_message' })

      // 4. Accepts user event, starts workflow, and deduplicates Slack retry
      const evBody = JSON.stringify({
        type: 'event_callback',
        event_id: 'Ev123',
        team_id: 'T1',
        event: { type: 'app_mention', user: 'U1', text: 'Check PO-42', channel: 'C1', ts: '1700.1', thread_ts: '1700.0' },
      })
      const evRes1 = await app.request('/v1/ingress/slack/acme/slack-orders', {
        method: 'POST',
        headers: signSlack('slack-sec-1', evBody),
        body: evBody,
      })
      expect(evRes1.status).toBe(202)
      const r1 = (await evRes1.json()) as { runId: string; deduped: boolean }
      expect(r1.deduped).toBe(false)

      const evRes2 = await app.request('/v1/ingress/slack/acme/slack-orders', {
        method: 'POST',
        headers: signSlack('slack-sec-1', evBody),
        body: evBody,
      })
      expect(evRes2.status).toBe(202)
      expect(await evRes2.json()).toEqual({ runId: r1.runId, deduped: true })

      await p.worker.drain()
      const run = await p.services.runs.get('acme', r1.runId)
      expect(run?.run.status).toBe('finished')
      expect((run?.run.output as any)?.nodes?.msg).toMatchObject({
        eventId: 'Ev123',
        type: 'app_mention',
        channel: 'C1',
        user: 'U1',
        text: 'Check PO-42',
        threadTs: '1700.0',
        teamId: 'T1',
      })
    } finally {
      await p.close()
    }
  })

  it('accepts only a secret that belongs to the workspace in the URL', async () => {
    const before = process.env.SLACK_SIGNING_SECRET
    process.env.SLACK_SIGNING_SECRET = 'platform-secret'
    const store = new Map([['slack-signing:acme:slack-orders', 'slack-sec-1']])
    const p = await createPlatform({
      vault: { get: async (ref: string) => store.get(ref), set: async () => {}, delete: async () => false, names: async () => [...store.keys()] },
    })
    try {
      await p.services.admin.ensureTenant('acme')
      await p.services.admin.ensureTenant('other')
      const app = createApp(p, { apiKey: 'k-test' })
      const body = JSON.stringify({ type: 'url_verification', challenge: 'abc' })
      for (const secret of ['platform-secret', 'slack-sec-1']) {
        const res = await app.request('/v1/ingress/slack/other/slack-orders', { method: 'POST', headers: signSlack(secret, body), body })
        expect(res.status, secret).toBe(401)
      }
    } finally {
      await p.close()
      if (before === undefined) delete process.env.SLACK_SIGNING_SECRET
      else process.env.SLACK_SIGNING_SECRET = before
    }
  })
})
