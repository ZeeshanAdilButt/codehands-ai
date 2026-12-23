import { spawn } from 'node:child_process'
import { isAbsolute, join } from 'node:path'
import { findCodex, findExecutable, runProcess } from '@ap/ai-providers'
import { HttpError } from './errors.ts'

/** Opens the project folder or an interactive coding assistant on the owner's desktop. */
export interface Launcher {
  openFolder(root: string): void
  openClaude(root: string, env?: NodeJS.ProcessEnv): void
  openCodex(root: string, env?: NodeJS.ProcessEnv): Promise<void>
}

const detach = (file: string, args: string[], o: { cwd?: string; verbatim?: boolean } = {}) => {
  const child = spawn(file, args, { cwd: o.cwd, detached: true, stdio: 'ignore', windowsVerbatimArguments: o.verbatim })
  child.on('error', () => {})
  child.unref()
}

export const systemLauncher: Launcher = {
  async openCodex(root, env = process.env) {
    const exe = findCodex(env)
    if (!exe || !isAbsolute(exe)) throw new HttpError(409, 'Install Codex CLI or the Codex extension for VS Code and sign in. Check Codex CLI in AI settings.')
    if (process.platform !== 'win32' || !env.SystemRoot) throw new HttpError(409, 'Open a terminal in the project folder and run codex.')
    // Keep both paths out of the script. Pass only Windows and login settings to the new terminal.
    const childEnv: NodeJS.ProcessEnv = { CODEHANDS_CLI: exe, CODEHANDS_PROJECT: root }
    for (const key of ['SystemRoot', 'ComSpec', 'PATH', 'PATHEXT', 'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'CODEX_HOME']) {
      if (env[key]) childEnv[key] = env[key]
    }
    const shell = join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const result = await runProcess(shell, ['-NoProfile', '-NonInteractive', '-Command',
      'Start-Process -FilePath $env:CODEHANDS_CLI -WorkingDirectory $env:CODEHANDS_PROJECT -ErrorAction Stop',
    ], { env: childEnv, timeoutMs: 15_000 })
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
    if (process.platform === 'win32') detach('cmd.exe', ['/d', '/s', '/c', `start "Claude Code" /D "${root}" cmd /k claude`], { verbatim: true })
    else throw new HttpError(409, 'Open a terminal in the folder and run: claude')
  },
}
