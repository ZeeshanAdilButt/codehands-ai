import { childEnv } from '@ap/ports'
import { findExecutable, runProcess } from '@ap/ai-providers'
import { existsSync } from 'node:fs'
import { isAbsolute, join, normalize } from 'node:path'

/**
 * Git and GitHub for a project folder. Everything here runs the owner's own `git` (and `gh`) and nothing else:
 * the commit is made under the owner's git identity, with the message the owner wrote, and never carries a
 * co-author line. Nothing here pushes unless `gitPush` or `createGithubRepo` is called, and those are only called
 * from a button the owner pressed.
 */
export interface GitEnv {
  /** Environment for the child processes (tests put a fake `gh` on PATH). Defaults to the process environment. */
  env?: NodeJS.ProcessEnv
}

export class GitError extends Error {
  constructor(message: string, readonly detail = '') {
    super(message)
  }
}

export interface Identity {
  name: string
  email: string
}

export interface FileStatus {
  path: string
  /** Two-letter porcelain code, for example ` M`, `??`, `A `. */
  code: string
  state: 'modified' | 'added' | 'deleted' | 'untracked' | 'renamed' | 'other'
}

export interface RepoStatus {
  isRepo: boolean
  branch: string | null
  hasCommits: boolean
  clean: boolean
  files: FileStatus[]
  remote: string | null
  /** Commits not pushed yet, when a remote branch is known. */
  ahead: number | null
}

const NL = String.fromCharCode(10)

/** What git and gh see of the environment: their own settings and sign-ins, and nothing of the server's (hooks run with it). */
const toolEnv = (o: GitEnv) => childEnv(o.env ?? process.env, [/^(GIT|GH|SSH|GPG|GCM)_/i, /^(GITHUB_TOKEN|GNUPGHOME|DISPLAY|WAYLAND_DISPLAY|DBUS_SESSION_BUS_ADDRESS)$/i])

async function git(root: string, args: string[], o: GitEnv & { stdin?: string } = {}) {
  const exe = findExecutable('git', o.env ?? process.env)
  if (!exe) throw new GitError('Git is not installed, or it is not on the PATH. Install Git for Windows and start Code Hands AI again.')
  return runProcess(exe, args, { cwd: root, stdin: o.stdin, env: toolEnv(o), timeoutMs: 60_000 })
}

export const gitInstalled = (o: GitEnv = {}) => !!findExecutable('git', o.env ?? process.env)

/** The owner's own identity from `git config`, or undefined parts when it is not set. Reads the repo's config when `root` is given. */
export async function gitIdentity(root: string | undefined, o: GitEnv = {}): Promise<{ name?: string; email?: string }> {
  const cwd = root && existsSync(root) ? root : process.cwd()
  const get = async (k: string) => {
    const r = await git(cwd, ['config', '--get', k], o)
    const v = r.stdout.trim()
    return r.code === 0 && v ? v : undefined
  }
  const [name, email] = await Promise.all([get('user.name'), get('user.email')])
  return { name, email }
}

const identityArgs = (id?: Identity) => (id ? ['-c', `user.name=${id.name}`, '-c', `user.email=${id.email}`] : [])

export function validIdentity(id: { name?: string; email?: string } | undefined): id is Identity {
  return !!id?.name?.trim() && !!id.email && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(id.email.trim())
}

export async function gitInit(root: string, o: GitEnv = {}) {
  let r = await git(root, ['init', '-b', 'main'], o)
  if (r.code !== 0) {
    // git older than 2.28 has no -b
    r = await git(root, ['init'], o)
    if (r.code === 0) r = await git(root, ['symbolic-ref', 'HEAD', 'refs/heads/main'], o)
  }
  if (r.code !== 0) throw new GitError('git init failed.', r.stderr)
}

export async function isGitRepo(root: string, o: GitEnv = {}): Promise<boolean> {
  if (!existsSync(join(root, '.git'))) return false
  const r = await git(root, ['rev-parse', '--is-inside-work-tree'], o)
  return r.code === 0 && r.stdout.trim() === 'true'
}

function stateOf(code: string): FileStatus['state'] {
  if (code === '??') return 'untracked'
  if (code.includes('R')) return 'renamed'
  if (code.includes('D')) return 'deleted'
  if (code.includes('A')) return 'added'
  if (code.includes('M')) return 'modified'
  return 'other'
}

