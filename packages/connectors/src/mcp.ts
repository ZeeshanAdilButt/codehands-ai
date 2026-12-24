import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Documents, Tool, ToolScope, ToolServices, Vault } from '@ap/ports'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { realFetch } from './fetch.ts'

/**
 * MCP (https://modelcontextprotocol.io), both directions.
 *
 * As a tool source: connect to any MCP server over stdio or Streamable HTTP and expose each of its tools as a
 * platform `Tool` named `mcp.<server>.<tool>`. A box calls it with `ctx.tools.call(...)`, so the harness records it
 * like every other outside call (input, output, timing) and replay answers it from the record.
 *
 * As a server: expose the platform's own tools (and a few run operations) so clients' agents and CLIs can use them.
 */

export type McpServerConfig =
  | { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
  | { type: 'http'; url: string; headers?: Record<string, string> }

export interface McpSourceOptions {
  /** Name used in tool names: `mcp.<name>.<tool>`. */
  name: string
  server?: McpServerConfig
  /** Test seam and embedding: a ready transport (for example an in-memory pair). */
  transport?: Transport
  /** Only these tools are exposed. Everything else on the server stays unreachable from workflows. */
  allow?: string[]
  /** Tools the server says are safe (`readOnlyHint`) pass; others are marked `needsReview` in their description. */
  timeoutMs?: number
}

export interface McpToolSource {
  name: string
  tools: Tool[]
  close(): Promise<void>
}

export class McpToolError extends Error {}

function textOf(content: any[] | undefined): string {
  return (content ?? []).map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n')
}

export async function connectMcp(o: McpSourceOptions): Promise<McpToolSource> {
  const transport: Transport =
    o.transport ??
    (o.server?.type === 'stdio'
      ? new StdioClientTransport({ command: o.server.command, args: o.server.args, env: o.server.env, cwd: o.server.cwd, stderr: 'ignore' })
      : o.server?.type === 'http'
        ? new StreamableHTTPClientTransport(new URL(o.server.url), { requestInit: { headers: o.server.headers }, fetch: (url, init) => realFetch(String(url), init) })
        : (() => {
            throw new Error('mcp source needs a server or a transport')
          })())
  const client = new Client({ name: 'jiffy-ai', version: '0.1.0' })
  await client.connect(transport)

  const listed: any[] = []
  let cursor: string | undefined
  do {
    const r = await client.listTools(cursor ? { cursor } : undefined)
    listed.push(...r.tools)
    cursor = r.nextCursor
  } while (cursor)

  const allow = o.allow ? new Set(o.allow) : undefined
  const tools: Tool[] = listed
    .filter((t) => !allow || allow.has(t.name))
    .map((t) => ({
      name: `mcp.${o.name}.${t.name}`,
      description: `${t.description ?? ''}${t.annotations?.readOnlyHint ? '' : ' (may change data on the MCP server)'}`.trim(),
      inputSchema: t.inputSchema,
      async call(input: unknown, deps) {
        const res: any = await client.callTool({ name: t.name, arguments: (input ?? {}) as Record<string, unknown> }, undefined, { timeout: o.timeoutMs ?? 60_000, signal: deps?.signal })
        if (res.isError) throw new McpToolError(`mcp tool ${o.name}.${t.name} failed: ${textOf(res.content).slice(0, 500)}`)
        return { text: textOf(res.content), structured: res.structuredContent ?? null, content: res.content }
      },
    }))
  return { name: o.name, tools, close: () => client.close() }
}

// ---------------------------------------------------------------- the platform as an MCP server

/** Run operations offered next to the tools. The app wires these to the control API's services. */
export interface PlatformOps {
  startRun?(workflow: string, input: unknown): Promise<{ runId: string }>
  getRun?(runId: string): Promise<unknown>
  listReviews?(): Promise<unknown>
  answerReview?(reviewId: string, answer: { decision: string; comment?: string; changes?: Record<string, unknown> }): Promise<unknown>
}

export interface JiffyMcpOptions {
  tools: Tool[]
  documents: Documents
  /** Who the outside client acts as. Tools see only this tenant, as a box does. */
  scope: ToolScope
  /** Extra services tools may use (memory search and so on). */
  services?: ToolServices
  ops?: PlatformOps
  version?: string
  /** Called for every call made by an outside client, with timing and outcome (the app writes it to the audit log). */
  onCall?: (c: { tool: string; input: unknown; output?: unknown; error?: string; ms: number }) => void | Promise<void>
}

const OBJ = { type: 'object', additionalProperties: true } as const

export function createJiffyMcpServer(o: JiffyMcpOptions): Server {
  const server = new Server({ name: 'jiffy-ai', version: o.version ?? '0.1.0' }, { capabilities: { tools: {} } })
  interface Entry {
    name: string
    description: string
    inputSchema: any
    readOnly: boolean
    run(input: any): Promise<unknown>
  }
  const entries: Entry[] = o.tools.map((t) => ({
    name: t.name,
    description: t.description ?? t.name,
    inputSchema: (t as any).inputSchema ?? OBJ,
    readOnly: true,
    run: (input) => t.call(input, { documents: o.documents, scope: o.scope, ...(o.services ?? {}) }),
  }))
  const ops = o.ops
  const prop = (type: string, description: string) => ({ type, description })
  if (ops?.startRun) entries.push({ name: 'jiffy_start_run', description: 'Start a run of a workflow with an input.', readOnly: false, inputSchema: { type: 'object', properties: { workflow: prop('string', 'workflow name'), input: { description: 'run input' } }, required: ['workflow'] }, run: (i) => ops.startRun!(i.workflow, i.input) })
  if (ops?.getRun) entries.push({ name: 'jiffy_get_run', description: 'Read a run: status, boxes, events.', readOnly: true, inputSchema: { type: 'object', properties: { runId: prop('string', 'run id') }, required: ['runId'] }, run: (i) => ops.getRun!(i.runId) })
  if (ops?.listReviews) entries.push({ name: 'jiffy_list_reviews', description: 'List reviews waiting for a person.', readOnly: true, inputSchema: OBJ, run: () => ops.listReviews!() })
  if (ops?.answerReview) entries.push({ name: 'jiffy_answer_review', description: 'Answer a waiting review: approved or rejected, optional changes.', readOnly: false, inputSchema: { type: 'object', properties: { reviewId: prop('string', 'review id'), decision: { type: 'string', enum: ['approved', 'rejected'] }, comment: prop('string', 'why'), changes: { type: 'object' } }, required: ['reviewId', 'decision'] }, run: (i) => ops.answerReview!(i.reviewId, { decision: i.decision, comment: i.comment, changes: i.changes }) })

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: entries.map((e) => ({ name: e.name, description: e.description, inputSchema: e.inputSchema, annotations: { readOnlyHint: e.readOnly } })),
  }))
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const e = entries.find((x) => x.name === req.params.name)
    const t0 = Date.now()
    const input = req.params.arguments ?? {}
    if (!e) return { isError: true, content: [{ type: 'text', text: `unknown tool ${req.params.name}` }] }
    try {
      const out = await e.run(input)
      await o.onCall?.({ tool: e.name, input, output: out, ms: Date.now() - t0 })
      return { content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out) }], structuredContent: out && typeof out === 'object' && !Array.isArray(out) ? (out as Record<string, unknown>) : undefined }
    } catch (err: any) {
      await o.onCall?.({ tool: e.name, input, error: String(err?.message ?? err), ms: Date.now() - t0 })
      return { isError: true, content: [{ type: 'text', text: String(err?.message ?? err) }] }
    }
  })
  return server
}

