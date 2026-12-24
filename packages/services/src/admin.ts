import type { ModelCapability } from '@ap/core'
import { recording } from '@ap/ports'
import type { DatabaseRoot } from '@ap/ports'
import type { ModelInfo } from './types.ts'

/** Tenants, models (Models screen) and the audit log. */
export class AdminService {
  constructor(private root: DatabaseRoot) {}

  async ensureTenant(id: string, name = id): Promise<void> {
    await this.root.query('insert into tenants (id, name) values ($1,$2) on conflict do nothing', [id, name])
  }

  async tenants() {
    return this.root.query('select id, name, created_at from tenants order by id')
  }

  /** The workspaces that automatic work runs for: a suspended one is left alone. */
  async activeTenants() {
    return this.root.query(`select id, name, created_at from tenants where status <> 'suspended' order by id`)
  }

  async upsertModel(
    tenantId: string,
    m: { name: string; provider: string; inputPerMTok?: number; outputPerMTok?: number; enabled?: boolean; fallback?: string; capabilities?: ModelCapability[]; contextWindow?: number },
  ) {
    await this.root.forTenant(tenantId).query(
      `insert into models (tenant_id, name, provider, input_per_mtok, output_per_mtok, enabled, fallback, capabilities, context_window) values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)
       on conflict (tenant_id, name) do update set provider = excluded.provider, input_per_mtok = excluded.input_per_mtok,
         output_per_mtok = excluded.output_per_mtok, enabled = excluded.enabled, fallback = excluded.fallback,
         capabilities = excluded.capabilities, context_window = excluded.context_window`,
      [tenantId, m.name, m.provider, m.inputPerMTok ?? 0, m.outputPerMTok ?? 0, m.enabled ?? true, m.fallback ?? null, JSON.stringify(m.capabilities ?? []), m.contextWindow ?? null],
    )
  }

  async models(tenantId: string) {
    const rows = await this.root.forTenant(tenantId).query('select name, provider, input_per_mtok, output_per_mtok, enabled, fallback, capabilities, context_window from models order by name')
    return rows.map((r) => ({
      name: r.name as string,
      provider: r.provider as string,
      inputPerMTok: r.input_per_mtok as number,
      outputPerMTok: r.output_per_mtok as number,
      enabled: r.enabled as boolean,
      fallback: (r.fallback ?? null) as string | null,
      capabilities: (r.capabilities ?? []) as ModelCapability[],
      contextWindow: (r.context_window ?? null) as number | null,
    }))
  }

  /** For the model gateway: price, fallback, and capabilities for one model, looked up across tenants by the tenant on the call. */
  async modelInfo(tenantId: string, name: string): Promise<ModelInfo | undefined> {
    const r = (await this.root.forTenant(tenantId).query('select provider, input_per_mtok, output_per_mtok, enabled, fallback, capabilities, context_window from models where name = $1', [name]))[0]
    if (!r) return undefined
    const caps = Array.isArray(r.capabilities) && r.capabilities.length ? (r.capabilities as ModelCapability[]) : undefined
    return {
      provider: r.provider,
      inputPerMTok: r.input_per_mtok,
      outputPerMTok: r.output_per_mtok,
      enabled: r.enabled,
      fallback: r.fallback ?? undefined,
      ...(caps ? { capabilities: caps } : {}),
      ...(r.context_window ? { contextWindow: r.context_window as number } : {}),
    }
  }

  async audit(tenantId: string, limit = 100, offset = 0) {
    return this.root.forTenant(tenantId).query('select id, actor, action, target, detail, at from audit_log order by id desc limit $1 offset $2', [Math.min(Math.max(limit, 1), 500), Math.max(offset, 0)])
  }

  async writeAudit(tenantId: string, actor: string, action: string, target?: string, detail: object = {}) {
    const safe = await recording(this.root.forTenant(tenantId), tenantId)
    await this.root.forTenant(tenantId).query('insert into audit_log (tenant_id, actor, action, target, detail) values ($1,$2,$3,$4,$5::jsonb)', [tenantId, actor, action, target ? safe.text(target) : null, safe.json(detail)])
  }
}
