import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { projectSlug, readProject } from './scaffold.ts'

export interface RecentProject {
  root: string
  name: string
  lastOpened: string
}

interface Stored {
  recent: RecentProject[]
  /** The project that was open when the app was last closed. */
  current?: string
}

/** A short stable key for a project folder: run data, interviews and build copies are kept under it in the app's data folder. */
export function projectKey(root: string): string {
  const abs = resolve(root)
  const norm = process.platform === 'win32' ? abs.toLowerCase() : abs
  const base = projectSlug(readProject(abs)?.name ?? abs.split(/[\/]/).pop() ?? 'project') || 'project'
  return `${base.slice(0, 30)}-${createHash('sha1').update(norm).digest('hex').slice(0, 8)}`
}

/** The list of recent projects, kept in the app's data folder (never inside a project). */
export class ProjectRegistry {
  constructor(private file: string) {}

  private read(): Stored {
    try {
      const s = JSON.parse(readFileSync(this.file, 'utf8')) as Stored
      return { recent: Array.isArray(s.recent) ? s.recent : [], current: s.current }
    } catch {
      return { recent: [] }
    }
  }
  private write(s: Stored) {
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(this.file + '.tmp', JSON.stringify(s, null, 2) + '\n')
    renameSync(this.file + '.tmp', this.file)
  }

  /** Recent projects whose folder still exists, newest first. */
  recent(): RecentProject[] {
    return this.read().recent.filter((p) => existsSync(p.root)).sort((a, b) => b.lastOpened.localeCompare(a.lastOpened))
  }
  current(): string | undefined {
    const c = this.read().current
    return c && existsSync(c) ? c : undefined
  }
  remember(root: string, name: string, now = new Date()) {
    const s = this.read()
    const abs = resolve(root)
    s.recent = [{ root: abs, name, lastOpened: now.toISOString() }, ...s.recent.filter((p) => resolve(p.root).toLowerCase() !== abs.toLowerCase())].slice(0, 20)
    s.current = abs
    this.write(s)
  }
  forget(root: string) {
    const s = this.read()
    const abs = resolve(root).toLowerCase()
    s.recent = s.recent.filter((p) => resolve(p.root).toLowerCase() !== abs)
    if (s.current && resolve(s.current).toLowerCase() === abs) s.current = undefined
    this.write(s)
  }
  clearCurrent() {
    const s = this.read()
    s.current = undefined
    this.write(s)
  }
}
