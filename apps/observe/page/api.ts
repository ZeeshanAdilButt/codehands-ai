import { useCallback, useEffect, useRef, useState } from 'react'

export async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let res: Response
  try {
    res = await fetch(`/api${path}`, { method, signal, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) })
  } catch (e) {
    if (signal?.aborted) throw e
    throw new Error('The server cannot be reached. Check your connection.')
  }
  const answer = await res.json().catch(() => null)
  if (!res.ok || answer === null) throw new Error(answer?.error ?? (res.ok ? 'Sign in again: reload the page.' : `The server answered ${res.status}.`))
  return answer as T
}

/** What is at `path`, asked again every `every` ms while the tab is in sight. Old data stays while new data loads; another path starts empty. */
export function useGet<T>(path: string | null, every = 0) {
  const [state, set] = useState<{ path: string | null; data?: T; error?: string }>({ path })
  const [turn, setTurn] = useState(0)
  const live = useRef(path)
  live.current = path
  useEffect(() => {
    if (path === null) return
    const stop = new AbortController()
    const ask = () => call<T>('GET', path, undefined, stop.signal).then(
      (data) => { if (!stop.signal.aborted) set({ path, data }) },
      (e: Error) => { if (!stop.signal.aborted) set((s) => ({ path, data: s.path === path ? s.data : undefined, error: e.message })) },
    )
    void ask()
    const timer = every ? setInterval(() => { if (!document.hidden) void ask() }, every) : undefined
    return () => { stop.abort(); clearInterval(timer) }
  }, [path, every, turn])
  const again = useCallback(() => setTurn((n) => n + 1), [])
  return state.path === path ? { data: state.data, error: state.error, again } : { data: undefined, error: undefined, again }
}
