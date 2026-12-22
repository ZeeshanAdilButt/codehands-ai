import type { DatabaseRoot, PolicyEngine, PolicyRule } from '@ap/ports'

/**
 * One place for rules such as "never write to the ERP above 10,000 without review". The harness applies
 * them to every Action, so nobody writes the rule into each box.
 */
export class PolicyService implements PolicyEngine {
  constructor(private root: DatabaseRoot) {}

  async set(tenantId: string, workflow: string, rule: PolicyRule): Promise<void> {
    await this.root.forTenant(tenantId).query(
      `insert into policies (tenant_id, id, workflow, rule) values ($1,$2,$3,$4::jsonb)
       on conflict (tenant_id, id) do update set workflow = excluded.workflow, rule = excluded.rule`,
      [tenantId, rule.id, workflow, JSON.stringify(rule)],
    )
  }

  async remove(tenantId: string, id: string): Promise<void> {
    await this.root.forTenant(tenantId).query('delete from policies where id = $1', [id])
  }

  async rules(tenantId: string, workflow: string): Promise<PolicyRule[]> {
    const rows = await this.root.forTenant(tenantId).query(`select rule from policies where workflow in ($1, '*') order by id`, [workflow])
    return rows.map((r) => r.rule as PolicyRule)
  }
}
