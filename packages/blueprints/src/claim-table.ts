import { parseClientTables } from '@ap/core'

/**
 * The data table `code/claim-once` writes to, made the way a client's own tables.yaml is applied. A table belongs to one
 * folder of a workspace, so each blueprint has a name of its own for it.
 */
export async function addClaimTable(p: any, tenantId: string, blueprint: string, table: string): Promise<void> {
  const folder = `blueprint:${blueprint}`
  const defs = parseClientTables(`tables: { ${table}: { columns: { key: text, run_id: text, step: text, at: timestamp, about: json }, key: [key] } }`)
  const plan = await p.services.clientTables.plan(tenantId, folder, defs)
  if (plan.statements.length) await p.services.clientTables.apply(tenantId, folder, defs, { hash: plan.hash, by: folder })
}
