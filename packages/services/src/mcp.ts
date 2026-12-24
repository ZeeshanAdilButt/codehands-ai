import { BadRequestError, newId } from '@ap/core'
import type { DatabaseRoot, Tool, Vault, WritableVault } from '@ap/ports'

export type McpTransportType = 'stdio' | 'http'

export interface McpSourceRecord {
  id: string
  tenantId: string
  name: string
  kind: string | null
  transportType: McpTransportType
  url: string | null
  command: string | null
  args: string[]
  allowTools: string[]
  secretRef: string | null
  enabled: boolean
  createdAt: string
  updatedAt: string
}

export interface UpsertMcpSourceInput {
  name: string
  kind?: string | null
  transportType: McpTransportType
  url?: string
  command?: string
  args?: string[]
  allowTools?: string[]
  secretRef?: string
  /** Optional token/credential to store in a writable Vault under `secretRef`. Never stored in Postgres. */
  token?: string
  enabled?: boolean
}

export interface McpConnectedSource {
  tools: Tool[]
  close(): Promise<void>
}

export type McpConnector = (source: McpSourceRecord, secret?: string) => Promise<McpConnectedSource>

function isWritableVault(v: Vault | undefined): v is WritableVault {
  return !!v && typeof (v as WritableVault).set === 'function'
}

const VALID_NAME = /^[a-z0-9][a-z0-9_-]*$/

/**
 * Per-tenant MCP source registry and isolated tool resolver.
 * Each tenant's sources and Vault credentials are strictly scoped to `tenantId`,
 * and connected MCP clients are cached per `${tenantId}:${sourceName}`.
 */
export class McpService {
  private cache = new Map<string, Promise<McpConnectedSource>>()

  constructor(
    private root: DatabaseRoot,
    private vault?: Vault,
    private connector?: McpConnector,
  ) {}

  async upsertSource(tenantId: string, input: UpsertMcpSourceInput): Promise<McpSourceRecord> {
    if (!VALID_NAME.test(input.name)) {
      throw new BadRequestError(`invalid mcp source name "${input.name}": use lowercase letters, digits, - and _`)
    }
    // `mcp:<workspace>:slack-signing` is where the Slack signing secret is kept: a source of that name would replace it
    if (input.name === 'slack-signing' || input.secretRef?.endsWith(':slack-signing')) {
      throw new BadRequestError('"slack-signing" is reserved; give the source another name')
    }
    if (input.transportType === 'http' && !input.url) {
      throw new BadRequestError(`mcp source "${input.name}": http transport requires url`)
    }
    if (input.transportType === 'stdio' && !input.command) {
      throw new BadRequestError(`mcp source "${input.name}": stdio transport requires command`)
    }

    const expectedPrefix = `mcp:${tenantId}:`
    if (input.secretRef && !input.secretRef.startsWith(expectedPrefix)) {
      throw new BadRequestError(`secretRef must start with "${expectedPrefix}"`)
    }
    if (!input.secretRef && !input.token) {
      const saved = await this.getSource(tenantId, input.name)
      if (saved?.secretRef && (saved.url ?? '') !== (input.url ?? '')) {
        throw new BadRequestError(`the address of "${input.name}" changed, and its saved token belongs to the old one: give the token again, or remove the source and add it anew if the new address needs none`)
      }
    }
    const secretRef = input.secretRef ?? (input.token ? `${expectedPrefix}${input.name}` : null)
    if (input.token) {
      if (!isWritableVault(this.vault)) {
        throw new BadRequestError('vault is read-only; pass secretRef instead or configure a writable vault')
      }
      await this.vault.set(secretRef!, input.token)
    }

    const id = newId('mcp')
    const db = this.root.forTenant(tenantId)
    await db.query(
      `insert into mcp_sources (id, tenant_id, name, kind, transport_type, url, command, args, allow_tools, secret_ref, enabled, updated_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,now())
       on conflict (tenant_id, name) do update set
         kind = coalesce(excluded.kind, mcp_sources.kind),
         transport_type = excluded.transport_type,
         url = excluded.url,
         command = excluded.command,
         args = excluded.args,
         allow_tools = excluded.allow_tools,
         secret_ref = coalesce(excluded.secret_ref, mcp_sources.secret_ref),
         enabled = excluded.enabled,
         updated_at = now()`,
      [
        id,
        tenantId,
        input.name,
        input.kind ?? null,
        input.transportType,
        input.url ?? null,
        input.command ?? null,
        JSON.stringify(input.args ?? []),
        JSON.stringify(input.allowTools ?? []),
        secretRef,
        input.enabled ?? true,
      ],
    )

    await this.evict(tenantId, input.name)
    return (await this.getSource(tenantId, input.name))!
  }

