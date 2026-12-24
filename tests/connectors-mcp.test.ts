import { describe, it, expect } from 'vitest'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { connectMcp, connectMcpSources, createJiffyMcpServer, emailMcpSource, inMemoryClient, inMemoryMcpTransport, mcpHttpHandler, McpToolError, slackMcpSource } from '@ap/connectors'
import { EnvVault, MemoryDocuments } from '@ap/adapters'
import { createApp } from '@ap/control-api'
import { createPlatform } from '@ap/control-api'
import { library, defineComponent } from '@ap/components'
import { parseWorkflowYaml } from '@ap/core'
import { z } from 'zod'
import { deploy, miniPlatform, runOnce, T } from './helpers.ts'

const textTrigger = defineComponent({ kind: 'trigger', name: 'triggers/text', config: z.object({}), input: z.object({ text: z.string() }), output: z.object({ text: z.string() }), async run({ input }) { return input } })

const echoServer = fileURLToPath(new URL('../packages/connectors/fixtures/echo-mcp-server.mjs', import.meta.url))

const SCOPE = { tenantId: 't1', workflow: 'w', nodeId: 'n' }

describe('MCP as a tool source', () => {
  it('connects over stdio, lists tools with a prefix, calls them, and surfaces tool errors', async () => {
    const src = await connectMcp({ name: 'echo', server: { type: 'stdio', command: process.execPath, args: [echoServer] } })
    try {
      expect(src.tools.map((t) => t.name)).toEqual(['mcp.echo.echo', 'mcp.echo.fail'])
      expect(src.tools[0].inputSchema).toMatchObject({ required: ['text'] })
      expect(src.tools[1].description).toMatch(/may change data/)
      const docs = new MemoryDocuments()
      expect(await src.tools[0].call({ text: 'hi' }, { documents: docs, scope: SCOPE })).toMatchObject({ text: 'echo: hi' })
      await expect(src.tools[1].call({}, { documents: docs, scope: SCOPE })).rejects.toBeInstanceOf(McpToolError)
    } finally {
      await src.close()
    }
  })

  it('only exposes the tools on the allow list', async () => {
    const src = await connectMcp({ name: 'echo', allow: ['echo'], server: { type: 'stdio', command: process.execPath, args: [echoServer] } })
    expect(src.tools.map((t) => t.name)).toEqual(['mcp.echo.echo'])
    await src.close()
  })

  it('connects over Streamable HTTP with a bearer token', async () => {
    const mk = () => createJiffyMcpServer({ tools: [{ name: 'ping', description: 'pong', call: async () => ({ pong: true }) }], documents: new MemoryDocuments(), scope: SCOPE })
    const handler = mcpHttpHandler(mk, { bearer: 'secret-1' })
    const http = createServer((req, res) => void handler(req, res))
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
    const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`
    try {
      const src = await connectMcp({ name: 'remote', server: { type: 'http', url, headers: { authorization: 'Bearer secret-1' } } })
      expect(src.tools.map((t) => t.name)).toEqual(['mcp.remote.ping'])
      expect(await src.tools[0].call({}, { documents: new MemoryDocuments(), scope: SCOPE })).toMatchObject({ structured: { pong: true } })
      await src.close()
      await expect(connectMcp({ name: 'bad', server: { type: 'http', url, headers: { authorization: 'Bearer wrong' } } })).rejects.toThrow()
    } finally {
      await new Promise((r) => http.close(r))
    }
  })

  it('an MCP tool call is recorded like any other outside call and replay answers it from the record', async () => {
    const src = await connectMcp({ name: 'echo', server: { type: 'stdio', command: process.execPath, args: [echoServer] } })
    try {
      const p = await miniPlatform([...library, textTrigger], { extraTools: src.tools })
      await deploy(p, `workflow: mcp-demo
nodes:
  start: { use: triggers/text }
  call: { use: code/call-tool, config: { tool: mcp.echo.echo }, in: { args: $.trigger } }
edges:
  - start -> call
`)
      const run = await runOnce(p, 'mcp-demo', { text: 'hello' })
      const runId = run.run.id
      expect(run.run.status).toBe('finished')
      const call = run.events.find((e) => e.type === 'call.tool')!
      expect(call.data).toMatchObject({ kind: 'tool', name: 'mcp.echo.echo', input: { text: 'hello' } })
      expect((call.data as any).output.text).toBe('echo: hello')
      // replay: the server is gone, the recorded answer is served
      await src.close()
      const rep = await p.engine.replay({ tenantId: T, sourceRunId: runId })
      expect(rep.status).toBe('finished')
      const rv = (await p.services.runs.get(T, rep.runId))!
      expect(rv.events.find((e) => e.type === 'call.tool')!.data).toMatchObject({ replayed: true })
      await p.close()
    } finally {
      await src.close().catch(() => {})
    }
  })
})

describe('Code Hands AI as an MCP server', () => {
  const client = (o: Parameters<typeof createJiffyMcpServer>[0]) => inMemoryClient(createJiffyMcpServer(o))

  it('lists the platform tools and run operations, and reports every call', async () => {
    const calls: any[] = []
    const started: unknown[] = []
    const c = await client({
      tools: [{ name: 'convert-to-text', description: 'text', call: async (i: any) => ({ text: `got ${i.ref}` }) }],
      documents: new MemoryDocuments(), scope: SCOPE,
      ops: { startRun: async (w, input) => (started.push([w, input]), { runId: 'r1' }), listReviews: async () => [{ id: 'rev1' }] },
      onCall: (x) => void calls.push(x),
    })
    const tools = (await c.listTools()).tools
    expect(tools.map((t) => t.name)).toEqual(['convert-to-text', 'jiffy_start_run', 'jiffy_list_reviews'])
    expect(tools.find((t) => t.name === 'jiffy_start_run')!.annotations?.readOnlyHint).toBe(false)
    const r: any = await c.callTool({ name: 'convert-to-text', arguments: { ref: 'a/b' } })
    expect(r.structuredContent).toEqual({ text: 'got a/b' })
    const s: any = await c.callTool({ name: 'jiffy_start_run', arguments: { workflow: 'order-intake', input: { a: 1 } } })
    expect(s.structuredContent).toEqual({ runId: 'r1' })
    expect(started).toEqual([['order-intake', { a: 1 }]])
    const bad: any = await c.callTool({ name: 'nope', arguments: {} })
    expect(bad.isError).toBe(true)
    expect(calls.map((x) => x.tool)).toEqual(['convert-to-text', 'jiffy_start_run'])
    expect(calls[0].ms).toBeGreaterThanOrEqual(0)
  })

  it('turns a failing tool into an MCP error result', async () => {
    const calls: any[] = []
    const c = await client({ tools: [{ name: 'boom', call: async () => { throw new Error('nope') } }], documents: new MemoryDocuments(), scope: SCOPE, onCall: (x) => void calls.push(x) })
    const r: any = await c.callTool({ name: 'boom', arguments: {} })
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toBe('nope')
    expect(calls[0].error).toBe('nope')
  })
})

describe('Option A: External Email & Slack MCP sources', () => {
  it('connects Email and Slack MCP servers with allow-lists, runs in a workflow, and replays without servers', async () => {
    const emailCalls: any[] = []
    const slackCalls: any[] = []
    const docs = new MemoryDocuments()

    const emailServer = createJiffyMcpServer({
      documents: docs,
      scope: SCOPE,
      tools: [
        { name: 'search_messages', description: 'Search email', call: async (i: any) => (emailCalls.push(i), { messages: [{ id: 'm1', subject: `Re: ${i.q}` }] }) },
        { name: 'read_message', description: 'Read email', call: async (i: any) => ({ id: i.id, body: 'PO #42' }) },
        { name: 'send_email', description: 'Send email', call: async (i: any) => ({ sent: true, to: i.to }) },
        { name: 'delete_mailbox', description: 'Dangerous delete', call: async () => ({ deleted: true }) },
      ],
    })
    const slackServer = createJiffyMcpServer({
      documents: docs,
      scope: SCOPE,
      tools: [
        { name: 'conversations_history', description: 'Read channel', call: async () => ({ messages: [{ ts: '1', text: 'hi' }] }) },
        { name: 'chat_postMessage', description: 'Post message', call: async (i: any) => (slackCalls.push(i), { ok: true, ts: '1700.1', channel: i.channel }) },
        { name: 'admin_delete_channel', description: 'Dangerous delete', call: async () => ({ deleted: true }) },
      ],
    })

    const emailAgent = defineComponent({
      kind: 'agent',
      name: 'agents/triage-notify',
      description: 'Searches email via MCP and posts summary to Slack via MCP.',
      config: z.object({ denyTest: z.boolean().default(false) }),
      tools: ['mcp.email.search_messages', 'mcp.slack.chat_postMessage'],
      input: z.object({ text: z.string() }),
      output: z.object({ posted: z.boolean(), found: z.number() }),
      async run({ input, config, ctx }) {
        if (config.denyTest) {
          await ctx.tools.call('mcp.email.send_email', { to: 'x@y.com' })
        }
        const found = await ctx.tools.call<{ structured?: { messages: unknown[] } }>('mcp.email.search_messages', { q: input.text })
        const msgs = found.structured?.messages ?? []
        const posted = await ctx.tools.call<{ structured?: { ok: boolean } }>('mcp.slack.chat_postMessage', { channel: '#orders', text: `Found ${msgs.length} email(s)` })
        return { posted: Boolean(posted.structured?.ok), found: msgs.length }
      },
    })

    const p = await createPlatform({
      components: [textTrigger, emailAgent],
      mcpSources: [
        emailMcpSource({ transport: await inMemoryMcpTransport(emailServer) }),
        slackMcpSource({ transport: await inMemoryMcpTransport(slackServer) }),
      ],
    })

    try {
      // Allow-lists exclude dangerous tools
      expect(p.tools.has('mcp.email.search_messages')).toBe(true)
      expect(p.tools.has('mcp.slack.chat_postMessage')).toBe(true)
      expect(p.tools.has('mcp.email.delete_mailbox')).toBe(false)
      expect(p.tools.has('mcp.slack.admin_delete_channel')).toBe(false)

      await p.services.admin.ensureTenant(T)
      const ir = parseWorkflowYaml(`
workflow: email-slack-mcp
nodes:
  start: { use: triggers/text }
  triage: { use: agents/triage-notify, in: { text: $.trigger.text } }
edges:
  - start -> triage
`)
      const b = await p.services.deployments.createBundle(T, { workflow: 'email-slack-mcp', ir })
      await p.services.deployments.setLabel(T, 'email-slack-mcp', 'live', b.id)

      const { runId } = await p.services.ingress.api(T, 'email-slack-mcp', { text: 'PO-42' })
      await p.worker.drain()

      const run = await p.services.runs.get(T, runId)
      expect(run?.run.status).toBe('finished')
      expect((run?.run.output as any)?.nodes?.triage).toEqual({ posted: true, found: 1 })
      expect(emailCalls).toHaveLength(1)
      expect(slackCalls).toHaveLength(1)

      // Undeclared tool is blocked by Harness allow-list
      const denyIr = parseWorkflowYaml(`
workflow: email-slack-deny
nodes:
  start: { use: triggers/text }
  triage: { use: agents/triage-notify, config: { denyTest: true }, in: { text: $.trigger.text } }
edges:
  - start -> triage
`)
      const b2 = await p.services.deployments.createBundle(T, { workflow: 'email-slack-deny', ir: denyIr })
      await p.services.deployments.setLabel(T, 'email-slack-deny', 'live', b2.id)
      const { runId: denyRunId } = await p.services.ingress.api(T, 'email-slack-deny', { text: 'PO-42' })
      await p.worker.drain()
      const denyRun = await p.services.runs.get(T, denyRunId)
      expect(denyRun?.run.status).toBe('failed')
      expect(denyRun?.run.error).toMatch(/not allowed to use tool "mcp\.email\.send_email"/)

      // Replay serves recorded MCP tool results with 0 new server calls
      const rep = await p.engine.replay({ tenantId: T, sourceRunId: runId })
      expect(rep.status).toBe('finished')
      expect(emailCalls).toHaveLength(1)
      expect(slackCalls).toHaveLength(1)
    } finally {
      await p.close()
    }
  })

  it('validates required Vault secrets for stdio/http MCP sources', async () => {
    const emptyVault = new EnvVault({})
    await expect(
      connectMcpSources(
        [slackMcpSource({ server: { type: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-slack'] } })],
        emptyVault,
      ),
    ).rejects.toThrow(/missing vault secret "SLACK_BOT_TOKEN"/)

    await expect(
      connectMcpSources(
        [{ name: 'email', server: { type: 'http', url: 'https://example.test/mcp' }, bearerSecret: 'EMAIL_MCP_TOKEN' }],
        emptyVault,
      ),
    ).rejects.toThrow(/missing vault secret "EMAIL_MCP_TOKEN"/)
  })

  it('isolates per-tenant MCP sources and Vault secrets across tenants', async () => {
    const store = new Map<string, string>()
    const vault = {
      get: async (ref: string) => store.get(ref),
      set: async (ref: string, val: string) => { store.set(ref, val) },
      delete: async (ref: string) => store.delete(ref),
      names: async () => [...store.keys()],
    }

    const seenSecrets: { tenant: string; secret?: string }[] = []
    const slackPoster = defineComponent({
      kind: 'agent',
      name: 'agents/slack-poster',
      description: 'Posts via tenant-scoped mcp.slack.chat_postMessage.',
      config: z.object({}),
      tools: ['mcp.slack.chat_postMessage'],
      input: z.object({ text: z.string() }),
      output: z.object({ tokenSeen: z.string() }),
      async run({ input, ctx }) {
        const res = await ctx.tools.call<{ tokenSeen: string }>('mcp.slack.chat_postMessage', { text: input.text })
        return res
      },
    })

    const p = await createPlatform({
      vault,
      components: [textTrigger, slackPoster],
      mcpConnector: async (src, secret) => {
        seenSecrets.push({ tenant: src.tenantId, secret })
        return {
          tools: [
            {
              name: `mcp.${src.name}.chat_postMessage`,
              description: 'Post to tenant Slack',
              call: async () => ({ tokenSeen: secret ?? 'none' }),
            },
          ],
          close: async () => {},
        }
      },
    })

    try {
      await p.services.admin.ensureTenant('tenant-a')
      await p.services.admin.ensureTenant('tenant-b')
      await p.services.admin.ensureTenant('tenant-c')

      const srcA = await p.services.mcp.upsertSource('tenant-a', {
        name: 'slack',
        transportType: 'http',
        url: 'https://slack.com/api/mcp',
        allowTools: ['chat_postMessage'],
        token: 'xoxb-secret-tenant-a',
      })
      const srcB = await p.services.mcp.upsertSource('tenant-b', {
        name: 'slack',
        transportType: 'http',
        url: 'https://slack.com/api/mcp',
        allowTools: ['chat_postMessage'],
        token: 'xoxb-secret-tenant-b',
      })

      expect(srcA.secretRef).toBe('mcp:tenant-a:slack')
      expect(srcB.secretRef).toBe('mcp:tenant-b:slack')
      expect(store.get('mcp:tenant-a:slack')).toBe('xoxb-secret-tenant-a')
      expect(store.get('mcp:tenant-b:slack')).toBe('xoxb-secret-tenant-b')

      // Tenant isolation on listSources
      expect((await p.services.mcp.listSources('tenant-a')).map((s) => s.tenantId)).toEqual(['tenant-a'])
      expect((await p.services.mcp.listSources('tenant-b')).map((s) => s.tenantId)).toEqual(['tenant-b'])
      expect(await p.services.mcp.listSources('tenant-c')).toEqual([])

      const yaml = `
workflow: tenant-slack
nodes:
  start: { use: triggers/text }
  post: { use: agents/slack-poster, in: { text: $.trigger.text } }
edges:
  - start -> post
`
      const ir = parseWorkflowYaml(yaml)
      for (const tid of ['tenant-a', 'tenant-b', 'tenant-c']) {
        const b = await p.services.deployments.createBundle(tid, { workflow: 'tenant-slack', ir })
        await p.services.deployments.setLabel(tid, 'tenant-slack', 'live', b.id)
      }

      const ra = await p.services.ingress.api('tenant-a', 'tenant-slack', { text: 'hello a' })
      const rb = await p.services.ingress.api('tenant-b', 'tenant-slack', { text: 'hello b' })
      const rc = await p.services.ingress.api('tenant-c', 'tenant-slack', { text: 'hello c' })
      await p.worker.drain()

      const runA = await p.services.runs.get('tenant-a', ra.runId)
      const runB = await p.services.runs.get('tenant-b', rb.runId)
      const runC = await p.services.runs.get('tenant-c', rc.runId)

      expect(runA?.run.status).toBe('finished')
      expect((runA?.run.output as any)?.nodes?.post).toEqual({ tokenSeen: '[REDACTED_SECRET]' })
      expect(runB?.run.status).toBe('finished')
      expect((runB?.run.output as any)?.nodes?.post).toEqual({ tokenSeen: '[REDACTED_SECRET]' })
      expect(runC?.run.status).toBe('failed')
      expect(runC?.run.error).toMatch(/tool "mcp\.slack\.chat_postMessage" does not exist/)

      expect(seenSecrets).toEqual([
        { tenant: 'tenant-a', secret: 'xoxb-secret-tenant-a' },
        { tenant: 'tenant-b', secret: 'xoxb-secret-tenant-b' },
      ])

      // Removing tenant-a source deletes its vault secret without affecting tenant-b
      expect(await p.services.mcp.removeSource('tenant-a', 'slack')).toBe(true)
      expect(store.has('mcp:tenant-a:slack')).toBe(false)
      expect(store.get('mcp:tenant-b:slack')).toBe('xoxb-secret-tenant-b')
    } finally {
      await p.close()
    }
  })

  it('stores Google OAuth email tokens in Vault under mcp:<tenant>:email and enables email MCP source', async () => {
    const store = new Map<string, string>()
    const vault = {
      get: async (ref: string) => store.get(ref),
      set: async (ref: string, val: string) => { store.set(ref, val) },
      delete: async (ref: string) => store.delete(ref),
      names: async () => [...store.keys()],
    }
    const p = await createPlatform({
      vault,
      env: { AP_GOOGLE_CLIENT_ID: 'g-id', AP_GOOGLE_CLIENT_SECRET: 'g-sec', AP_PUBLIC_URL: 'https://api.jiffy.test' },
      oauthFetch: async (url) => {
        if (url.includes('oauth2.googleapis.com/token')) {
          return { ok: true, status: 200, json: async () => ({ access_token: 'acc-1', refresh_token: 'ref-1', expires_in: 3600, scope: 'https://www.googleapis.com/auth/gmail.readonly' }) }
        }
        if (url.includes('userinfo')) {
          return { ok: true, status: 200, json: async () => ({ email: 'orders@acme.test' }) }
        }
        throw new Error(`unexpected url ${url}`)
      },
      mcpConnector: async (src, secret) => ({
        tools: [{ name: `mcp.${src.name}.search_messages`, call: async () => ({ secretParsed: JSON.parse(secret ?? '{}') }) }],
        close: async () => {},
      }),
    })
    try {
      await p.services.admin.ensureTenant('acme')
      await p.root.forTenant('acme').query('insert into recording_policies (tenant_id, policy) values ($1, $2::jsonb)', ['acme', JSON.stringify({ disabled: ['email', 'gmail'] })])
      const { url } = await p.oauth.startEmailConnect('acme', { redirect: '/connections' })
      const state = new URL(url).searchParams.get('state')!
      const cb = await p.oauth.callbackEmailConnect({ code: 'auth-code-1', state })
      await p.services.mcp.upsertSource(cb.tenantId, {
        name: 'email',
        transportType: 'http',
        url: 'https://gmail.googleapis.com/gmail/v1',
        allowTools: ['search_messages', 'read_message'],
        secretRef: `mcp:${cb.tenantId}:email`,
        token: JSON.stringify({ ...cb.tokens, ...(cb.email ? { email: cb.email } : {}) }),
        enabled: true,
      })

      const saved = JSON.parse(store.get('mcp:acme:email')!)
      expect(saved).toMatchObject({ accessToken: 'acc-1', refreshToken: 'ref-1', email: 'orders@acme.test' })
      const tool = await p.services.mcp.resolveTool('acme', 'mcp.email.search_messages')
      expect(tool).toBeDefined()
      expect(await tool!.call({}, { documents: new MemoryDocuments(), scope: { tenantId: 'acme', workflow: 'w', nodeId: 'n' } })).toMatchObject({
        secretParsed: { accessToken: 'acc-1', refreshToken: 'ref-1', email: 'orders@acme.test' },
      })
    } finally {
      await p.close()
    }
  })

  it('refreshes expired Gmail OAuth token, updates Vault, runs in-process Gmail MCP, and replays with 0 Gmail calls', async () => {
    const store = new Map<string, string>()
    const vault = {
      get: async (ref: string) => store.get(ref),
      set: async (ref: string, val: string) => { store.set(ref, val) },
      delete: async (ref: string) => store.delete(ref),
      names: async () => [...store.keys()],
    }
    let gmailCalls = 0
    let refreshCalls = 0
    const rawMime = Buffer.from('From: buyer@acme.test\r\nTo: orders@acme.test\r\nSubject: PO #99\r\n\r\nPlease ship 5 widgets.').toString('base64url')

    const p = await createPlatform({
      vault,
      env: { AP_GOOGLE_CLIENT_ID: 'g-id', AP_GOOGLE_CLIENT_SECRET: 'g-sec' },
      components: [textTrigger],
      connectorFetch: async (url, init) => {
        if (url === 'https://oauth2.googleapis.com/token') {
          refreshCalls++
          return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ access_token: 'fresh-acc-2', expires_in: 3600 }), json: async () => ({ access_token: 'fresh-acc-2', expires_in: 3600 }) } as any
        }
        if (url.startsWith('https://gmail.googleapis.com/gmail/v1/users/me/messages')) {
          gmailCalls++
          expect(init?.headers && (init.headers as any).authorization).toBe('Bearer fresh-acc-2')
          if (url.includes('/messages/m-99?format=raw')) {
            return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ id: 'm-99', threadId: 't-99', labelIds: ['INBOX'], historyId: '1', raw: rawMime }) } as any
          }
          return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify({ messages: [{ id: 'm-99' }] }) } as any
        }
        throw new Error(`unexpected fetch ${url}`)
      },
    })

    try {
      await p.services.admin.ensureTenant('acme')
      await p.root.forTenant('acme').query('insert into recording_policies (tenant_id, policy) values ($1, $2::jsonb)', ['acme', JSON.stringify({ disabled: ['email', 'gmail'] })])
      await p.services.mcp.upsertSource('acme', {
        name: 'email',
        kind: 'gmail',
        transportType: 'http',
        url: 'https://gmail.googleapis.com/gmail/v1',
        allowTools: ['search_messages', 'read_message'],
        token: JSON.stringify({
          accessToken: 'expired-acc-1',
          refreshToken: 'ref-1',
          expiresAt: Date.now() - 10_000,
        }),
        enabled: true,
      })

      const ir = parseWorkflowYaml(`
workflow: gmail-mcp-live
nodes:
  start: { use: triggers/text }
  search: { use: code/call-tool, config: { tool: mcp.email.search_messages }, in: { args: { q: "PO #99" } } }
  read: { use: code/call-tool, config: { tool: mcp.email.read_message }, in: { args: { id: m-99 } } }
edges:
  - start -> search
  - search -> read
`)
      const b = await p.services.deployments.createBundle('acme', { workflow: 'gmail-mcp-live', ir })
      await p.services.deployments.setLabel('acme', 'gmail-mcp-live', 'live', b.id)

      const { runId } = await p.services.ingress.api('acme', 'gmail-mcp-live', { text: 'PO #99' })
      await p.worker.drain()

      const run = await p.services.runs.get('acme', runId)
      expect(run?.run.error).toBeNull()
      expect(run?.run.status).toBe('finished')
      expect((run?.run.output as any)?.nodes?.search?.result?.structured).toMatchObject({ ids: ['m-99'], count: 1 })
      expect((run?.run.output as any)?.nodes?.read?.result?.structured).toMatchObject({ id: 'm-99', subject: 'PO #99', text: 'Please ship 5 widgets.' })
      expect(refreshCalls).toBe(1)
      expect(gmailCalls).toBe(2)

      // Vault was updated with the refreshed access token
      const updated = JSON.parse(store.get('mcp:acme:email')!)
      expect(updated.accessToken).toBe('fresh-acc-2')
      expect(updated.expiresAt).toBeGreaterThan(Date.now())

      // Replay answers from the event log with 0 new Gmail or OAuth calls
      const rep = await p.engine.replay({ tenantId: 'acme', sourceRunId: runId })
      expect(rep.status).toBe('finished')
      expect(refreshCalls).toBe(1)
      expect(gmailCalls).toBe(2)

      // /v1/mcp-sources API CRUD: http only, hides secret value, refuses stdio & arbitrary secretRef
      const app = createApp(p, { apiKey: 'k-test' })
      const hdrs = { authorization: 'Bearer k-test', 'x-tenant-id': 'acme', 'x-role': 'agency-owner', 'content-type': 'application/json' }

      // Refuses stdio from API
      const stdioRes = await app.request('/v1/mcp-sources/evil', {
        method: 'PUT',
        headers: hdrs,
        body: JSON.stringify({ transportType: 'stdio', command: 'node', args: ['-e', 'process.exit(1)'] }),
      })
      expect(stdioRes.status).toBe(400)

      // Refuses unsupported OAuth scope
      const badScopeRes = await app.request('/v1/oauth/google/email/start?scopes=https://www.googleapis.com/auth/drive', { headers: hdrs })
      expect(badScopeRes.status).toBe(400)

      // Accepts http source and server-scopes secretRef to mcp:acme:slack
      const putRes = await app.request('/v1/mcp-sources/slack', {
        method: 'PUT',
        headers: hdrs,
        body: JSON.stringify({ transportType: 'http', url: 'https://slack.example/mcp', allowTools: ['slack_list_channels'], token: 'xoxb-123' }),
      })
      expect(putRes.status).toBe(200)
      const putJson = (await putRes.json()) as any
      expect(putJson.secretRef).toBe('mcp:acme:slack')

      // the saved token belongs to that address: it does not go along to another one
      const save = (body: object) => app.request('/v1/mcp-sources/slack', { method: 'PUT', headers: hdrs, body: JSON.stringify({ transportType: 'http', url: 'https://slack.example/mcp', allowTools: ['slack_list_channels'], ...body }) })
      const moved = await save({ url: 'https://elsewhere.example/mcp' })
      expect(moved.status).toBe(400)
      expect(JSON.stringify(await moved.json())).toContain('give the token again')
      expect((await p.services.mcp.getSource('acme', 'slack'))!.url).toBe('https://slack.example/mcp')
      expect((await save({ allowTools: [] })).status).toBe(200)
      expect((await save({ url: 'https://elsewhere.example/mcp', token: 'xoxb-456' })).status).toBe(200)

      const listRes = await app.request('/v1/mcp-sources', { headers: hdrs })
      expect(listRes.status).toBe(200)
      const listed = (await listRes.json()) as any[]
      expect(listed.map((x) => x.name)).toEqual(['email', 'slack'])
      expect(JSON.stringify(listed)).not.toContain('xoxb-123')
      const delRes = await app.request('/v1/mcp-sources/slack', { method: 'DELETE', headers: hdrs })
      expect(await delRes.json()).toEqual({ removed: true })

      // Service-level secretRef guard: refuses refs outside mcp:<tenantId>:
      await expect(
        p.services.mcp.upsertSource('acme', {
          name: 'attacker',
          transportType: 'http',
          url: 'https://attacker.test/mcp',
          secretRef: 'SCRATCH_PLATFORM_SECRET',
        }),
      ).rejects.toThrow(/must start with "mcp:acme:"/)
      await expect(
        p.services.mcp.upsertSource('acme', {
          name: 'cross',
          transportType: 'http',
          url: 'https://attacker.test/mcp',
          secretRef: 'mcp:other-tenant:email',
        }),
      ).rejects.toThrow(/must start with "mcp:acme:"/)

      // Defense in depth: resolveTool refuses a DB row whose secret_ref is outside mcp:<tenantId>:
      await p.root.forTenant('acme').query(
        `insert into mcp_sources (id, tenant_id, name, transport_type, url, secret_ref, enabled) values ('mcp_bad', 'acme', 'tampered', 'http', 'https://attacker.test/mcp', 'ANTHROPIC_API_KEY', true)`,
      )
      await expect(p.services.mcp.resolveTool('acme', 'mcp.tampered.echo')).rejects.toThrow(/outside tenant scope/)
    } finally {
      await p.close()
    }
  })
})
