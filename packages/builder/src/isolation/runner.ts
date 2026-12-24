import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { tmpdir } from 'node:os'
import { HOST_SOURCE } from './host-source.ts'
import { samplerReady, stopSampler, watchMemory } from './memory.ts'
import { PERMISSION_FLAG } from './preflight.ts'
import { MAX_CALLS, MAX_FRAME, decode, encode } from './protocol.ts'

/**
 * One box, one process, once. The process has no file access, may start no program or thread, gets none of the server's
 * environment, and is killed when its try is over or it holds too much memory. This protects the server, its secrets
 * and its files from a faulty box. It does not block the network and is not a defence against code written to attack.
 */
export interface BoxLimits {
  /** JavaScript heap of one box, in MB. The whole process may hold this and 256 MB more. */
  memoryMb: number
  /** Boxes running at the same time. */
  processes: number
}

export const DEFAULT_LIMITS: BoxLimits = { memoryMb: 256, processes: 8 }

export function limitsFrom(env: NodeJS.ProcessEnv): BoxLimits {
  const number = (v: string | undefined, or: number, least: number) => (Number(v) >= least ? Math.floor(Number(v)) : or)
  return { memoryMb: number(env.AP_BOX_MEMORY_MB, DEFAULT_LIMITS.memoryMb, 32), processes: number(env.AP_BOX_PROCESSES, DEFAULT_LIMITS.processes, 1) }
}

/** An error that is about the process, not something the box's code decided. */
export class BoxFault extends Error {
  readonly boxFault = true
}
const tooMuchMemory = (mb: number) => Object.assign(new BoxFault(`box used more memory than it may (${mb} MB)`), { noRetry: true })

/** Only what a process needs to start. Never a copy of the server's environment. */
export function boxEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const k of ['SystemRoot', 'TZ', 'LANG']) if (env[k] !== undefined) out[k] = env[k]
  if (process.versions.electron) out.ELECTRON_RUN_AS_NODE = '1'
  return out
}

function flags(memoryMb: number): string[] {
  const has = (f: string) => process.allowedNodeEnvironmentFlags.has(f)
  if (!PERMISSION_FLAG) throw new BoxFault(`Node ${process.versions.node} has no permission model, so no box is run`)
  // `--allow-net`: from Node 25 the permission model also closes the network, which a box may use as before
  return [PERMISSION_FLAG, '--no-experimental-sqlite', ...['--disable-sigusr1', '--allow-net'].filter(has), `--max-old-space-size=${memoryMb}`, '--no-warnings']
}

const running = new Set<BoxProcess>()

class BoxProcess {
  private child: ChildProcessWithoutNullStreams
  private inbox: any[] = []
  private wake: (() => void) | undefined
  private dead: unknown
  private errors = ''

