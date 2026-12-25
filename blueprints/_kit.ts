import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs'
import { dirname } from 'node:path'
import { createPgliteDatabase } from '@ap/adapters'
import { parseClientTables } from '@ap/core'
import type { Database, Http, HttpRequest, HttpResponse } from '@ap/ports'

/**
 * Small helpers the blueprints share to build their fake outside systems. Real clients connect real systems
 * through connections; these stand in for them in tests and in the demo engine. Nothing here touches a network.
 */

/** An embedded database seeded with `seedSql`, registered under a connection name for this tenant. */
export async function addFakeDatabase(p: any, tenantId: string, name: string, seedSql: string, o: { readOnly?: boolean } = {}): Promise<Database> {
  const db = await createPgliteDatabase()
  await db.exec(seedSql)
  const instance = `${tenantId}:${name}`
  p.registerDatabase(instance, db)
  await p.services.connections.upsert(tenantId, { name, env: 'live', kind: 'pglite', settings: { instance }, readOnly: o.readOnly ?? true, rateLimitPerMin: 600 })
  return db
}

export interface StoredRecord {
  id: string
  key?: string
  method: string
  path: string
  body: any
}

/**
 * A fake REST system. Every POST or PUT to a path is stored; the same idempotency key never stores twice.
 * `GET` of a path returns what was stored there. Records are public so tests can look at them. With `file` they are
 * kept there, so they are still known after a restart.
 */
export class FakeApi implements Http {
  readonly records: StoredRecord[] = []
  readonly requests: HttpRequest[] = []
  constructor(private prefix = 'REC', private file?: string) {
    if (file && existsSync(file)) this.records.push(...JSON.parse(readFileSync(file, 'utf8')))
  }

  /** Written beside and then moved, so a stop half way leaves the old file. */
  private keep() {
    if (!this.file) return
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.records, null, 2))
    renameSync(`${this.file}.tmp`, this.file)
  }

  async request(req: HttpRequest): Promise<HttpResponse> {
    this.requests.push(req)
    const path = req.url.replace(/^https?:\/\/[^/]+/, '')
    if (req.method === 'PUT') {
      // an upsert: the same path replaces what is stored there
      const at = this.records.findIndex((r) => r.path === path)
      if (at >= 0) {
        this.records[at] = { ...this.records[at], body: req.body, key: req.idempotencyKey }
        this.keep()
        return { status: 200, headers: {}, body: { id: this.records[at].id, status: 'updated' } }
      }
    }
    if (req.method === 'POST' || req.method === 'PUT') {
      const dup = req.idempotencyKey ? this.records.find((r) => r.key === req.idempotencyKey) : undefined
      if (dup) return { status: 200, headers: {}, body: { id: dup.id, status: 'already created' } }
      const id = `${this.prefix}-${1000 + this.records.length + 1}`
      this.records.push({ id, key: req.idempotencyKey, method: req.method, path, body: req.body })
      this.keep()
      return { status: 201, headers: {}, body: { id, status: 'created' } }
    }
    if (req.method === 'GET') {
      const rows = this.records.filter((r) => r.path === path)
      return { status: rows.length ? 200 : 404, headers: {}, body: rows.map((r) => r.body) }
    }
    return { status: 405, headers: {}, body: { error: 'not supported by the fake' } }
  }
  at(path: string): StoredRecord[] {
    return this.records.filter((r) => r.path === path)
  }
}

/** A fake REST system registered as a writable connection for this tenant. */
export async function addFakeApi(p: any, tenantId: string, name: string, prefix: string): Promise<FakeApi> {
  const api = new FakeApi(prefix)
  const instance = `${tenantId}:${name}`
  p.registerHttp(instance, api)
  await p.services.connections.upsert(tenantId, { name, env: 'live', kind: 'fake', settings: { instance }, readOnly: false, rateLimitPerMin: 600 })
  return api
}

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

/** `12,50`, `1.250,00`, `1,250.00` and `12.5` all read as numbers. Used by the fake models to play a careful reader. */
export function readNumber(text: string): number {
  const t = text.trim().replace(/[^\d.,-]/g, '')
  const lastComma = t.lastIndexOf(',')
  const lastDot = t.lastIndexOf('.')
  if (lastComma > lastDot) return Number(t.replace(/\./g, '').replace(',', '.'))
  return Number(t.replace(/,/g, ''))
}
