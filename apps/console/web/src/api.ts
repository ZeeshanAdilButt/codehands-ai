import { createContext, useCallback, useEffect, useRef, useState } from 'react'

/** The workspace the console is looking at. Agency people switch it; a client user has one. It rides on every call as x-tenant-id. */
let tenant = ''
try {
  tenant = localStorage.getItem('jiffy-workspace') ?? ''
} catch {
  /* storage can be blocked; the choice then lasts for this visit only */
}
export const getTenant = () => tenant
export function setTenant(t: string) {
  tenant = t
  try {
    localStorage.setItem('jiffy-workspace', t)
  } catch {
    /* see above */
  }
}
/** Called when the server says the sign-in is gone, so the app can show the sign-in page. */
let onSignedOut: (() => void) | undefined
export const whenSignedOut = (f: () => void) => {
  onSignedOut = f
}

/** True on a hosted server (`ops api`), which runs workflows but has no builder routes. */
export const Hosted = createContext(false)
/** Someone who looks around without an account: screens leave out what only a signed-in person may do. */
export const Guest = createContext(false)

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly body: any) {
    super(message)
  }
}

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', ...(tenant ? { 'x-tenant-id': tenant } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let json: any = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }
  if (res.status === 401 && !path.startsWith('/v1/auth/')) onSignedOut?.()
  if (!res.ok) {
    // a refused form comes with the list of what was wrong
    const why = [json?.error ?? `The server answered ${res.status}.`, ...(Array.isArray(json?.issues) ? [json.issues.join('; ')] : [])]
    throw new ApiError(why.join(': '), res.status, json)
  }
  return json as T
}
/** A file the server holds. A plain link would not carry the workspace header. */
export async function fetchFile(path: string): Promise<Blob> {
  const res = await fetch(path, { credentials: 'same-origin', headers: tenant ? { 'x-tenant-id': tenant } : {} })
  if (res.status === 401) onSignedOut?.()
  if (!res.ok) throw new ApiError((await res.json().catch(() => null))?.error ?? `The server answered ${res.status}.`, res.status, null)
  return res.blob()
}
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
/** Saves what a GET answers as a file. */
export const download = async (path: string, filename: string): Promise<void> => saveBlob(await fetchFile(path), filename)
export const GET = <T = any>(p: string) => api<T>('GET', p)
export const POST = <T = any>(p: string, b: unknown = {}) => api<T>('POST', p, b)
export const PATCH = <T = any>(p: string, b: unknown = {}) => api<T>('PATCH', p, b)
export const DEL = <T = any>(p: string) => api<T>('DELETE', p)
export const PUT = <T = any>(p: string, b: unknown = {}) => api<T>('PUT', p, b)

export interface Loaded<T> {
  data: T | undefined
  error: string | undefined
  /** The HTTP status of the last load that failed, when the server answered at all. */
  status: number | undefined
  loading: boolean
  reload: () => void
}

/**
 * Loads that failed before they had any data, by address. A screen that shows "Loading" while its data has failed would spin for
 * ever, so Loading reads this and shows the error with a Try again button instead.
 */
const failed = new Map<string, { message: string; retry: () => void }>()
let failed2: ReadonlyMap<string, { message: string; retry: () => void }> = new Map()
const watchers = new Set<() => void>()
const tell = () => watchers.forEach((w) => w())
export const loadFailures = {
  subscribe: (f: () => void) => (watchers.add(f), () => void watchers.delete(f)),
  snapshot: () => failed2,
}

/** Loads a URL and keeps the last answer while it reloads, so the page does not jump. Optional polling. */
export function useGet<T = any>(url: string | null, o: { every?: number } = {}): Loaded<T> {
  const [data, setData] = useState<T>()
  const [error, setError] = useState<string>()
  const [status, setStatus] = useState<number>()
  const [loading, setLoading] = useState(!!url)
  const [n, setN] = useState(0)
  const seq = useRef(0)
  useEffect(() => {
    if (!url) return
    const my = ++seq.current
    let alive = true
    const load = () =>
      GET<T>(url)
        .then((d) => {
          if (alive && my === seq.current) {
            setData(d)
            setError(undefined)
            setStatus(undefined)
            if (failed.delete(url)) failed2 = new Map(failed), tell()
          }
        })
        .catch((e) => {
          if (!(alive && my === seq.current)) return
          setError((e as Error).message)
          setStatus(e instanceof ApiError ? e.status : undefined)
          // a refusal (4xx) is the screen's own business; a dead network or a server error is shown by Loading
          if (!(e instanceof ApiError) || e.status >= 500) {
            failed.set(url, { message: (e as Error).message, retry: () => setN((x) => x + 1) })
            failed2 = new Map(failed)
            tell()
          }
        })
        .finally(() => alive && my === seq.current && setLoading(false))
    setLoading(true)
    load()
    const t = o.every ? setInterval(load, o.every) : undefined
    return () => {
      alive = false
      if (t) clearInterval(t)
      if (failed.delete(url)) failed2 = new Map(failed), tell()
    }
  }, [url, n, o.every])
  const reload = useCallback(() => setN((x) => x + 1), [])
  return { data, error, status, loading, reload }
}

export function useHash(): string {
  const [h, setH] = useState(() => location.hash.slice(1) || '/')
  useEffect(() => {
    const f = () => setH(location.hash.slice(1) || '/')
    addEventListener('hashchange', f)
    return () => removeEventListener('hashchange', f)
  }, [])
  return h
}

export const go = (path: string) => {
  location.hash = path
}

export const when = (iso?: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '')
