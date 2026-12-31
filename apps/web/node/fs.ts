import { Buffer } from './buffer.ts'
import { nodeError } from './errors.ts'
import { basename, dirname, join, resolve } from './path.ts'

/**
 * `node:fs` in memory. The server reads and writes its small files (client folders, settings, keys) at once and waits
 * for no one, and a browser has no such storage. So the files live here, and every change under `/data` is handed to a
 * `Keeper`, which writes it to the browser's database a moment later (see worker/keep-files.ts).
 */
interface Entry {
  /** Undefined for a folder. */
  data?: Uint8Array
  time: number
  mode: number
}

export interface Keeper {
  changed(path: string, data: Uint8Array | 'folder' | undefined): void
}

const entries = new Map<string, Entry>([['/', { time: Date.now(), mode: 0o755 }]])
/** The folder of the shipped files. Nothing may write to it, as in an installed program. */
export const REPO = '/repo'
export const DATA = '/data'
let keeper: Keeper | undefined
export const keepWith = (k: Keeper | undefined) => void (keeper = k)

/** A lock or a half written file means something only to the page that made it. */
const passing = (p: string) => /\.(lock|tmp|pid)$/.test(p)
const kept = (p: string) => p.startsWith(`${DATA}/`) && !passing(p)
const tell = (p: string) => {
  if (!keeper || !kept(p)) return
  const e = entries.get(p)
  keeper.changed(p, e ? (e.data ?? 'folder') : undefined)
}

/** Puts files in place without telling the keeper: the shipped ones, and the ones it kept from the last visit. */
export function load(files: Iterable<[path: string, data: Uint8Array | 'folder']>): void {
  for (const [path, data] of files) {
    for (let d = dirname(path); !entries.has(d); d = dirname(d)) entries.set(d, { time: Date.now(), mode: 0o755 })
    entries.set(path, { data: data === 'folder' ? undefined : data, time: Date.now(), mode: 0o644 })
  }
}

type PathLike = string | URL
const at = (p: PathLike) => resolve(typeof p === 'string' ? p : decodeURIComponent(p.pathname))
const missing = (what: string, p: string) => nodeError('ENOENT', `no such file or directory, ${what} '${p}'`)
const get = (what: string, p: string): Entry => {
  const e = entries.get(p)
  if (!e) throw missing(what, p)
  return e
}
const mayWrite = (what: string, p: string) => {
  if (p === REPO || p.startsWith(`${REPO}/`)) throw nodeError('EROFS', `read-only file system, ${what} '${p}'`)
}
const under = (p: string) => {
  const root = p === '/' ? '/' : `${p}/`
  return [...entries.keys()].filter((k) => k !== p && k.startsWith(root))
}
const parentIsFolder = (what: string, p: string) => {
  if (get(what, dirname(p)).data) throw nodeError('ENOTDIR', `not a directory, ${what} '${p}'`)
}

type Encoding = BufferEncoding | null | undefined
const encodingOf = (o: { encoding?: Encoding } | Encoding): Encoding => (typeof o === 'string' ? o : o?.encoding)

export const existsSync = (p: PathLike) => {
  try {
    return entries.has(at(p))
  } catch {
    return false
  }
}

export function readFileSync(p: PathLike, o?: { encoding?: Encoding } | Encoding): any {
  const path = at(p)
  const e = get('open', path)
  if (!e.data) throw nodeError('EISDIR', 'illegal operation on a directory, read')
  const copy = Buffer.from(e.data)
  const enc = encodingOf(o)
  return enc ? copy.toString(enc) : copy
}

const bytesOf = (data: string | Uint8Array, enc: Encoding): Uint8Array => (typeof data === 'string' ? Buffer.from(data, enc ?? 'utf8') : Uint8Array.from(data))