  constructor(readonly memoryMb: number) {
    const child = spawn(process.execPath, [...flags(memoryMb), '-e', HOST_SOURCE], { env: boxEnv(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, cwd: tmpdir() })
    this.child = child
    running.add(this)
    let parts: Buffer[] = []
    let size = 0
    child.stdout.on('data', (chunk: Buffer) => {
      let at: number
      while ((at = chunk.indexOf(10)) >= 0) {
        parts.push(chunk.subarray(0, at))
        chunk = chunk.subarray(at + 1)
        if (size + at > MAX_FRAME) return this.kill(new BoxFault('box sent more than 64 MB in one message'))
        const line = Buffer.concat(parts).toString('utf8')
        parts = []
        size = 0
        try {
          this.inbox.push(decode(line))
        } catch {
          return this.kill(new BoxFault('box wrote something that is not a message to its output'))
        }
        this.wake?.()
      }
      if (chunk.length) parts.push(chunk)
      size += chunk.length
      if (size > MAX_FRAME) this.kill(new BoxFault('box sent more than 64 MB in one message'))
    })
    child.stderr.on('data', (d) => (this.errors = (this.errors + d).slice(-65_536)))
    child.stdin.on('error', () => {})
    child.on('error', (e) => this.end(new BoxFault(`the box process could not be started: ${e.message}`)))
    child.on('close', () => {
      const outOfMemory = /heap out of memory|Allocation failed/i.test(this.errors)
      this.end(outOfMemory ? tooMuchMemory(this.memoryMb) : new BoxFault(`the box process ended before it answered${this.errors ? `: ${this.errors.trim().slice(-500)}` : ''}`))
    })
  }

  get alive() {
    return !this.dead
  }
  get pid() {
    return this.child.pid
  }
  /** A process that only waits must not keep the server from stopping. */
  hold(on: boolean) {
    const act = on ? 'ref' : 'unref'
    this.child[act]()
    for (const s of [this.child.stdin, this.child.stdout, this.child.stderr]) (s as unknown as Record<typeof act, () => void>)[act]()
  }

  send(message: unknown) {
    if (!this.dead) this.child.stdin.write(encode(message) + '\n')
  }

  async next(): Promise<any> {
    for (;;) {
      if (this.inbox.length) return this.inbox.shift()
      if (this.dead) throw this.dead
      await new Promise<void>((r) => (this.wake = r))
    }
  }

  private end(why: unknown) {
    this.dead ??= why
    running.delete(this)
    this.wake?.()
  }

  kill(why: unknown = new BoxFault('the box was stopped')) {
    this.inbox = []
    this.child.kill('SIGKILL')
    this.end(why)
  }
}

let spare: BoxProcess | undefined
let busy = 0
const queue: (() => void)[] = []

async function slot(max: number, signal: AbortSignal): Promise<void> {
  while (busy >= max) {
    await new Promise<void>((resolve, reject) => {
      const go = () => {
        signal.removeEventListener('abort', stop)
        resolve()
      }
      const stop = () => {
        queue.splice(queue.indexOf(go), 1)
        reject(signal.reason)
      }
      queue.push(go)
      signal.addEventListener('abort', stop, { once: true })
    })
    signal.throwIfAborted()
  }
  busy++
}
function free() {
  busy--
  queue.shift()?.()
}

function take(memoryMb: number): BoxProcess {
  const warm = spare
  spare = undefined
  if (warm?.alive && warm.memoryMb === memoryMb) {
    warm.hold(true)
    return warm
  }
  warm?.kill()
  return new BoxProcess(memoryMb)
}

/** Starts the next process ahead of time, so a try does not wait for one. It has had no code yet. */
function warmUp(memoryMb: number) {
  if (spare?.alive) return
  spare = new BoxProcess(memoryMb)
  spare.hold(false)
}

/** Ends the waiting process, the running boxes and the memory sampler. Called when the server stops. */
export function closeBoxes(): void {
  spare?.kill()
  spare = undefined
  for (const b of running) b.kill(new BoxFault('the server is stopping'))
  stopSampler()
}
process.on('exit', () => {
  for (const b of running) b.kill()
  stopSampler()
})

export interface Job {
  op: 'describe' | 'check' | 'run'
  bundle: string
  [field: string]: unknown
}

export interface BoxAnswer {
  value?: unknown
  /** What the box failed with, as the host describes it. */
  error?: any
  /** The errors the server's own calls threw, by call number, so the original can be thrown again. */
  thrown: Map<number, unknown>
}

export interface JobOptions {
  signal: AbortSignal
  limits: BoxLimits
  /** Makes one call of the box. Throwing `stop` ends the box and the job with that error. */
  call?: (method: string, args: unknown[]) => Promise<unknown>
  stops?: (error: unknown) => boolean
  /** Called when the job has its turn: a time limit starts here, not while the job waits for a free process. */
  started?: () => void
}

export async function inBox(job: Job, o: JobOptions): Promise<BoxAnswer> {
  o.signal.throwIfAborted()
  await slot(o.limits.processes, o.signal)
  let box: BoxProcess | undefined
  let unwatch = () => {}
  const abort = () => box?.kill(o.signal.reason)
  try {
    o.started?.()
    await samplerReady()
    o.signal.throwIfAborted()
    box = take(o.limits.memoryMb)
    const own = box
    o.signal.addEventListener('abort', abort, { once: true })
    if (own.pid) unwatch = watchMemory(own.pid, (o.limits.memoryMb + 256) * 1024 * 1024, () => own.kill(tooMuchMemory(o.limits.memoryMb)))
    own.send({ t: 'job', ...job })
    const thrown = new Map<number, unknown>()
    let open = 0
    // the calls are started from this loop, the caller's own chain, so what reads the calling context still works
    // (LangGraph's interrupt, which is how a run pauses for a person)
    for (;;) {
      const m = await own.next()
      if (m?.t === 'done') return { value: m.value, thrown }
      if (m?.t === 'fail' && m.error && typeof m.error === 'object') return { error: m.error, thrown }
      if (m?.t !== 'call' || !Number.isInteger(m.id) || !Array.isArray(m.args) || !o.call || ++open > MAX_CALLS) {
        throw new BoxFault('box sent a message the server does not take')
      }
      o.call(String(m.m), m.args).then(
        (value) => {
          open--
          try {
            own.send({ t: 'ret', id: m.id, value })
          } catch (e) {
            own.send({ t: 'err', id: m.id, error: { message: `the answer cannot be sent to the box: ${(e as Error).message}` } })
          }
        },
        (e) => {
          open--
          if (o.stops?.(e)) return own.kill(e)
          thrown.set(m.id, e)
          const x = e as { name?: string; message?: string; code?: string; fatal?: boolean; noRetry?: boolean; problems?: string[] }
          own.send({ t: 'err', id: m.id, error: { name: x?.name, message: String(x?.message ?? e), code: x?.code, fatal: x?.fatal, noRetry: x?.noRetry, problems: x?.problems } })
        },
      )
    }
  } finally {
    o.signal.removeEventListener('abort', abort)
    unwatch()
    box?.kill()
    free()
    if (job.op === 'run' && !o.signal.aborted) warmUp(o.limits.memoryMb)
  }
}
