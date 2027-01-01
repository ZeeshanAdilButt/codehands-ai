/** `node:path`, posix rules only: the files of the browser version live in memory under paths like `/data/clients`. */
export const sep = '/'
export const delimiter = ':'

function tidy(path: string, absolute: boolean): string {
  const out: string[] = []
  for (const part of path.split('/')) {
    if (!part || part === '.') continue
    if (part !== '..') out.push(part)
    else if (out.length && out[out.length - 1] !== '..') out.pop()
    else if (!absolute) out.push('..')
  }
  return out.join('/')
}

export const isAbsolute = (p: string) => p.startsWith('/')

export function normalize(p: string): string {
  if (!p) return '.'
  const absolute = isAbsolute(p)
  const body = tidy(p, absolute)
  const end = p.endsWith('/') && body ? '/' : ''
  return absolute ? `/${body}${end}` : body ? body + end : p.endsWith('/') ? './' : '.'
}

export const join = (...parts: string[]) => normalize(parts.filter(Boolean).join('/'))

export function resolve(...parts: string[]): string {
  let path = ''
  for (const p of [...parts].reverse()) {
    if (!p) continue
    path = path ? `${p}/${path}` : p
    if (isAbsolute(p)) break
  }
  return `/${tidy(path, true)}`
}

export function relative(from: string, to: string): string {
  const a = resolve(from).split('/').filter(Boolean)
  const b = resolve(to).split('/').filter(Boolean)
  let same = 0
  while (same < a.length && same < b.length && a[same] === b[same]) same++
  return [...a.slice(same).map(() => '..'), ...b.slice(same)].join('/')
}

export function dirname(p: string): string {
  const bare = p.replace(/\/+$/, '')
  if (!bare) return p.startsWith('/') ? '/' : '.'
  const at = bare.lastIndexOf('/')
  return at < 0 ? '.' : at === 0 ? '/' : bare.slice(0, at)
}

export function basename(p: string, ext?: string): string {
  const base = p.replace(/\/+$/, '').split('/').pop() ?? ''
  return ext && base !== ext && base.endsWith(ext) ? base.slice(0, -ext.length) : base
}

export function extname(p: string): string {
  const base = basename(p)
  const at = base.lastIndexOf('.')
  return at <= 0 || base === '..' ? '' : base.slice(at)
}

export const posix = { sep, delimiter, isAbsolute, normalize, join, resolve, relative, dirname, basename, extname }
export default posix
