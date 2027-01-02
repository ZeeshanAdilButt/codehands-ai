/** The part of Cloudflare's D1 that we use. Written out so that the tests can run on Node's own SQLite. */
export interface Statement {
  bind(...values: (string | number | null)[]): Statement
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>
  first<T = Record<string, unknown>>(): Promise<T | null>
  run(): Promise<{ meta: { changes: number } }>
}
export interface Database {
  prepare(sql: string): Statement
  /** All or nothing, in order. */
  batch(statements: Statement[]): Promise<{ meta: { changes: number } }[]>
}
