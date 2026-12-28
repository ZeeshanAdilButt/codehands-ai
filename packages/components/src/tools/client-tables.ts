import type { ClientTables, TableRow, Tool, ToolDeps } from '@ap/ports'

/**
 * The only way a box reaches the client's own data tables (see tables.yaml). Every call is recorded like any tool
 * call, so a replay answers from the record and writes nothing.
 */

const tables = (deps: ToolDeps): ClientTables => {
  if (!deps.tables) throw new Error('client data tables are not available on this platform')
  return deps.tables
}
const object = { type: 'object' }
const schema = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object', properties: { table: { type: 'string' }, ...properties }, required: ['table', ...required] })

export const tableInsert: Tool = {
  name: 'table-insert',
  description: 'Adds a row to a client data table. Input {table, row}. Answers {inserted}; false when the key is already there.',
  inputSchema: schema({ row: object }, ['row']),
  standIn: { answer: { inserted: true } },
  async call(input, deps) {
    const { table, row } = input as { table: string; row: TableRow }
    return tables(deps).insert(table, row)
  },
}
export const tableFind: Tool = {
  name: 'table-find',
  description: 'Finds rows of a client data table by equal values. Input {table, where?, limit?}. Answers {rows}.',
  inputSchema: schema({ where: object, limit: { type: 'integer' } }, []),
  standIn: { answer: { rows: [] }, read: true },
  async call(input, deps) {
    const { table, where, limit } = input as { table: string; where?: TableRow; limit?: number }
    return tables(deps).find(table, { where, limit })
  },
}
export const tableUpdate: Tool = {
  name: 'table-update',
  description: 'Changes one row of a client data table, named by its key. Input {table, key, set}. Answers {updated}.',
  inputSchema: schema({ key: object, set: object }, ['key', 'set']),
  standIn: { answer: { updated: true } },
  async call(input, deps) {
    const { table, key, set } = input as { table: string; key: TableRow; set: TableRow }
    return tables(deps).update(table, key, set)
  },
}

/**
 * Writes down that this is being done, unless somebody already did. The insert decides, so of two runs at the same
 * moment only one gets it. The run and the time are filled in here and are not part of the input: a replay asks the same
 * question as the first time, and gets the recorded answer. A box that is tried again after a crash finds its own row.
 * Outside live, a run that plays the same email (`about.message`) as an earlier run takes the row over, so a sample can be
 * tried many times. The same thing twice in one run is still found.
 */
export const tableClaim: Tool = {
  name: 'table-claim',
  description: 'Writes a row {key, run_id, step, at, about} unless the key is taken. Input {table, key, about}. Answers {mine, runId, at, about} of the row that is there; `mine` is true when it is from this very step of this run.',
  inputSchema: schema({ key: { type: 'string' }, about: object }, ['key', 'about']),
  // a changed prompt can read another quantity than the recorded one: the replay goes on as for a new order, and writes nothing
  standIn: { answer: { mine: true }, anyBox: true },
  async call(input, deps) {
    const { table, key, about } = input as { table: string; key: string; about: TableRow }
    const { runId, step } = deps.scope
    if (!runId || !step) throw new Error('table-claim is for the boxes of a run')
    const rows = tables(deps)
    const mine = { key, run_id: runId, step, at: new Date().toISOString(), about }
    if ((await rows.insert(table, mine)).inserted) return { mine: true, runId, at: mine.at, about }
    const [there] = (await rows.find(table, { where: { key } })).rows
    if (!there) throw new Error(`the row "${key}" of the table "${table}" is taken and cannot be read`)
    const message = (a: unknown) => (a as { message?: unknown } | null | undefined)?.message
    if (deps.scope.environment !== 'live' && there.run_id !== runId && message(about) && message(about) === message(there.about)) {
      const { key: _key, ...row } = mine
      await rows.update(table, { key }, row)
      return { mine: true, runId, at: mine.at, about }
    }
    return { mine: there.step === step, runId: there.run_id, at: there.at, about: there.about }
  },
}