export function writeFileSync(p: PathLike, data: string | Uint8Array, o?: { encoding?: Encoding; flag?: string; mode?: number } | Encoding): void {
  const path = at(p)
  mayWrite('open', path)
  parentIsFolder('open', path)
  const was = entries.get(path)
  const flag = typeof o === 'object' && o ? o.flag : undefined
  if (was && flag?.includes('x')) throw nodeError('EEXIST', `file already exists, open '${path}'`)
  if (was && !was.data) throw nodeError('EISDIR', `illegal operation on a directory, open '${path}'`)
  let bytes = bytesOf(data, encodingOf(o))
  if (flag?.startsWith('a') && was?.data) bytes = Buffer.concat([was.data, bytes])
  entries.set(path, { data: bytes, time: Date.now(), mode: was?.mode ?? (typeof o === 'object' ? o?.mode : undefined) ?? 0o644 })
  tell(path)
}
export const appendFileSync = (p: PathLike, data: string | Uint8Array) => writeFileSync(p, data, { flag: 'a' })

export function mkdirSync(p: PathLike, o?: { recursive?: boolean; mode?: number } | number): string | undefined {
  const path = at(p)
  const recursive = typeof o === 'object' && !!o.recursive
  const e = entries.get(path)
  if (e) {
    if (recursive && !e.data) return undefined
    throw nodeError('EEXIST', `file already exists, mkdir '${path}'`)
  }
  mayWrite('mkdir', path)
  let first: string | undefined
  if (recursive && !entries.has(dirname(path))) first = mkdirSync(dirname(path), o)
  parentIsFolder('mkdir', path)
  entries.set(path, { time: Date.now(), mode: 0o755 })
  tell(path)
  return first ?? path
}

let made = 0
export function mkdtempSync(prefix: string): string {
  const path = `${prefix}${Date.now().toString(36)}${(made++).toString(36)}`
  mkdirSync(path, { recursive: true })
  return path
}

export function rmSync(p: PathLike, o: { recursive?: boolean; force?: boolean } = {}): void {
  const path = at(p)
  const e = entries.get(path)
  if (!e) {
    if (o.force) return
    throw missing('rm', path)
  }
  mayWrite('rm', path)
  if (!e.data && !o.recursive) throw nodeError('ERR_FS_EISDIR', `Path is a directory: rm returned EISDIR (is a directory) ${path}`)
  for (const k of [...(e.data ? [] : under(path)), path]) {
    entries.delete(k)
    tell(k)
  }
}
export const unlinkSync = (p: PathLike) => rmSync(p)
export function rmdirSync(p: PathLike): void {
  if (under(at(p)).length) throw nodeError('ENOTEMPTY', `directory not empty, rmdir '${at(p)}'`)
  rmSync(p, { recursive: true })
}

export function renameSync(a: PathLike, b: PathLike): void {
  const [from, to] = [at(a), at(b)]
  const e = get('rename', from)
  mayWrite('rename', from)
  mayWrite('rename', to)
  parentIsFolder('rename', to)
  if (from === to) return
  if (to.startsWith(`${from}/`)) throw nodeError('EINVAL', `invalid argument, rename '${from}' -> '${to}'`)
  const there = entries.get(to)
  if (there && !there.data && (e.data || under(to).length)) throw nodeError(e.data ? 'EISDIR' : 'ENOTEMPTY', `cannot replace the folder, rename '${from}' -> '${to}'`)
  for (const k of [from, ...(e.data ? [] : under(from))]) {
    const moved = to + k.slice(from.length)
    entries.set(moved, entries.get(k)!)
    entries.delete(k)
    tell(k)
    tell(moved)
  }
}

export function cpSync(a: PathLike, b: PathLike, o: { recursive?: boolean; filter?: (from: string, to: string) => boolean; force?: boolean; errorOnExist?: boolean } = {}): void {
  const [from, to] = [at(a), at(b)]
  const e = get('cp', from)
  if (o.filter && !o.filter(from, to)) return
  if (e.data) {
    if (entries.has(to) && o.force === false) {
      if (o.errorOnExist) throw nodeError('ERR_FS_CP_EEXIST', `Target already exists: ${to}`)
      return
    }
    mkdirSync(dirname(to), { recursive: true })
    writeFileSync(to, e.data)
    return
  }
  if (!o.recursive) throw nodeError('ERR_FS_EISDIR', `Recursive option not enabled, cannot copy a directory: ${from}`)
  mkdirSync(to, { recursive: true })
  for (const name of readdirSync(from) as string[]) cpSync(join(from, name), join(to, name), o)
}
export const copyFileSync = (a: PathLike, b: PathLike) => writeFileSync(b, readFileSync(a))