export async function gitStatus(root: string, o: GitEnv = {}): Promise<RepoStatus> {
  const none: RepoStatus = { isRepo: false, branch: null, hasCommits: false, clean: true, files: [], remote: null, ahead: null }
  if (!existsSync(join(root, '.git'))) return none
  // all at once: they only read, and starting a program is slow on Windows
  const [isRepo, branchR, head, st, rem, aheadR] = await Promise.all([
    isGitRepo(root, o),
    git(root, ['symbolic-ref', '--short', 'HEAD'], o),
    git(root, ['rev-parse', '--verify', '-q', 'HEAD'], o),
    // -z: names are not quoted or escaped; -uall: files inside new folders are listed one by one
    git(root, ['status', '--porcelain=v1', '-z', '-uall'], o),
    git(root, ['remote', 'get-url', 'origin'], o),
    git(root, ['rev-list', '--count', '@{upstream}..HEAD'], o),
  ])
  if (!isRepo) return none
  const branch = branchR.code === 0 ? branchR.stdout.trim() : null
  const hasCommits = head.code === 0
  const parts = st.stdout.split('\0').filter(Boolean)
  const files: FileStatus[] = []
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i].slice(0, 2)
    const path = parts[i].slice(3)
    if (code.includes('R') || code.includes('C')) i++ // the old name follows
    files.push({ path, code, state: stateOf(code) })
  }
  const ahead = rem.code === 0 && hasCommits && aheadR.code === 0 ? Number(aheadR.stdout.trim()) : null
  return { isRepo: true, branch, hasCommits, clean: files.length === 0, files, remote: rem.code === 0 ? rem.stdout.trim() : null, ahead }
}

/** What a commit message may not carry: a co-author line or a tool credit. The owner's rule is that commits are the owner's alone. */
const AI_TRAILER = /^\s*(co-authored-by:.*(claude|anthropic|codex|openai|copilot|gemini|cursor|\bai\b).*|.*generated (with|by) .*(claude|codex|copilot|gemini|\bai\b).*)\s*$/i

export function cleanMessage(raw: string): string {
  const lines = raw.replace(/\r\n/g, NL).split(NL).filter((l) => !AI_TRAILER.test(l))
  return lines.join(NL).replace(/\s+$/, '')
}

/** A path inside the project, written with forward slashes: never absolute, never leaving the folder. */
export function safeRelative(p: string): string {
  const n = normalize(p).replace(/\\/g, '/')
  if (!p || isAbsolute(p) || /^[a-zA-Z]:/.test(p) || n.startsWith('../') || n === '..' || n.split('/').includes('..') || n.startsWith('.git/') || n === '.git') {
    throw new GitError(`That path is not inside the project: ${p}`)
  }
  return n
}

export interface CommitResult {
  sha: string
  files: string[]
  message: string
}

/**
 * Commits exactly the given files and nothing else, even when other files are staged or changed. The identity is the
 * owner's own (from git config, or the one the owner typed into the app). The message is the owner's text.
 */
export async function gitCommit(root: string, o: GitEnv & { files: string[]; message: string; identity?: Identity }): Promise<CommitResult> {
  const message = cleanMessage(o.message)
  if (!message.trim()) throw new GitError('Write a commit message first.')
  const files = [...new Set(o.files.map(safeRelative))]
  if (!files.length) throw new GitError('Choose at least one file to commit.')
  if (!(await isGitRepo(root, o))) throw new GitError('This folder is not a git repository.')
  const st = await gitStatus(root, o)
  const changed = new Set(st.files.map((f) => f.path))
  const missing = files.filter((f) => !changed.has(f))
  if (missing.length) throw new GitError(`These files have no changes to commit: ${missing.join(', ')}`)
  const add = await git(root, ['add', '-A', '--', ...files], o)
  if (add.code !== 0) throw new GitError('git add failed.', add.stderr)
  // `-- paths` makes this commit only those paths, whatever else is staged
  const c = await git(root, [...identityArgs(o.identity), 'commit', '--no-verify', '-F', '-', '--', ...files], { ...o, stdin: message + NL })
  if (c.code !== 0) throw new GitError('git commit failed.', (c.stderr || c.stdout).trim())
  const sha = (await git(root, ['rev-parse', '--short', 'HEAD'], o)).stdout.trim()
  return { sha, files, message }
}

/** Commits everything that is in the working folder: the first commit of a new project. */
export async function gitCommitAll(root: string, o: GitEnv & { message: string; identity?: Identity }): Promise<CommitResult> {
  const message = cleanMessage(o.message)
  const add = await git(root, ['add', '-A'], o)
  if (add.code !== 0) throw new GitError('git add failed.', add.stderr)
  const c = await git(root, [...identityArgs(o.identity), 'commit', '--no-verify', '-F', '-'], { ...o, stdin: message + NL })
  if (c.code !== 0) throw new GitError('git commit failed.', (c.stderr || c.stdout).trim())
  const sha = (await git(root, ['rev-parse', '--short', 'HEAD'], o)).stdout.trim()
  const files = (await git(root, ['show', '--name-only', '--pretty=format:', 'HEAD'], o)).stdout.split(NL).map((l) => l.trim()).filter(Boolean)
  return { sha, files, message }
}

