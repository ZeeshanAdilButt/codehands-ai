import { spawn } from 'node:child_process'
import { findExecutable } from '@ap/ai-providers'
import { HttpError } from './errors.ts'

/** Opens things on the owner's machine: the project folder in Explorer, and a terminal running Claude Code in the project. Replaced by a stand-in in tests. */
export interface Launcher {
  openFolder(root: string): void
  openClaude(root: string, env?: NodeJS.ProcessEnv): void
}

const detach = (file: string, args: string[], o: { cwd?: string; verbatim?: boolean } = {}) => {
  const child = spawn(file, args, { cwd: o.cwd, detached: true, stdio: 'ignore', windowsVerbatimArguments: o.verbatim })
  child.on('error', () => {})
  child.unref()
}

export const systemLauncher: Launcher = {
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
