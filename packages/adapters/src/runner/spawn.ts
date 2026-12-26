import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, extname, join } from 'node:path'

export interface Exec {
  command: string
  /** Arguments that always come before the ones the runner builds (for example a script path when `command` is node). */
  prefixArgs?: string[]
}

/** Quotes one argument for cmd.exe. Only used for `.cmd` and `.bat` launchers on Windows. */
export function quoteForCmd(arg: string): string {
  if (arg === '') return '""'
  if (!/[\s"&|<>^%()!]/.test(arg)) return arg
  return '"' + arg.replace(/"/g, '""').replace(/%/g, '%%') + '"'
}

/**
 * Finds the real file behind a command name on Windows (`claude` is often `claude.cmd`), so it can be started
 * without going through a shell where it can be started directly. Elsewhere the name is used as is.
 */
export function resolveExecutable(command: string, env: Record<string, string | undefined> = process.env, platform = process.platform): string {
  if (platform !== 'win32') return command
  if (/[\\/]/.test(command) && existsSync(command)) return command
  const exts = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
  const hasExt = extname(command) !== ''
  for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter)) {
    if (!dir) continue
    for (const ext of hasExt ? [''] : exts) {
      const p = join(dir, command + ext)
      if (existsSync(p)) return p
    }
  }
  return command
}

export interface Started {
  child: ChildProcess
}

/** Starts an agent process in `cwd`. A `.cmd` launcher goes through cmd.exe with every argument quoted. */
export function startProcess(exec: Exec, args: string[], o: { cwd: string; env: Record<string, string | undefined> }): ChildProcess {
  const file = resolveExecutable(exec.command, o.env)
  const all = [...(exec.prefixArgs ?? []), ...args]
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(file)) {
    return spawn('cmd.exe', ['/d', '/s', '/c', [quoteForCmd(file), ...all.map(quoteForCmd)].join(' ')], { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, windowsVerbatimArguments: true, stdio: ['pipe', 'pipe', 'pipe'] })
  }
  return track(spawn(file, all, { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'pipe'], detached: GROUPS }))
}

/** On Linux and macOS a program that is to be stopped with everything it started leads a process group of its own. */
const GROUPS = process.platform !== 'win32'
/** The programs started as the leader of a group that are still running. */
const leaders = new Set<ChildProcess>()
let exitHook = false
/**
 * Remembers a program that leads its own group, so that it does not outlive this process (it is no longer in the group of
 * the terminal, so Ctrl+C no longer reaches it).
 */
function track(child: ChildProcess): ChildProcess {
  if (!GROUPS) return child
  leaders.add(child)
  child.once('close', () => leaders.delete(child))
  if (!exitHook) {
    exitHook = true
    process.once('exit', () => leaders.forEach((c) => killTree(c)))
  }
  return child
}

/** Stops a process and everything it started. */
export function killTree(child: ChildProcess): void {
  if (!child.pid) return
  if (process.platform === 'win32') {
    if (child.exitCode === null) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    return
  }
  try {
    // a leader of a group: the whole group, also when the leader itself has gone and what it started has not
    if (leaders.has(child)) process.kill(-child.pid, 'SIGKILL')
    else if (child.exitCode === null) child.kill('SIGKILL')
  } catch {
    /* already gone */
  }
}

/** How long the end of a stopped program is waited for before the caller goes on without it. */
export const AFTER_KILL_MS = 5_000

export interface Captured {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

/** Runs a shell command and collects its output. Used for git and for the repository's test command. */
export function runCapture(command: string, args: string[], o: { cwd: string; env?: Record<string, string | undefined>; timeoutMs?: number; shell?: boolean; input?: string; signal?: AbortSignal; /** Stop everything the command starts, not only the command: for a test command, which starts others. */ tree?: boolean }): Promise<Captured> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: o.cwd, env: (o.env ?? process.env) as NodeJS.ProcessEnv, shell: o.shell, stdio: ['pipe', 'pipe', 'pipe'], detached: GROUPS && !!o.tree })
    if (o.tree) track(child)
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let late: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      killTree(child)
      // a program that will not let go of its output must not hold its caller for ever
      late ??= setTimeout(() => done(null), AFTER_KILL_MS)
    }
    const timer = o.timeoutMs
      ? setTimeout(() => {
          timedOut = true
          stop()
        }, o.timeoutMs)
      : undefined
    let finished = false
    const done = (code: number | null, extra = '') => {
      if (finished) return
      finished = true
      if (timer) clearTimeout(timer)
      clearTimeout(late)
      o.signal?.removeEventListener('abort', stop)
      resolve({ code, stdout, stderr: stderr + extra, timedOut })
    }
    if (o.signal?.aborted) stop()
    else o.signal?.addEventListener('abort', stop, { once: true })
    child.stdout!.on('data', (d) => (stdout += d))
    child.stderr!.on('data', (d) => (stderr += d))
    child.on('error', (e) => done(null, String(e.message)))
    child.on('close', (code) => done(code))
    // a program that exits without reading its input closes the pipe; that is not an error here
    child.stdin!.on('error', () => {})
    child.stdin!.end(o.input ?? '')
  })
}