/**
 * A Node request handler for the Streamable HTTP transport, stateless (one server and transport per request).
 * Requires `Authorization: Bearer <token>`. Mount it at one path, for example /mcp.
 */
export function mcpHttpHandler(build: () => Server, o: { bearer: string }) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.authorization !== `Bearer ${o.bearer}`) {
      res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'missing or wrong bearer token' }))
      return
    }
    let body: unknown
    if (req.method === 'POST') {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        res.writeHead(400).end('bad json')
        return
      }
    }
    const server = build()
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on('close', () => {
      void transport.close()
      void server.close()
    })
    await server.connect(transport)
    await transport.handleRequest(req, res, body)
  }
}

/** A client wired to a server in the same process. For tests and for embedding the server in an app. */
export async function inMemoryClient(server: Server): Promise<Client> {
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  const c = new Client({ name: 'in-memory', version: '1.0.0' })
  await c.connect(a)
  return c
}

/** Creates an in-memory client Transport connected to an MCP Server (for tests and embedded MCP servers). */
export async function inMemoryMcpTransport(server: Server): Promise<Transport> {
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(b)
  return a
}

export interface McpVaultSourceConfig extends McpSourceOptions {
  /** Env var name -> Vault secret ref, injected into stdio `server.env`. */
  secretEnv?: Record<string, string>
  /** Vault secret ref for `Authorization: Bearer <secret>` on HTTP MCP servers. */
  bearerSecret?: string
  enabled?: boolean
}

