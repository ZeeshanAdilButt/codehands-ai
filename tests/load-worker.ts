/**
 * The worker that the load test kills, on Postgres only: it takes four jobs, acts on the outside and never finishes
 * them. Started by load.test.ts with the database in AP_LOAD_DATABASE.
 */
import { Worker } from '@ap/services'
import { components, gate, hold } from './load-components.ts'
import { miniPlatform } from './helpers.ts'

const p = await miniPlatform(components, { log: { info() {}, warn() {}, error() {} }, databaseUrl: process.env.AP_LOAD_DATABASE })
hold.write = (runId, key) => p.root.query('insert into load_effects (run_id, key) values ($1,$2)', [runId, key])
gate.closed = true
const worker = new Worker(p.queue, p.engine, { workerId: 'victim' })
for (let i = 0; i < 4; i++) void worker.tick()
