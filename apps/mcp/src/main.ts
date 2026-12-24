// Code Hands AI as an MCP server, so a client's own agent or CLI can use its tools and start runs.
//   pnpm mcp                              stdio, for a local client (Claude Code, Codex and similar)
//   pnpm mcp --http 8788 --token <secret> Streamable HTTP at /mcp with a bearer token (AP_MCP_TOKEN also works)
// Tenant: --tenant <id> or AP_TENANT. Data: --data-dir <folder> to use a saved database (default: in memory).
import { createServer } from 'node:http'
import { createJiffyMcpServer, mcpHttpHandler } from '@ap/connectors'
import { createPlatform } from '@ap/control-api'
import { scopedDocuments } from '@ap/ports'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'

const args = process.argv.slice(2)
const opt = (n: string) => {
  const i = args.indexOf(`--${n}`)
  return i >= 0 ? args[i + 1] : undefined
}
const tenant = opt('tenant') ?? process.env.AP_TENANT ?? 'demo-shop'

const p = await createPlatform({ dataDir: opt('data-dir'), documentsDir: opt('data-dir') ? `${opt('data-dir')}/files` : undefined })
await p.services.admin.ensureTenant(tenant)

const build = () =>
  createJiffyMcpServer({
    // client data tables are for boxes of workflows only: outside clients do not get to write them
    tools: [...p.tools.values()].filter((t) => !t.name.startsWith('table-')),
    // the outside client acts as one tenant and sees only that tenant's files
    documents: scopedDocuments(p.documents, tenant),
    scope: { tenantId: tenant, workflow: 'mcp', nodeId: 'mcp' },
    ops: {
      startRun: async (workflow, input) => {
        const r = await p.services.ingress.api(tenant, workflow, input)
        return { runId: r.runId }
      },
      getRun: async (runId) => p.services.runs.get(tenant, runId),
      listReviews: async () => p.services.runs.openReviews(tenant),
      answerReview: async (reviewId, answer) => p.services.runs.answerReview(tenant, reviewId, { ...answer, by: 'mcp' }, { via: 'mcp' }),
    },
    // every call from an outside client is written to the audit log
    onCall: async (c) => {
      await p.root.forTenant(tenant).query(`insert into audit_log (tenant_id, actor, action, target, detail) values ($1,'mcp',$2,$3,$4::jsonb)`, [tenant, c.error ? 'mcp.call.failed' : 'mcp.call', c.tool, JSON.stringify({ ms: c.ms, input: c.input, error: c.error })])
    },
  })

const port = opt('http')
if (port) {
  const token = opt('token') ?? process.env.AP_MCP_TOKEN
  if (!token) throw new Error('--http needs --token (or AP_MCP_TOKEN): the endpoint is never open')
  const handler = mcpHttpHandler(build, { bearer: token })
  createServer((req, res) => {
    if (req.url?.split('?')[0] !== '/mcp') return void res.writeHead(404).end()
    handler(req, res).catch((e) => res.writeHead(500).end(String(e?.message ?? e)))
  }).listen(Number(port), '127.0.0.1', () => console.error(`Code Hands AI MCP server on http://127.0.0.1:${port}/mcp (tenant ${tenant})`))
} else {
  await build().connect(new StdioServerTransport())
  console.error(`Code Hands AI MCP server on stdio (tenant ${tenant})`)
}
