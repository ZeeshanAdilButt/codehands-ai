import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { childEnv } from '@ap/ports'
import { readFileSync, writeFileSync } from 'node:fs'
import { freemem } from 'node:os'

/**
 * Watches how much memory a box process really holds. `--max-old-space-size` limits the JavaScript heap only: buffers
 * are outside it. The watch samples, so a very fast allocation can pass the limit for a moment before it is seen.
 */

const EVERY_MS = 100
const LOW_FREE = 200 * 1024 * 1024
/** Windows has no file to read this from: one PowerShell is asked, started on first use and ended when idle. */
let shell: ChildProcessWithoutNullStreams | undefined
let shellReady: Promise<void> | undefined
let idle: NodeJS.Timeout | undefined
const answers = new Map<number, (bytes: number) => void>()

function startShell(): Promise<void> {
  if (shellReady) return shellReady
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: childEnv(process.env, ['PSModulePath']) })
  shell = child
  let text = ''
  shellReady = new Promise<void>((resolve) => {
    const gone = () => {
      if (shell === child) shell = shellReady = undefined
      resolve()
    }
    child.on('error', gone)
    child.on('exit', gone)
    child.stdin.on('error', () => {})
    child.stderr.resume()
    child.stdout.on('data', (d) => {
      text += d
      for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n')) {
        const [pid, bytes] = text.slice(0, at).trim().split(' ')
        text = text.slice(at + 1)
        if (pid === 'ready') resolve()
        else answers.get(Number(pid))?.(Number(bytes))
      }
    })
    child.stdin.write("'ready'\n")
    setTimeout(resolve, 10_000).unref()
  })
  return shellReady
}

/** The server does not wait for the sampler to end before it can stop. */
function letGo(child: ChildProcessWithoutNullStreams) {
  child.unref()
  for (const s of [child.stdin, child.stdout, child.stderr]) (s as unknown as { unref(): void }).unref()
}

export function stopSampler() {
  clearTimeout(idle)
  shell?.kill('SIGKILL')
  shell = shellReady = undefined
}

/** Waits until a box can be watched from its first moment. */
export async function samplerReady(): Promise<void> {
  if (process.platform !== 'win32') return
  clearTimeout(idle)
  await startShell()
}

function sample(pid: number): void {
  if (process.platform === 'win32') {
    shell?.stdin.write(`try { "${pid} $((Get-Process -Id ${pid} -ErrorAction Stop).PrivateMemorySize64)" } catch {}\n`)
    return
  }
  const got = (kb: number) => answers.get(pid)?.(kb * 1024)
  if (process.platform === 'linux') {
    try {
      const m = /^VmRSS:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))
      if (m) got(Number(m[1]))
    } catch {
      /* it has ended */
    }
  } else execFile('ps', ['-o', 'rss=', '-p', String(pid)], { env: childEnv() }, (e, out) => void (!e && got(Number(out))))
}

/** Calls `over` once when the process holds more than `limit` bytes. Returns how to stop watching. */
export function watchMemory(pid: number, limit: number, over: () => void): () => void {
  // in a full container the kernel then picks the box first, not the server
  if (process.platform === 'linux') try { writeFileSync(`/proc/${pid}/oom_score_adj`, '1000') } catch { /* not allowed here */ }
  clearTimeout(idle)
  if (process.platform === 'win32' && shell) {
    shell.ref()
    for (const s of [shell.stdin, shell.stdout, shell.stderr]) (s as unknown as { ref(): void }).ref()
  }
  let last = Date.now()
  answers.set(pid, (bytes) => {
    last = Date.now()
    if (bytes > limit) over()
  })
  const timer = setInterval(() => {
    // nothing can be measured and the machine is nearly out of memory: do not wait to find out which process it is
    if (Date.now() - last > 1000 && freemem() < LOW_FREE) over()
    sample(pid)
  }, EVERY_MS)
  timer.unref()
  return () => {
    clearInterval(timer)
    answers.delete(pid)
    if (answers.size || !shell) return
    const child = shell
    letGo(child)
    idle = setTimeout(stopSampler, 60_000)
    idle.unref()
  }
}
