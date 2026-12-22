import { FileVault } from '@ap/adapters'
import { parseWorkflowYaml } from '@ap/core'
import { createPlatform } from '@ap/control-api'

/**
 * Opt-in live verification for per-tenant Slack & Gmail MCP integrations using FileVault.
 * Never runs in `pnpm test`; gated behind SLACK_BOT_TOKEN / SLACK_MCP_URL / GMAIL_CREDENTIALS.
 *
 * Usage:
 *   SLACK_BOT_TOKEN=xoxb-... SLACK_TEAM_ID=T... SLACK_TEST_CHANNEL=C... pnpm verify:mcp
 *   GMAIL_CREDENTIALS='{"accessToken":"...","refreshToken":"...","clientId":"...","clientSecret":"..."}' pnpm verify:mcp
 */
async function main() {
  const slackToken = process.env.SLACK_BOT_TOKEN
  const slackTeamId = process.env.SLACK_TEAM_ID
  const slackChannel = process.env.SLACK_TEST_CHANNEL
  const slackUrl = process.env.SLACK_MCP_URL
  const gmailCreds = process.env.GMAIL_CREDENTIALS

  if (!slackToken && !slackUrl && !gmailCreds) {
    console.log('verify:mcp skipped (set SLACK_BOT_TOKEN (+ SLACK_TEAM_ID) and/or GMAIL_CREDENTIALS to run live checks).')
    return
  }

  const vault = new FileVault({ file: '.data/verify-mcp-vault.json', passphrase: 'verify-mcp-local-dev' })
  const p = await createPlatform({ dataDir: '.data/verify-mcp-db', vault })
  const tenantA = 'live-verify-a'
  const tenantB = 'live-verify-b'

  try {
    await p.services.admin.ensureTenant(tenantA)
    await p.services.admin.ensureTenant(tenantB)

    if (slackToken || slackUrl) {
      await p.services.mcp.upsertSource(tenantA, {
        name: 'slack',
        transportType: slackUrl ? 'http' : 'stdio',
        ...(slackUrl
          ? { url: slackUrl, token: slackToken }
          : {
              command: process.platform === 'win32' ? 'npx.cmd' : 'npx',
              args: ['-y', '@modelcontextprotocol/server-slack'],
              token: JSON.stringify({ botToken: slackToken, ...(slackTeamId ? { teamId: slackTeamId } : {}) }),
            }),
        allowTools: ['slack_list_channels', 'slack_get_channel_history', 'conversations_history', 'list_channels'],
        enabled: true,
      })

      const listTool =
        (await p.services.mcp.resolveTool(tenantA, 'mcp.slack.slack_list_channels')) ??
        (await p.services.mcp.resolveTool(tenantA, 'mcp.slack.list_channels'))
      console.log('Slack resolved tool:', listTool?.name)

      // Tenant isolation check
      const bTool = listTool ? await p.services.mcp.resolveTool(tenantB, listTool.name) : undefined
      if (bTool) throw new Error('Tenant isolation failed: tenant-b resolved tenant-a Slack tool!')

      if (listTool) {
        const ir = parseWorkflowYaml(`
workflow: verify-slack-mcp
nodes:
  start: { use: triggers/email, config: { mailbox: orders } }
  call: { use: code/call-tool, config: { tool: ${listTool.name} }, in: { args: $.trigger } }
edges:
  - start -> call
`)
        const b = await p.services.deployments.createBundle(tenantA, { workflow: 'verify-slack-mcp', ir })
        await p.services.deployments.setLabel(tenantA, 'verify-slack-mcp', 'live', b.id)
        const { runId } = await p.services.ingress.api(tenantA, 'verify-slack-mcp', {
          messageId: `verify-slack-${Date.now()}`,
          from: 'verify@local',
          subject: 'verify',
          body: slackChannel ?? '',
        })
        await p.worker.drain()
        const run = await p.services.runs.get(tenantA, runId)
        console.log('Slack live run:', { status: run?.run.status, error: run?.run.error })
        const rep = await p.engine.replay({ tenantId: tenantA, sourceRunId: runId })
        console.log('Slack replay:', { status: rep.status })
      }
    }

    if (gmailCreds) {
      await p.services.mcp.upsertSource(tenantA, {
        name: 'email',
        kind: 'gmail',
        transportType: 'http',
        url: 'https://gmail.googleapis.com/gmail/v1',
        allowTools: ['search_messages', 'read_message'],
        token: gmailCreds,
        enabled: true,
      })

      const searchTool = await p.services.mcp.resolveTool(tenantA, 'mcp.email.search_messages')
      console.log('Gmail resolved tool:', searchTool?.name)
      const bTool = await p.services.mcp.resolveTool(tenantB, 'mcp.email.search_messages')
      if (bTool) throw new Error('Tenant isolation failed: tenant-b resolved tenant-a Gmail tool!')

      const ir = parseWorkflowYaml(`
workflow: verify-gmail-mcp
nodes:
  start: { use: triggers/email, config: { mailbox: orders } }
  call: { use: code/call-tool, config: { tool: mcp.email.search_messages }, in: { args: { maxResults: 3 } } }
edges:
  - start -> call
`)
      const b = await p.services.deployments.createBundle(tenantA, { workflow: 'verify-gmail-mcp', ir })
      await p.services.deployments.setLabel(tenantA, 'verify-gmail-mcp', 'live', b.id)
      const { runId } = await p.services.ingress.api(tenantA, 'verify-gmail-mcp', {
        messageId: `verify-gmail-${Date.now()}`,
        from: 'verify@local',
        subject: 'verify',
        body: 'check',
      })
      await p.worker.drain()
      const run = await p.services.runs.get(tenantA, runId)
      console.log('Gmail live run:', { status: run?.run.status, output: run?.run.output, error: run?.run.error })
      const rep = await p.engine.replay({ tenantId: tenantA, sourceRunId: runId })
      console.log('Gmail replay:', { status: rep.status })
    }
  } finally {
    await p.close()
  }
}

main().catch((e) => {
  console.error('verify:mcp failed:', e)
  process.exit(1)
})