/** Saves the identity in this repository's own config (not the machine's), so later commits do not ask again. */
export async function setRepoIdentity(root: string, id: Identity, o: GitEnv = {}) {
  await git(root, ['config', 'user.name', id.name], o)
  await git(root, ['config', 'user.email', id.email], o)
}

export async function gitLog(root: string, n = 5, o: GitEnv = {}): Promise<{ sha: string; subject: string; author: string; date: string }[]> {
  const r = await git(root, ['log', `-${n}`, '--pretty=format:%h%x1f%s%x1f%an%x1f%aI'], o)
  if (r.code !== 0) return []
  return r.stdout.split(NL).filter(Boolean).map((l) => {
    const [sha, subject, author, date] = l.split('\x1f')
    return { sha, subject, author, date }
  })
}

/** Pushes the current branch to origin. Only called from the owner's separate Push click. */
export async function gitPush(root: string, o: GitEnv = {}): Promise<string> {
  const st = await gitStatus(root, o)
  if (!st.remote) throw new GitError('This project has no remote yet. Create the GitHub repo first.')
  if (!st.branch) throw new GitError('There is no branch to push.')
  const r = await git(root, ['push', '-u', 'origin', st.branch], o)
  if (r.code !== 0) throw new GitError('git push failed.', (r.stderr || r.stdout).trim())
  return (r.stderr || r.stdout).trim()
}

// ---- GitHub through the owner's own `gh` ---------------------------------------------------------------

export interface GithubState {
  installed: boolean
  signedIn: boolean
  /** The account `gh` is signed in as. */
  account?: string
}

async function gh(args: string[], o: GitEnv & { cwd?: string } = {}) {
  const exe = findExecutable('gh', o.env ?? process.env)
  if (!exe) return undefined
  return runProcess(exe, args, { cwd: o.cwd, env: toolEnv(o), timeoutMs: 120_000 })
}

export async function githubState(o: GitEnv = {}): Promise<GithubState> {
  const r = await gh(['api', 'user', '--jq', '.login'], o)
  if (!r) return { installed: false, signedIn: false }
  const login = r.stdout.trim()
  return r.code === 0 && login ? { installed: true, signedIn: true, account: login } : { installed: true, signedIn: false }
}

export const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/

export interface RepoPlan {
  account: string
  name: string
  visibility: 'private' | 'public'
  /** `account/name`, as GitHub will show it. */
  full: string
}

/** What the confirm dialog shows, and what the server checks the owner's click against. */
export async function planGithubRepo(o: GitEnv & { name: string; visibility?: 'private' | 'public' }): Promise<RepoPlan> {
  const s = await githubState(o)
  if (!s.installed) throw new GitError('The GitHub CLI (gh) is not installed. Install it from cli.github.com, run "gh auth login", then try again.')
  if (!s.signedIn || !s.account) throw new GitError('The GitHub CLI is not signed in. Run "gh auth login" in a terminal, then try again.')
  if (!REPO_NAME.test(o.name) || o.name === '.' || o.name === '..') throw new GitError('A repository name may have letters, digits, dots, dashes and underscores only.')
  return { account: s.account, name: o.name, visibility: o.visibility ?? 'private', full: `${s.account}/${o.name}` }
}

/** Creates the repo and pushes. Call only after the owner confirmed `plan` in the dialog. */
export async function createGithubRepo(root: string, plan: RepoPlan, o: GitEnv = {}): Promise<{ url: string }> {
  const st = await gitStatus(root, o)
  if (!st.hasCommits) throw new GitError('Commit something first: a repository with no commits cannot be pushed.')
  if (st.remote) throw new GitError('This project already has a remote: ' + st.remote)
  const r = await gh(['repo', 'create', plan.full, plan.visibility === 'private' ? '--private' : '--public', '--source', '.', '--remote', 'origin', '--push'], { ...o, cwd: root })
  if (!r) throw new GitError('The GitHub CLI (gh) is not installed.')
  if (r.code !== 0) throw new GitError('gh could not create the repository.', (r.stderr || r.stdout).trim())
  const url = (r.stdout.match(/https:\/\/github\.com\/\S+/)?.[0] ?? `https://github.com/${plan.full}`).trim()
  return { url }
}
