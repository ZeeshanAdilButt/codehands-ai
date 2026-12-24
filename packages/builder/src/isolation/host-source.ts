/**
 * The program a box process runs, given to node with `-e`: the process may read no file, so it cannot be a file.
 * Plain CommonJS in a string, so the packaged app needs no build entry for it. No backticks and no "${" inside.
 *
 * It takes one job on stdin (a bundled box and what to do with it), answers on stdout, and is never used twice.
 * `ctx` is a stand-in: every call is a frame to the server, which makes it through the real `ctx`, so allow lists,
 * budgets and the record are the server's and stay as they are.
 */
export const HOST_SOURCE = String.raw`'use strict'
const out = process.stdout.write.bind(process.stdout)
process.stdout.write = (...a) => process.stderr.write(...a)
const exit = process.exit.bind(process)
// hardening, not a boundary: without it a box could signal any process of the same user
for (const k of ['kill', '_kill', '_debugProcess', 'binding', '_linkedBinding', 'dlopen']) {
  try { Object.defineProperty(process, k, { value: () => { throw new Error('a box may not use process.' + k) }, writable: false, configurable: false }) } catch {}
}
// the permission model does not cover this one, and the server's priority is not a box's to change
Object.defineProperty(require('node:os'), 'setPriority', { value: () => { throw new Error('a box may not use os.setPriority') }, writable: false, configurable: false })
require('node:module').syncBuiltinESMExports() // so that an import of it by name gets the same
globalThis.require = require // the CommonJS packages inside a bundle ask for node's own modules

function replacer(key, value) {
  const raw = this[key]
  if (raw instanceof Date) return { $ap: 'date', v: Number.isNaN(raw.getTime()) ? null : raw.toISOString() }
  if (raw instanceof Uint8Array) return { $ap: 'bytes', v: Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('base64'), b: Buffer.isBuffer(raw) }
  if (typeof raw === 'bigint') return { $ap: 'big', v: String(raw) }
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && Object.hasOwn(raw, '$ap')) return { $ap: 'own', v: Object.entries(raw) }
  return value
}
function reviver(key, value) {
  if (!value || typeof value !== 'object' || typeof value.$ap !== 'string') return value
  if (value.$ap === 'date') return new Date(value.v ?? NaN)
  if (value.$ap === 'bytes') { const b = Buffer.from(String(value.v), 'base64'); return value.b ? b : new Uint8Array(b) }
  if (value.$ap === 'big') return BigInt(value.v)
  if (value.$ap === 'own') return Object.fromEntries(value.v)
  return value
}
const frame = (m) => out(JSON.stringify(m, replacer) + '\n')

const waiting = new Map()
const queue = []
const from = new WeakMap() // an error that came from the server, or a ctx member it does not have
let nextId = 0
let open = 0
function call(m, args) {
  const p = new Promise((resolve, reject) => {
    const go = () => {
      const id = ++nextId
      try { frame({ t: 'call', id, m, args }) } catch (e) { reject(e); return }
      open++
      waiting.set(id, { resolve, reject })
    }
    if (open < 64) go()
    else queue.push(go)
  })
  p.catch(() => {}) // a call the box never waits for must not end the process
  return p
}
function answer(msg) {
  const w = waiting.get(msg.id)
  if (!w) return
  waiting.delete(msg.id)
  open--
  const next = queue.shift()
  if (next) next()
  if (msg.t === 'ret') return w.resolve(msg.value)
  const e = new Error(msg.error.message)
  Object.assign(e, msg.error)
  from.set(e, { callId: msg.id })
  w.reject(e)
}

function errorShape(e) {
  const o = e && typeof e === 'object' ? e : {}
  const kind = e instanceof TypeError ? 'TypeError' : e instanceof ReferenceError ? 'ReferenceError' : e instanceof RangeError ? 'RangeError' : undefined
  return Object.assign({
    message: String(o.message === undefined ? e : o.message), kind,
    code: typeof o.code === 'string' ? o.code : undefined, fatal: o.fatal === true, noRetry: o.noRetry === true,
    problems: Array.isArray(o.problems) ? o.problems.map(String) : undefined,
  }, from.get(o))
}
const fail = (e) => frame({ t: 'fail', error: errorShape(e) })
process.on('unhandledRejection', (e) => process.stderr.write('unhandled: ' + String(e && e.stack || e) + '\n'))
process.on('uncaughtException', (e) => fail(e))

const isSchema = (s) => !!s && typeof s.safeParse === 'function'
const issues = (r) => r.error.issues.map((i) => ({ path: i.path.map((p) => (typeof p === 'number' ? p : String(p))), message: i.message }))
const sentence = (r, what) => r.error.issues.map((i) => (i.path.join('.') || what) + ' ' + i.message).join('; ')

function portsOfDef(def) {
  if (typeof def.ports !== 'function') return def.ports
  const marker = ['__ap_exit__']
  const keys = []
  let got
  try { got = def.ports(new Proxy({}, { get: (t, k) => { keys.push(String(k)); return marker } })) } catch {}
  if (got === marker && keys.length === 1) return { fromConfig: keys[0] }
  throw new Error('its ports are a function the server cannot read: list the exits as a fixed list')
}

// whether a shape may take a value and turn it into another one first (z.coerce, z.preprocess, .transform): the shape
// the server rebuilds from JSON Schema cannot, so it must not judge that setting
function converts(s, seen) {
  const d = s && s._zod && s._zod.def
  if (!d || seen.has(s)) return false
  seen.add(s)
  if (d.coerce || d.type === 'pipe' || d.type === 'transform') return true
  return Object.values(d).some((v) => (v && v._zod ? converts(v, seen) : v && typeof v === 'object' ? Object.values(v).some((x) => converts(x, seen)) : false))
}
// the settings of a box that convert; true when its whole config does
function convertsIn(config) {
  if (!isSchema(config)) return []
  if (!config.shape) return converts(config, new Set())
  return Object.keys(config.shape).filter((k) => converts(config.shape[k], new Set()))
}

function describe(mod) {
  const def = mod.m.default
  const source = def === undefined ? mod.m : def || {}
  const json = (s) => {
    if (!isSchema(s)) return null
    const both = {}
    for (const io of ['input', 'output']) {
      try { both[io] = mod.z.toJSONSchema(s, { io, unrepresentable: 'any', reused: 'inline', cycles: 'ref' }) } catch { both[io] = null }
    }
    return both
  }
  return {
    def: def && typeof def === 'object' ? { kind: def.kind, name: def.name, description: def.description, prompts: def.prompts, tools: def.tools, connections: def.connections, ports: portsOfDef(def), hasRun: typeof def.run === 'function' } : null,
    schemas: { config: json(source.config), input: json(source.input), output: json(source.output) },
    converts: convertsIn(source.config),
  }
}

function context(job) {
  const missing = new Set(job.missing)
  const gone = (name) => {
    const e = new Error('needs ctx.' + name)
    from.set(e, { missing: name })
    return e
  }
  const ctx = {}
  const member = (name, make) => {
    if (missing.has(name)) Object.defineProperty(ctx, name, { enumerable: true, get: () => { throw gone(name) } })
    else ctx[name] = make()
  }
  for (const k of ['runId', 'tenantId', 'nodeId', 'attempt', 'feedback', 'customer', 'idempotencyKey', 'dryRun']) member(k, () => job.plain[k])
  member('signal', () => new AbortController().signal) // the server ends the whole process when the try is over
  member('prompt', () => (key, vars) => call('prompt', [key, vars]))
  member('model', () => ({ generate: (req) => { const rest = Object.assign({}, req); delete rest.signal; return call('model.generate', [rest]) } }))
  member('tools', () => ({ call: (name, input) => call('tools.call', [name, input]) }))
  member('askHuman', () => (payload) => call('askHuman', [payload]))
  member('documents', () => ({
    put: (key, data, meta) => call('documents.put', [key, data, meta]),
    get: (key) => call('documents.get', [key]),
    exists: (key) => call('documents.exists', [key]),
    list: (prefix) => call('documents.list', [prefix]),
    delete: (key) => call('documents.delete', [key]),
  }))
  const quiet = (p) => { p.catch(() => {}); return p }
  member('connections', () => ({
    database: (name) => quiet(call('db.open', [name]).then((h) => ({
      query: (sql, params) => call('db.query', [h, sql, params]),
      exec: (sql) => call('db.exec', [h, sql]),
      transaction: () => { throw new Error('transactions are not available on a connection handed to a box') },
    }))),
    http: (name) => quiet(call('http.open', [name]).then((h) => ({
      request: (req) => { const rest = Object.assign({}, req); delete rest.signal; return call('http.request', [h, rest]) },
    }))),
  }))
  if (!job.strict) return ctx
  return new Proxy(ctx, { get: (t, k) => { if (k in t || k === 'then' || typeof k === 'symbol') return t[k]; throw gone(k) } })
}

async function run(mod, job) {
  const def = mod.m.default
  const config = def.config.parse(job.config)
  const input = def.input.safeParse(job.input)
  if (!input.success) return frame({ t: 'fail', error: { badInput: true, message: 'input is not valid: ' + sentence(input, 'input') } })
  let result = await def.run({ input: input.data, config, ctx: context(job) })
  if (job.checked) {
    // the same order as in the server: a wrong exit is reported before a wrong shape, and by the server
    const isPort = !!result && typeof result === 'object' && '$port' in result && 'output' in result
    const exits = def.ports ? (typeof def.ports === 'function' ? def.ports(config) : def.ports) : undefined
    if (!exits || !exits.length || exits.includes(isPort ? result.$port : 'default')) {
      const parsed = def.output.safeParse(isPort ? result.output : result)
      if (!parsed.success) {
        const message = 'The answer did not match the required shape: ' + sentence(parsed, 'answer')
        return frame({ t: 'fail', error: { message, problems: [message] } })
      }
      result = isPort ? { $port: result.$port, output: parsed.data } : parsed.data
    }
  }
  frame({ t: 'done', value: result })
}

async function start(job) {
  try {
    const mod = await import('data:text/javascript;base64,' + Buffer.from(job.bundle).toString('base64'))
    if (job.op === 'describe') return frame({ t: 'done', value: describe(mod) })
    if (job.op === 'check') {
      const source = mod.m.default === undefined ? mod.m : mod.m.default
      const r = source[job.part].safeParse(job.value)
      return frame({ t: 'done', value: r.success ? null : issues(r) })
    }
    await run(mod, job)
  } catch (e) {
    try { fail(e) } catch { fail(new Error('the box failed with something that cannot be sent back')) }
  }
}

let parts = []
process.stdin.on('data', (chunk) => {
  let at
  while ((at = chunk.indexOf(10)) >= 0) {
    parts.push(chunk.subarray(0, at))
    chunk = chunk.subarray(at + 1)
    const msg = JSON.parse(Buffer.concat(parts).toString('utf8'), reviver)
    parts = []
    if (msg.t === 'job') start(msg)
    else answer(msg)
  }
  if (chunk.length) parts.push(chunk)
})
process.stdin.on('end', () => exit(0)) // the server is gone
`
