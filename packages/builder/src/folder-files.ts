import { createHash } from 'node:crypto'
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'

/**
 * Reading a client folder for the Code tab. The list is the only way in: a file is served when its path is, letter for
 * letter, one the list holds. So an absolute path, `..`, another spelling or a hidden file never reaches the disk.
 * Links are left out of the list, and where a file really is gets checked again before it is read.
 */
export interface FolderFile {
  /** Relative to the folder, with forward slashes. */
  path: string
  size: number
  /** When it was last written, in milliseconds. */
  changedAt: number
}

export const MAX_LISTED_FILES = 2000
/** The longest file shown on the page. An editor opens the rest. */
export const MAX_SHOWN_BYTES = 400_000

/** Names that start with a dot hold what programs keep for themselves (`.jiffy`, `.git`, `.env`). */
const hidden = (name: string) => name.startsWith('.') || name === 'node_modules' || name.endsWith('.tmp')

export function listFolder(dir: string): FolderFile[] {
  const out: FolderFile[] = []
  const walk = (at: string, prefix: string) => {
    // a folder can go away between the listing and the look inside
    let entries
    try {
      entries = readdirSync(at, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (out.length >= MAX_LISTED_FILES) return
      if (hidden(e.name) || e.isSymbolicLink()) continue
      const full = join(at, e.name)
      if (e.isDirectory()) walk(full, `${prefix}${e.name}/`)
      else if (e.isFile()) {
        try {
          const s = lstatSync(full)
          out.push({ path: prefix + e.name, size: s.size, changedAt: Math.round(s.mtimeMs) })
        } catch {
          /* deleted meanwhile */
        }
      }
    }
  }
  if (existsSync(dir)) walk(dir, '')
  return out
}

/** The full path of a file of the list, or undefined when the list does not hold it or it really is somewhere else. */
export function folderFile(dir: string, path: string): string | undefined {
  if (!listFolder(dir).some((f) => f.path === path)) return undefined
  const full = join(dir, ...path.split('/'))
  const inside = relative(realpathSync(dir), realpathSync(full))
  // on another drive Windows has no relative path, and gives the whole one
  if (!inside || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) return undefined
  return full
}

/** What a file held when it was read. A save sends it back, so a change made meanwhile in an editor is noticed. */
export const textHash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 32)

export type ShownFile = { path: string; size: number; content: string; hash: string } | { path: string; size: number; notShown: 'large' | 'not text' }

export function readFolderFile(dir: string, path: string): ShownFile | undefined {
  const full = folderFile(dir, path)
  if (!full) return undefined
  const fd = openSync(full, 'r')
  try {
    const { size } = fstatSync(fd)
    if (size > MAX_SHOWN_BYTES) return { path, size, notShown: 'large' }
    const bytes = Buffer.alloc(size)
    const content = bytes.subarray(0, size ? readSync(fd, bytes, 0, size, 0) : 0)
    if (content.includes(0)) return { path, size, notShown: 'not text' }
    const text = content.toString('utf8')
    return { path, size, content: text, hash: textHash(text) }
  } finally {
    closeSync(fd)
  }
}