class Stats {
  readonly size: number
  readonly mtimeMs: number
  readonly mtime: Date
  readonly birthtimeMs: number
  readonly ctimeMs: number
  readonly nlink = 1
  constructor(private e: Entry, readonly mode = e.mode) {
    this.size = e.data?.length ?? 0
    this.mtimeMs = this.birthtimeMs = this.ctimeMs = e.time
    this.mtime = new Date(e.time)
  }
  isFile = () => !!this.e.data
  isDirectory = () => !this.e.data
  isSymbolicLink = () => false
}
export function statSync(p: PathLike, o: { throwIfNoEntry?: boolean } = {}): any {
  const path = at(p)
  if (!entries.has(path) && o.throwIfNoEntry === false) return undefined
  return new Stats(get('stat', path))
}
export const lstatSync = statSync

export function readdirSync(p: PathLike, o?: { withFileTypes?: boolean; recursive?: boolean } | Encoding): any[] {
  const path = at(p)
  if (get('scandir', path).data) throw nodeError('ENOTDIR', `not a directory, scandir '${path}'`)
  const root = path === '/' ? '/' : `${path}/`
  const opt = typeof o === 'object' && o ? o : {}
  const names = under(path).map((k) => k.slice(root.length)).filter((n) => opt.recursive || !n.includes('/')).sort()
  if (!opt.withFileTypes) return names
  return names.map((n) => {
    const full = root + n
    const s = new Stats(entries.get(full)!)
    return { name: basename(n), parentPath: dirname(full), path: dirname(full), isFile: s.isFile, isDirectory: s.isDirectory, isSymbolicLink: s.isSymbolicLink }
  })
}

const real = (p: PathLike) => {
  const path = at(p)
  get('realpath', path)
  return path
}
export const realpathSync = Object.assign(real, { native: real })
export function accessSync(p: PathLike): void {
  get('access', at(p))
}
export const chmodSync = (p: PathLike) => accessSync(p)

const handles = new Map<number, string>()
let next = 10
export function openSync(p: PathLike, flags = 'r'): number {
  const path = at(p)
  if (/[wa]/.test(flags)) writeFileSync(path, flags.startsWith('a') && entries.has(path) ? (entries.get(path)!.data ?? '') : '', { flag: flags.includes('x') ? 'wx' : 'w' })
  else get('open', path)
  handles.set(++next, path)
  return next
}
const handle = (fd: number) => {
  const p = handles.get(fd)
  if (!p) throw nodeError('EBADF', 'bad file descriptor')
  return p
}
export const closeSync = (fd: number) => void (handle(fd), handles.delete(fd))
export const fstatSync = (fd: number) => statSync(handle(fd))
export function readSync(fd: number, into: Uint8Array, offset = 0, length = into.length - offset, position: number | null = 0): number {
  const part = (get('read', handle(fd)).data ?? new Uint8Array()).subarray(position ?? 0, (position ?? 0) + length)
  into.set(part, offset)
  return part.length
}

const later = <A extends unknown[], R>(f: (...a: A) => R) => async (...a: A): Promise<R> => f(...a)
export const promises = {
  readFile: later(readFileSync),
  writeFile: later(writeFileSync),
  appendFile: later(appendFileSync),
  mkdir: later(mkdirSync),
  mkdtemp: later(mkdtempSync),
  readdir: later(readdirSync),
  rm: later(rmSync),
  unlink: later(unlinkSync),
  rename: later(renameSync),
  access: later(accessSync),
  stat: later((p: PathLike) => statSync(p)),
  lstat: later((p: PathLike) => statSync(p)),
  copyFile: later(copyFileSync),
  cp: later(cpSync),
  realpath: later(real),
  statfs: async (_: PathLike): Promise<never> => {
    throw nodeError('ENOSYS', 'function not implemented, statfs')
  },
}

export default { existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, rmdirSync, renameSync, cpSync, copyFileSync, statSync, lstatSync, readdirSync, realpathSync, accessSync, chmodSync, openSync, closeSync, fstatSync, readSync, promises }