  async listSources(tenantId: string): Promise<McpSourceRecord[]> {
    const rows = await this.root.forTenant(tenantId).query('select * from mcp_sources order by name')
    return rows.map((r) => this.toRecord(r))
  }

  async getSource(tenantId: string, name: string): Promise<McpSourceRecord | undefined> {
    const rows = await this.root.forTenant(tenantId).query('select * from mcp_sources where name = $1', [name])
    return rows[0] ? this.toRecord(rows[0]) : undefined
  }

  async removeSource(tenantId: string, name: string): Promise<boolean> {
    const existing = await this.getSource(tenantId, name)
    if (!existing) return false
    await this.evict(tenantId, name)
    await this.root.forTenant(tenantId).query('delete from mcp_sources where name = $1', [name])
    if (existing.secretRef && existing.secretRef.startsWith(`mcp:${tenantId}:`) && isWritableVault(this.vault)) {
      await this.vault.delete(existing.secretRef)
    }
    return true
  }

  /**
   * Resolves a single tool named `mcp.<sourceName>.<toolName>` for `tenantId`.
   * Only connects/reads sources owned by `tenantId`.
   */
  async resolveTool(tenantId: string, fullName: string): Promise<Tool | undefined> {
    if (!fullName.startsWith('mcp.') || !this.connector) return undefined
    const rest = fullName.slice(4)
    const dot = rest.indexOf('.')
    if (dot <= 0) return undefined
    const sourceName = rest.slice(0, dot)

    const src = await this.getSource(tenantId, sourceName)
    if (!src || !src.enabled) return undefined
    if (src.secretRef && !src.secretRef.startsWith(`mcp:${tenantId}:`)) {
      throw new BadRequestError(`mcp source "${sourceName}": secretRef is outside tenant scope`)
    }

    const key = `${tenantId}:${sourceName}`
    let pending = this.cache.get(key)
    if (!pending) {
      pending = (async () => {
        const secret = src.secretRef && this.vault ? await this.vault.get(src.secretRef) : undefined
        return this.connector!(src, secret)
      })()
      this.cache.set(key, pending)
    }

    let conn: McpConnectedSource
    try {
      conn = await pending
    } catch (e) {
      this.cache.delete(key)
      throw e
    }
    return conn.tools.find((t) => t.name === fullName)
  }

  async close(): Promise<void> {
    const entries = [...this.cache.values()]
    this.cache.clear()
    await Promise.all(
      entries.map(async (p) => {
        try {
          const c = await p
          await c.close()
        } catch {
          // ignore close errors on shutdown
        }
      }),
    )
  }

  private async evict(tenantId: string, name: string): Promise<void> {
    const key = `${tenantId}:${name}`
    const prev = this.cache.get(key)
    if (!prev) return
    this.cache.delete(key)
    try {
      const c = await prev
      await c.close()
    } catch {
      // ignore close errors on eviction
    }
  }

  private toRecord(r: any): McpSourceRecord {
    return {
      id: r.id as string,
      tenantId: r.tenant_id as string,
      name: r.name as string,
      kind: (r.kind ?? null) as string | null,
      transportType: r.transport_type as McpTransportType,
      url: (r.url ?? null) as string | null,
      command: (r.command ?? null) as string | null,
      args: (r.args ?? []) as string[],
      allowTools: (r.allow_tools ?? []) as string[],
      secretRef: (r.secret_ref ?? null) as string | null,
      enabled: Boolean(r.enabled),
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
    }
  }
}
