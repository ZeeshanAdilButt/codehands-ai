/**
 * Which table of which system a recorded outside call read or wrote. The runtime keeps every call of a step in the event
 * log, so this is read from what happened and needs nothing from the steps themselves.
 */
export interface DataCall {
  type: string
  nodeId: string
  data: { name?: unknown; input?: any; output?: any; error?: unknown; noop?: unknown; replayed?: unknown; visit?: unknown }
}
export interface DataTouch {
  step: string
  visit: number
  /** The name of the connection; null for the workspace's own tables. */
  system: string | null
  /** Null when the call does not say, such as a SQL statement without a table. */
  table: string | null
  op: 'read' | 'write'
  /** How many rows came back, when one table was read. */
  rows: number | null
  /** What the other system called the thing that was written. */
  id: string | null
  /** `recorded`: a replay answered from the record. `not_sent`: a try-out held the write back. */
  outcome: 'done' | 'failed' | 'recorded' | 'not_sent'
}

const PART = '(?:"[^"]+"|`[^`]+`|\\[[^\\]]+\\]|[a-z_][\\w$]*)'
const TABLE = new RegExp(`\\b(insert\\s+into|merge\\s+into|delete\\s+from|update|from|join)\\s+(?:only\\s+)?(${PART}(?:\\s*\\.\\s*${PART})*)(\\s*\\()?`, 'gi')

/** The tables a statement names. It reads the common forms and leaves out what it cannot tell, such as a second table after a comma. */
export function tablesInSql(sql: string): { table: string; op: 'read' | 'write' }[] {
  const text = sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''")
    // `from` and `update` that name no table
    .replace(/\b(?:extract|substring|trim|overlay)\s*\([^()]*\)/gi, ' ')
    .replace(/\b(?:for\s+(?:no\s+key\s+)?update|do\s+update|is\s+(?:not\s+)?distinct\s+from)\b/gi, ' ')
  const named = new Set([...text.matchAll(/(?:\bwith(?:\s+recursive)?|,)\s+"?([a-z_]\w*)"?\s*(?:\([^()]*\)\s*)?as\s+(?:(?:not\s+)?materialized\s+)?\(/gi)].map((m) => m[1]!.toLowerCase()))
  const out = new Map<string, { table: string; op: 'read' | 'write' }>()
  for (const [, verb, name, call] of text.matchAll(TABLE)) {
    const reads = /^(?:from|join)$/i.test(verb!)
    // from a function such as unnest(...), or from a part of the same statement
    if ((reads && call) || named.has(name!.toLowerCase())) continue
    const table = name!.split('.').map((p) => p.trim().replace(/^["`[]|["`\]]$/g, '')).filter((p, i, all) => i === all.length - 1 || !/^(?:public|dbo)$/i.test(p)).join('.')
    const op = reads ? 'read' : 'write'
    out.set(`${table} ${op}`, { table, op })
  }
  return [...out.values()]
}

const VERB = /^(?:send|search|search_read|read|query|get|list|find|create|insert|update|upsert|write|modify|delete|unlink|batch)$/i
const READS = /^(?:search|search_read|read|query|get|list|find)$/i
const isId = (s: string) => s.includes('@') || (/\d/.test(s) && !/^v\d+(?:\.\d+)?$/i.test(s))

/** What a web address is about: `/leads/ada%40example.com` is `leads`, `/companies(1)/salesOrders` is `salesOrders`. */
export function resourceOf(method: string, url: string): { table: string | null; op: 'read' | 'write'; id: string | null } {
  const parts = url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '').split(/[?#]/)[0]!.split('/').map((p) => {
    try { return decodeURIComponent(p.replace(/\(.*\)$/, '')) } catch { return p }
  }).filter(Boolean)
  const verb = parts.length && VERB.test(parts.at(-1)!) ? parts.pop()! : undefined
  let id: string | null = null
  while (parts.length && isId(parts.at(-1)!)) {
    const last = parts.pop()!
    id ??= last
  }
  const op = /^(?:get|head|options)$/i.test(method) || (verb && READS.test(verb)) ? 'read' : 'write'
  return { table: parts.at(-1) ?? (verb && /^send$/i.test(verb) ? 'messages' : null), op, id }
}

const TOOLS: Record<string, 'read' | 'write'> = { 'table-insert': 'write', 'table-update': 'write', 'table-claim': 'write', 'table-find': 'read' }
const text = (v: unknown) => (typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : null)

export function touchesOf(call: DataCall): DataTouch[] {
  const { name: full, input, output, error, noop, replayed, visit } = call.data
  if (typeof full !== 'string') return []
  const status = call.type === 'call.http' ? Number(output?.status ?? 0) : 0
  const outcome = error || status >= 400 ? 'failed' : replayed ? 'recorded' : noop || output?.body?.dryRun ? 'not_sent' : 'done'
  const base = { step: call.nodeId, visit: typeof visit === 'number' ? visit : 1, rows: null, id: null, outcome } as const
  if (call.type === 'call.tool') {
    const op = TOOLS[full]
    return op ? [{ ...base, system: null, table: text(input?.table), op, rows: Array.isArray(output?.rows) ? output.rows.length : null, id: text(input?.key) }] : []
  }
  // `erp.query`, `erp-api.POST`: a connection's own name may have a dot in it
  const dot = full.lastIndexOf('.')
  if (dot < 1) return []
  const system = full.slice(0, dot)
  if (call.type === 'call.connection') {
    const tables = typeof input?.sql === 'string' ? tablesInSql(input.sql) : []
    if (!tables.length) return [{ ...base, system, table: null, op: full.endsWith('.exec') ? 'write' : 'read' }]
    const rows = tables.length === 1 && tables[0]!.op === 'read' && Array.isArray(output) ? output.length : null
    return tables.map((t) => ({ ...base, system, ...t, rows }))
  }
  if (call.type !== 'call.http' || typeof input?.url !== 'string') return []
  const r = resourceOf(full.slice(dot + 1), input.url)
  return [{ ...base, system, table: r.table, op: r.op, id: r.op === 'write' ? text(output?.body?.id) ?? r.id : null }]
}
