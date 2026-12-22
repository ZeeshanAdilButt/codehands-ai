import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { findExecutable } from '@ap/ai-providers'

/**
 * Test stand-ins for programs that live outside the repository (git, gh, claude), written so the same tests
 * pass on Windows and on the Linux CI runner.
 */

/**
 * A folder that holds git and nothing else, to use as PATH. On Windows git's own folder already has only git.
 * On Linux git sits in /usr/bin next to everything else (the runner has a real gh there), so a folder with
 * one link to git is made instead.
 */
export function gitOnlyDir(into: string): string {
  const git = findExecutable('git')
  if (!git) throw new Error('git is not on the PATH of the test process')
  if (process.platform === 'win32') return dirname(git)
  const dir = join(into, 'git-only-bin')
  mkdirSync(dir, { recursive: true })
  symlinkSync(git, join(dir, 'git'))
  return dir
}

/** Puts `dir` in front of an existing PATH value, with this platform's separator. */
export const prependPath = (dir: string, path: string | undefined) => (path ? `${dir}${delimiter}${path}` : dir)

/**
 * Writes a stand-in `gh` into `bin` that records every call in `log`. `gh api ...` prints the account name and
 * `gh repo ...` prints the repository URL (after running `afterRepo`, a shell line such as a `git remote add`);
 * anything else fails. A .cmd file on Windows, an executable shell script elsewhere.
 */
export function writeStandInGh(bin: string, log: string, o: { account: string; url: string; afterRepo?: string }): void {
  mkdirSync(bin, { recursive: true })
  if (process.platform === 'win32') {
    const after = o.afterRepo ? `${o.afterRepo}& ` : ''
    writeFileSync(join(bin, 'gh.cmd'), `@echo off\r\necho %* >> "${log}"\r\nif "%1"=="api" (echo ${o.account}& exit /b 0)\r\nif "%1"=="repo" (${after}echo ${o.url}& exit /b 0)\r\nexit /b 1\r\n`)
    return
  }
  const file = join(bin, 'gh')
  writeFileSync(file, `#!/bin/sh\necho "$*" >> '${log}'\ncase "$1" in\n  api) echo ${o.account}; exit 0 ;;\n  repo) ${o.afterRepo ?? ':'}; echo ${o.url}; exit 0 ;;\nesac\nexit 1\n`)
  chmodSync(file, 0o755)
}
