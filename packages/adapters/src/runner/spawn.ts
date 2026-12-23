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
  return spawn(file, all, { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'pipe'] })
}

/** Stops a process and everything it started. */
export function killTree(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null) return
  if (process.platform === 'win32') spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  else {
    try {
      child.kill('SIGKILL')
    } catch {
      /* already gone */
    }
  }
}

export interface Captured {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

/** Runs a shell command and collects its output. Used for git and for the repository's test command. */
export function runCapture(command: string, args: string[], o: { cwd: string; env?: Record<string, string | undefined>; timeoutMs?: number; shell?: boolean; input?: string; signal?: AbortSignal }): Promise<Captured> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: o.cwd, env: (o.env ?? process.env) as NodeJS.ProcessEnv, shell: o.shell, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = o.timeoutMs
      ? setTimeout(() => {
          timedOut = true
          killTree(child)
        }, o.timeoutMs)
      : undefined
    const stop = () => killTree(child)
    if (o.signal?.aborted) stop()
    else o.signal?.addEventListener('abort', stop, { once: true })
    child.on('close', () => o.signal?.removeEventListener('abort', stop))
    child.stdout!.on('data', (d) => (stdout += d))
    child.stderr!.on('data', (d) => (stderr += d))
    child.on('error', (e) => {
      if (timer) clearTimeout(timer)
      resolve({ code: null, stdout, stderr: stderr + String(e.message), timedOut })
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut })
    })
    // a program that exits without reading its input closes the pipe; that is not an error here
    child.stdin!.on('error', () => {})
    child.stdin!.end(o.input ?? '')
  })
}
