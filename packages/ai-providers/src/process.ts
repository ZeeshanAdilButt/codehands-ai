import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { delimiter, dirname, extname, join } from 'node:path'

export interface RunResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

/** Finds an executable on PATH, trying the Windows extensions. Returns undefined when it is not installed. */
export function findExecutable(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (name.includes('/') || name.includes('\\')) return existsSync(name) ? name : undefined
  const exts = process.platform === 'win32' ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').concat('') : ['']
  for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter)) {
    if (!dir) continue
    for (const e of exts) {
      for (const ext of [e.toLowerCase(), e]) {
        const f = join(dir, name + ext)
        if (existsSync(f)) return f
      }
    }
  }
  return undefined
}

const quoteForCmd = (a: string) => (/^[\w./:\\=,@+-]+$/.test(a) ? a : `"${a.replace(/"/g, '""')}"`)

const isShim = (file: string) => process.platform === 'win32' && ['.cmd', '.bat'].includes(extname(file).toLowerCase())

/**
 * What an npm `.cmd` shim starts, so it can be started without a shell in between: node with the script, or the program itself.
 * Undefined when the file does not look like a shim npm wrote.
 */
export function behindShim(file: string): { file: string; args: string[] } | undefined {
  if (!isShim(file)) return { file, args: [] }
  try {
    // the shim also names the node beside it, which is not what it is for
    const target = [...readFileSync(file, 'utf8').matchAll(/"%(?:~dp0|dp0%)\\([^"%]+\.(?:[cm]?js|exe))"/gi)].map((m) => m[1]!).find((t) => t.toLowerCase() !== 'node.exe')
    const full = target && join(dirname(file), target)
    if (!full || !existsSync(full)) return undefined
    if (full.toLowerCase().endsWith('.exe')) return { file: full, args: [] }
    const beside = join(dirname(file), 'node.exe')
    const node = existsSync(beside) ? beside : findExecutable('node')
    return node ? { file: node, args: [full] } : undefined
  } catch {
    return undefined
  }
}

/** Programs started with `tree` that are still going: they end with this process, never on their own after it. */
const going = new Set<ChildProcess>()
let watching = false

/** Ends a program and everything it started. */
function killTree(child: ChildProcess, group: boolean, wait = false) {
  if (!child.pid) return
  if (process.platform === 'win32') {
    // the number of a program that has ended may belong to another one by now
    if (child.exitCode !== null) return
    // child.kill() would end only the first process: with a shim that is the shell, and the program goes on
    const args = ['/pid', String(child.pid), '/T', '/F']
    if (wait) spawnSync('taskkill', args, { windowsHide: true, stdio: 'ignore' })
    else spawn('taskkill', args, { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill())
    return
  }
  try {
    if (group) process.kill(-child.pid, 'SIGKILL')
    else child.kill()
  } catch {
    child.kill('SIGKILL')
  }
}

/** How long the end of a killed program is waited for before the caller goes on without it. */
const AFTER_KILL_MS = 5_000

/**
 * Runs a program with the prompt on stdin. Windows .cmd shims need a shell; their arguments here are fixed
 * flags and file paths we made ourselves, and the prompt always goes through stdin, never the command line.
 */
export function runProcess(
  file: string,
  args: string[],
  o: {
    cwd?: string; stdin?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal
    /** Called with each piece of output as it arrives, so progress can show while the program works. */
    onStdout?: (chunk: string) => void
    /** End whatever the program started with it, on Linux and macOS as well, and when this process ends. */
    tree?: boolean
  } = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    if (o.signal?.aborted) return resolve({ code: null, stdout: '', stderr: 'stopped before it started', timedOut: false })
    const shell = isShim(file)
    const group = !!o.tree && process.platform !== 'win32'
    const child = shell
      ? spawn([quoteForCmd(file), ...args.map(quoteForCmd)].join(' '), { cwd: o.cwd, env: o.env, shell: true, windowsHide: true })
      : spawn(file, args, { cwd: o.cwd, env: o.env, windowsHide: true, detached: group })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let late: ReturnType<typeof setTimeout> | undefined
    const finish = (code: number | null) => {
      clearTimeout(timer)
      clearTimeout(late)
      going.delete(child)
      o.signal?.removeEventListener('abort', stop)
      resolve({ code, stdout, stderr, timedOut })
    }
    const stop = () => {
      killTree(child, group)
      // a program that will not go must not hold its caller for ever
      late ??= setTimeout(() => finish(null), AFTER_KILL_MS)
    }
    const timer = o.timeoutMs
      ? setTimeout(() => {
          timedOut = true
          stop()
        }, o.timeoutMs)
      : undefined
    if (o.tree) {
      going.add(child)
      if (!watching) process.once('exit', () => going.forEach((c) => killTree(c, process.platform !== 'win32', true)))
      watching = true
    }
    o.signal?.addEventListener('abort', stop)
    // whole characters: a piece of output can end in the middle of one
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d: string) => {
      stdout += d
      o.onStdout?.(d)
    })
    child.stderr.on('data', (d: string) => (stderr += d))
    child.on('error', (e) => {
      stderr += String(e.message)
      finish(null)
    })
    child.on('close', finish)
    child.stdin.on('error', () => {})
    child.stdin.end(o.stdin ?? '')
  })
}
