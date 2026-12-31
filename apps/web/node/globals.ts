import { Buffer } from './buffer.ts'

/** What Node gives every file without an import. Has to be loaded before any code of the server. */
const g = globalThis as any
g.Buffer = Buffer
g.global = globalThis
g.process = {
  env: {},
  platform: 'linux',
  arch: 'wasm32',
  pid: 1,
  // no `node` in here: libraries that find it would reach for a real file system
  versions: {},
  version: '',
  argv: [],
  execArgv: [],
  execPath: '',
  allowedNodeEnvironmentFlags: new Set<string>(),
  cwd: () => '/repo',
  on: () => g.process,
  once: () => g.process,
  off: () => g.process,
  emit: () => false,
  nextTick: (f: (...a: unknown[]) => void, ...a: unknown[]) => queueMicrotask(() => f(...a)),
  uptime: () => performance.now() / 1000,
  memoryUsage: () => ({ rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 }),
  stdout: { write: () => true },
  stderr: { write: () => true },
}
g.setImmediate ??= (f: (...a: unknown[]) => void, ...a: unknown[]) => setTimeout(f, 0, ...a)
g.clearImmediate ??= (t: number) => clearTimeout(t)

// Node's timers are objects that can be told not to hold the program open. In a browser they are numbers and hold nothing.
for (const name of ['ref', 'unref']) {
  if (!(name in Number.prototype)) Object.defineProperty(Number.prototype, name, { value(this: number) { return Number(this) }, configurable: true })
}
