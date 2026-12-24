import { spawn } from 'node:child_process'
import { isAbsolute, join } from 'node:path'
import { findCodex, findExecutable, runProcess } from '@ap/ai-providers'
import { childEnv } from '@ap/ports'
import { HttpError } from './errors.ts'

/** Opens the project folder or an interactive coding assistant on the owner's desktop. */
export interface Launcher {
  openFolder(root: string): void
  openClaude(root: string, env?: NodeJS.ProcessEnv): void
  openCodex(root: string, env?: NodeJS.ProcessEnv): Promise<void>
}

const detach = (file: string, args: string[], o: { cwd?: string; verbatim?: boolean; env?: NodeJS.ProcessEnv } = {}) => {
  const child = spawn(file, args, { cwd: o.cwd, env: o.env, detached: true, stdio: 'ignore', windowsVerbatimArguments: o.verbatim })
  child.on('error', () => {})
  child.unref()
}

export const systemLauncher: Launcher = {
  async openCodex(root, env = process.env) {
    const exe = findCodex(env)
    if (!exe || !isAbsolute(exe)) throw new HttpError(409, 'Install Codex CLI or the Codex extension for VS Code and sign in. Check Codex CLI in AI settings.')
    // the names every program needs and Codex's own, as the managed build gives it: none of the server's keys
    const given = childEnv(env, [/^OPENAI_/i, /^CODEX_/i])
    const windows = Object.entries(given).find(([k]) => k.toUpperCase() === 'SYSTEMROOT')?.[1]
    if (process.platform !== 'win32' || !windows) throw new HttpError(409, 'Open a terminal in the project folder and run codex.')
    const shell = join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    // both paths stay out of the script
    const result = await runProcess(shell, ['-NoProfile', '-NonInteractive', '-Command',
      'Start-Process -FilePath $env:CODEHANDS_CLI -WorkingDirectory $env:CODEHANDS_PROJECT -ErrorAction Stop',
    ], { env: { ...given, CODEHANDS_CLI: exe, CODEHANDS_PROJECT: root }, timeoutMs: 15_000 })
    if (result.code !== 0) throw new HttpError(409, 'Could not open Codex. Check the project folder and test Codex CLI in AI settings.')
  },
  openFolder(root) {
    if (process.platform === 'win32') detach('explorer.exe', [root])
    else if (process.platform === 'darwin') detach('open', [root])
    else detach('xdg-open', [root])
  },
  openClaude(root, env = process.env) {
    if (!findExecutable('claude', env)) throw new HttpError(409, 'The Claude Code CLI (claude) is not installed or not on the PATH. Install it, sign in once in a terminal, then try again.')
    // a normal terminal window in the project folder, so the CLAUDE.md there is read at start
    if (process.platform === 'win32') detach('cmd.exe', ['/d', '/s', '/c', `start "Claude Code" /D "${root}" cmd /k claude`], { verbatim: true, env: childEnv(env, [/^ANTHROPIC_/i, /^CLAUDE_/i]) })
    else throw new HttpError(409, 'Open a terminal in the folder and run: claude')
  },
}
