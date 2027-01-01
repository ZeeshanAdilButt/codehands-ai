/** The small Node modules, each as far as the server uses it. The Vite plugin points every `node:` name here or to a file beside this one. */
import { Buffer } from './buffer.ts'
import { NEEDS_APP, needsApp, nodeError } from './errors.ts'

// ---- node:events ----
type Listener = (...a: any[]) => void
export class EventEmitter {
  private listeners_ = new Map<string | symbol, Listener[]>()
  on(name: string | symbol, f: Listener): this {
    this.listeners_.set(name, [...(this.listeners_.get(name) ?? []), f])
    return this
  }
  once(name: string | symbol, f: Listener): this {
    const one: Listener = (...a) => (this.off(name, one), f(...a))
    return this.on(name, one)
  }
  off(name: string | symbol, f: Listener): this {
    this.listeners_.set(name, (this.listeners_.get(name) ?? []).filter((x) => x !== f))
    return this
  }
  emit(name: string | symbol, ...a: any[]): boolean {
    const all = this.listeners_.get(name) ?? []
    if (!all.length && name === 'error') throw a[0]
    for (const f of all) f(...a)
    return all.length > 0
  }
  addListener = this.on
  removeListener = this.off
  setMaxListeners = () => this
}

// ---- node:child_process: there is no program to start, which reads like a program that is not installed ----
const none = () => nodeError('ENOENT', NEEDS_APP)
class NoProcess extends EventEmitter {
  pid = undefined
  exitCode = null
  killed = true
  stdin = Object.assign(new EventEmitter(), { write: () => false, end: () => undefined })
  stdout = Object.assign(new EventEmitter(), { setEncoding: () => undefined })
  stderr = Object.assign(new EventEmitter(), { setEncoding: () => undefined })
  kill = () => false
  unref = () => undefined
}
export function spawn(): NoProcess {
  const p = new NoProcess()
  setTimeout(() => {
    try {
      p.emit('error', none())
    } catch {
      /* nobody listens */
    }
    p.emit('close', -1, null)
  })
  return p
}
export function execFile(...a: unknown[]): NoProcess {
  const done = a.find((x) => typeof x === 'function') as Listener | undefined
  setTimeout(() => done?.(none(), '', ''))
  return new NoProcess()
}
export const spawnSync = () => ({ error: none(), status: null, signal: null, stdout: '', stderr: '', output: [] })
export const execFileSync = (): never => {
  throw none()
}

// ---- node:os ----
export const tmpdir = () => '/tmp'
export const homedir = () => '/data'
export const hostname = () => 'browser'
export const freemem = () => 2 ** 31
export const totalmem = () => 2 ** 32
export const EOL = '\n'

// ---- node:util ----
export function isDeepStrictEqual(a: any, b: any): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b || Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false
  if (a instanceof Date) return a.getTime() === b.getTime()
  if (a instanceof RegExp) return String(a) === String(b)
  if (a instanceof Map) return a.size === b.size && [...a].every(([k, v]) => b.has(k) && isDeepStrictEqual(v, b.get(k)))
  if (a instanceof Set) return a.size === b.size && [...a].every((v) => b.has(v))
  if (Array.isArray(a) && a.length !== b.length) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && isDeepStrictEqual(a[k], b[k]))
}
export const inspect = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v))
export const promisify = (f: (...a: any[]) => void) => (...a: any[]) => new Promise((ok, no) => f(...a, (e: unknown, v: unknown) => (e ? no(e) : ok(v))))

// ---- node:url ----
export const fileURLToPath = (u: string | URL) => decodeURIComponent(new URL(u).pathname)
export const pathToFileURL = (p: string) => new URL(`file://${p.split('/').map(encodeURIComponent).join('/')}`)
export const URL = globalThis.URL
export const URLSearchParams = globalThis.URLSearchParams

// ---- node:module ----
const BUILTIN = new Set('assert async_hooks buffer child_process cluster console constants crypto dgram diagnostics_channel dns domain events fs http http2 https inspector module net os path perf_hooks process punycode querystring readline repl stream string_decoder sys timers tls trace_events tty url util v8 vm wasi worker_threads zlib'.split(' '))
export const isBuiltin = (name: string) => name.startsWith('node:') || BUILTIN.has(name.split('/')[0]!)
export const createRequire = () => needsApp

// ---- node:net, node:tls, node:http, node:dns ----
const V4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/
export function isIP(s: string): 0 | 4 | 6 {
  if (V4.test(s)) return 4
  if (!s.includes(':') || !/^[\da-f:.]+(%.+)?$/i.test(s)) return 0
  return globalThis.URL.canParse(`http://[${s.split('%')[0]}]/`) ? 6 : 0
}
/** Blocks nothing, because nothing is left to block: worker/net.ts lets calls go to the AI providers and nowhere else. */
export class BlockList {
  addSubnet(): void {}
  addAddress(): void {}
  check = () => false
}
export const connect = needsApp
export const createServer = needsApp
export const createConnection = needsApp
export const lookup = async (): Promise<never> => needsApp()

export { Buffer }
export default { EventEmitter, spawn, execFile, spawnSync, execFileSync, tmpdir, homedir, hostname, freemem, totalmem, EOL, isDeepStrictEqual, inspect, promisify, fileURLToPath, pathToFileURL, isBuiltin, createRequire, isIP, BlockList, connect, createServer, createConnection, lookup }
