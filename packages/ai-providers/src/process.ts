import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, extname, join } from 'node:path'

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

/**
 * Runs a program with the prompt on stdin. Windows .cmd shims need a shell; their arguments here are fixed
 * flags and file paths we made ourselves, and the prompt always goes through stdin, never the command line.
 */
export function runProcess(
  file: string,
  args: string[],
  o: { cwd?: string; stdin?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal; /** Called with each piece of output as it arrives, so progress can show while the program works. */ onStdout?: (chunk: string) => void } = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    const shell = process.platform === 'win32' && ['.cmd', '.bat'].includes(extname(file).toLowerCase())
    const child = shell
      ? spawn([quoteForCmd(file), ...args.map(quoteForCmd)].join(' '), { cwd: o.cwd, env: o.env, shell: true, windowsHide: true })
      : spawn(file, args, { cwd: o.cwd, env: o.env, windowsHide: true })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = o.timeoutMs
      ? setTimeout(() => {
          timedOut = true
          child.kill()
        }, o.timeoutMs)
      : undefined
    const onAbort = () => child.kill()
    o.signal?.addEventListener('abort', onAbort)
    child.stdout.on('data', (d) => {
      stdout += d
      o.onStdout?.(String(d))
    })
    child.stderr.on('data', (d) => (stderr += d))
    child.on('error', (e) => {
      if (timer) clearTimeout(timer)
      resolve({ code: null, stdout, stderr: stderr + String(e.message), timedOut })
    })
    child.on('close', (code) => {
      if (timer) clearTimeout(timer)
      o.signal?.removeEventListener('abort', onAbort)
      resolve({ code, stdout, stderr, timedOut })
    })
    child.stdin.on('error', () => {})
    child.stdin.end(o.stdin ?? '')
  })
}
