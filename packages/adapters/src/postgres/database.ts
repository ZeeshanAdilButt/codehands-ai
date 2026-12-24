import type { Database, DatabaseRoot, PoolStats } from '@ap/ports'

type Q = { query(sql: string, params?: unknown[]): Promise<any[]>; exec(sql: string): Promise<void> }

/** The least a driver must do. PGlite and node-postgres both fit. */
export interface SqlDriver extends Q {
  /** Run fn inside BEGIN/COMMIT on one connection. */
  tx<T>(fn: (q: Q) => Promise<T>): Promise<T>
  close(): Promise<void>
  stats?(): PoolStats
}

function plain(q: Q): Database {
  return {
    query: (sql, params) => q.query(sql, params),
    exec: (sql) => q.exec(sql),
    // Already inside a transaction: nested calls share it.
    transaction: (fn) => fn(plain(q)),
  }
}

function tenantScoped(driver: SqlDriver, tenantId: string): Database {
  const inTx = <T>(fn: (q: Q) => Promise<T>) =>
    driver.tx(async (q) => {
      await q.query('set local role ap_app')
      await q.query(`select set_config('app.tenant_id', $1, true)`, [tenantId])
      return fn(q)
    })
  return {
    query: (sql, params) => inTx((q) => q.query(sql, params)),
    exec: (sql) => inTx((q) => q.exec(sql)),
    transaction: (fn) => inTx(async (q) => fn(plain(q))),
  }
}

export function createRoot(driver: SqlDriver): DatabaseRoot {
  return {
    query: (sql, params) => driver.query(sql, params),
    exec: (sql) => driver.exec(sql),
    transaction: (fn) => driver.tx(async (q) => fn(plain(q))),
    forTenant: (tenantId) => {
      if (!tenantId) throw new Error('tenant id is required')
      return tenantScoped(driver, tenantId)
    },
    close: () => driver.close(),
    ...(driver.stats ? { stats: () => driver.stats!() } : {}),
  }
}
