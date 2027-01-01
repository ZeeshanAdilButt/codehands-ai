import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { findCodex, findExecutable, findVSCodeCodex, runProcess } from '@ap/ai-providers'
import { childEnv } from '@ap/ports'
import { HttpError } from './errors.ts'

/** Opens a folder, an editor or an interactive coding assistant on the owner's desktop. */
export interface Launcher {
  openFolder(root: string): void
  /** Opens the folder in VS Code, and `file` (a full path in it) when one is given. */
  openEditor(root: string, file?: string, env?: NodeJS.ProcessEnv): void
  openClaude(root: string, env?: NodeJS.ProcessEnv): void
  openCodex(root: string, env?: NodeJS.ProcessEnv): Promise<void>
  /** Which of them are installed here, so the page offers only what can work. */
  installed(env?: NodeJS.ProcessEnv): Installed
}
export interface Installed { editor: boolean; claude: boolean; codex: boolean }

const detach = (file: string, args: string[], o: { cwd?: string; verbatim?: boolean; env?: NodeJS.ProcessEnv } = {}) => {
  const child = spawn(file, args, { cwd: o.cwd, env: o.env, detached: true, stdio: 'ignore', windowsVerbatimArguments: o.verbatim })
  child.on('error', () => {})
  child.unref()
}

/** Windows spells some of its variables in more than one way. */
const named = (env: NodeJS.ProcessEnv, name: string) => Object.entries(env).find(([k]) => k.toUpperCase() === name.toUpperCase())?.[1]
/** Programs of Windows are started by their full path: a bare name is looked for in the working folder first. */
const inWindows = (env: NodeJS.ProcessEnv, ...parts: string[]) => {
  const root = named(env, 'SystemRoot')
  return root && isAbsolute(root) ? join(root, ...parts) : undefined
}

/** VS Code itself. On Windows `code` is a batch file, which cannot be started without a shell, so the program next to it is used. */
export function findEditor(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const onPath = findExecutable('code', env)
  if (process.platform !== 'win32') return onPath && isAbsolute(onPath) ? onPath : undefined
  const installs = [named(env, 'LOCALAPPDATA') && join(named(env, 'LOCALAPPDATA')!, 'Programs'), named(env, 'ProgramFiles'), named(env, 'ProgramFiles(x86)')]
  return [
    ...(onPath ? [join(dirname(onPath), '..', 'Code.exe')] : []),
    ...installs.filter((d): d is string => !!d).map((d) => join(d, 'Microsoft VS Code', 'Code.exe')),
  ].find((f) => isAbsolute(f) && existsSync(f))
}

export const systemLauncher: Launcher = {
  async openCodex(root, env = process.env) {
    const exe = findCodex(env)
    if (!exe || !isAbsolute(exe)) throw new HttpError(409, 'Install Codex CLI or the Codex extension for VS Code and sign in. Check Codex CLI in AI settings.')
    // the names every program needs and Codex's own, as the managed build gives it: none of the server's keys
    const given = childEnv(env, [/^OPENAI_/i, /^CODEX_/i])
    const shell = inWindows(given, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    if (process.platform !== 'win32' || !shell) throw new HttpError(409, 'Open a terminal in the project folder and run codex.')
    // Some VS Code bundles lack the background server package. Older CLIs
    // don't understand --no-daemon, so check this executable's own help.
    const bundled = findVSCodeCodex(named(given, 'USERPROFILE'))
    let args = ''
    if (bundled && bundled.toLowerCase() === exe.toLowerCase()) {
      const help = await runProcess(exe, ['--help'], { env: given, timeoutMs: 5_000 })
      if (help.code === 0 && /^\s*--no-daemon(?:\s|$)/m.test(help.stdout)) args = " -ArgumentList '--no-daemon'"
    }
    // Only fixed flags enter the script. Keep both paths in the environment.
    // Start-Process itself succeeds even if the CLI immediately exits with an error.
    const result = await runProcess(shell, ['-NoProfile', '-NonInteractive', '-Command',
      '$p = Start-Process -FilePath $env:CODEHANDS_CLI -WorkingDirectory $env:CODEHANDS_PROJECT -PassThru -ErrorAction Stop' + args +
      '; if ($p.WaitForExit(2000) -and $p.ExitCode) { exit 1 }',
    ], { env: { ...given, CODEHANDS_CLI: exe, CODEHANDS_PROJECT: root }, timeoutMs: 15_000 })
    if (result.code !== 0) throw new HttpError(409, 'Could not open Codex. Check the project folder and test Codex CLI in AI settings.')
  },
  openFolder(root) {
    if (process.platform === 'win32') {
      const explorer = inWindows(process.env, 'explorer.exe')
      if (!explorer) throw new HttpError(409, 'Windows Explorer was not found. Copy the folder path and open it yourself.')
      detach(explorer, [root])
    } else if (process.platform === 'darwin') detach('open', [root])
    else {
      // a server, or a small Linux, has nothing that opens a folder: say so, and do not report that it is opening
      if (!findExecutable('xdg-open')) throw new HttpError(409, 'This computer has no program that opens a folder (xdg-open). Copy the folder path and open it yourself.')
      detach('xdg-open', [root])
    }
  },
  openEditor(root, file, env = process.env) {
    const exe = findEditor(env)
    if (!exe) throw new HttpError(409, 'VS Code was not found on this computer. Install it, or copy the folder path and open it in your own editor.')
    detach(exe, file ? [root, file] : [root], { env: childEnv(env) })
  },
  openClaude(root, env = process.env) {
    if (!findExecutable('claude', env)) throw new HttpError(409, 'The Claude Code CLI (claude) is not installed or not on the PATH. Install it, sign in once in a terminal, then try again.')
    const given = childEnv(env, [/^ANTHROPIC_/i, /^CLAUDE_/i])
    const cmd = inWindows(given, 'System32', 'cmd.exe')
    if (process.platform !== 'win32' || !cmd) throw new HttpError(409, 'Open a terminal in the folder and run: claude')
    // A normal terminal window in the folder, so the CLAUDE.md there is read at start. The folder is the working folder
    // and never part of the command, and a program that lies in it is not run in place of the installed one.
    for (const k of Object.keys(given)) if (k.toUpperCase() === 'COMSPEC') delete given[k]
    detach(cmd, ['/d', '/s', '/c', 'start "Claude Code" "%ComSpec%" /k claude'], { cwd: root, verbatim: true, env: { ...given, ComSpec: cmd, NoDefaultCurrentDirectoryInExePath: '1' } })
  },
  installed(env = process.env) {
    return { editor: !!findEditor(env), claude: !!findExecutable('claude', env), codex: !!findCodex(env) }
  },
}