/**
 * Resolves Vault secrets for one or more MCP server configs and connects them via `connectMcp`.
 * Returns the combined `Tool[]` (for `createPlatform({ extraTools })`) and a `close()` handle.
 */
export async function connectMcpSources(
  configs: McpVaultSourceConfig[],
  vault?: Vault,
): Promise<{ tools: Tool[]; sources: McpToolSource[]; close(): Promise<void> }> {
  const sources: McpToolSource[] = []
  try {
    for (const cfg of configs) {
      if (cfg.enabled === false) continue
      let server = cfg.server
      if (server?.type === 'stdio' && cfg.secretEnv) {
        const extraEnv: Record<string, string> = {}
        for (const [envKey, ref] of Object.entries(cfg.secretEnv)) {
          const val = vault ? await vault.get(ref) : undefined
          if (!val) throw new McpToolError(`mcp source "${cfg.name}": missing vault secret "${ref}"`)
          extraEnv[envKey] = val
        }
        server = { ...server, env: { ...(server.env ?? {}), ...extraEnv } }
      } else if (server?.type === 'http' && cfg.bearerSecret) {
        const token = vault ? await vault.get(cfg.bearerSecret) : undefined
        if (!token) throw new McpToolError(`mcp source "${cfg.name}": missing vault secret "${cfg.bearerSecret}"`)
        server = { ...server, headers: { ...(server.headers ?? {}), authorization: `Bearer ${token}` } }
      }
      sources.push(await connectMcp({ ...cfg, server }))
    }
    return {
      sources,
      tools: sources.flatMap((s) => s.tools),
      close: async () => {
        await Promise.all(sources.map((s) => s.close().catch(() => {})))
      },
    }
  } catch (e) {
    await Promise.all(sources.map((s) => s.close().catch(() => {})))
    throw e
  }
}

/** Preset MCP source config for Slack (exposes `mcp.slack.<tool>`). */
export function slackMcpSource(o: {
  server?: McpServerConfig
  transport?: Transport
  allow?: string[]
  tokenSecret?: string
  timeoutMs?: number
} = {}): McpVaultSourceConfig {
  return {
    name: 'slack',
    allow: o.allow ?? ['conversations_history', 'conversations_replies', 'chat_postMessage', 'list_channels'],
    ...(o.transport ? { transport: o.transport } : {}),
    ...(o.server ? { server: o.server } : {}),
    ...(!o.transport && o.server?.type === 'stdio' ? { secretEnv: { SLACK_BOT_TOKEN: o.tokenSecret ?? 'SLACK_BOT_TOKEN' } } : {}),
    ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
  }
}

/** Preset MCP source config for Email (exposes `mcp.email.<tool>`). */
export function emailMcpSource(o: {
  server?: McpServerConfig
  transport?: Transport
  allow?: string[]
  credentialsSecret?: string
  timeoutMs?: number
} = {}): McpVaultSourceConfig {
  return {
    name: 'email',
    allow: o.allow ?? ['search_messages', 'read_message', 'send_email'],
    ...(o.transport ? { transport: o.transport } : {}),
    ...(o.server ? { server: o.server } : {}),
    ...(!o.transport && o.server?.type === 'stdio' ? { secretEnv: { GMAIL_CREDENTIALS: o.credentialsSecret ?? 'GMAIL_CREDENTIALS' } } : {}),
    ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
  }
}
