import { useEffect, useState } from 'react'
import { GET } from './api'

export interface Attention { reviews: number; alerts: number }

/**
 * How many things wait for the owner: reviews that need an answer and alerts nobody has seen. It polls quietly and keeps its own
 * state (a failed poll is simply ignored), so the badges in the navigation never replace a screen with an error.
 * A screen that has just changed one of them can call `nudgeAttention()` to refresh at once.
 */
export function useAttention(on: boolean, workspace: string, withAlerts: boolean): Attention {
  const [n, setN] = useState<Attention>({ reviews: 0, alerts: 0 })
  useEffect(() => {
    if (!on || !workspace) return
    let alive = true
    const load = async () => {
      const [r, a] = await Promise.all([
        GET<any[]>('/v1/reviews').catch(() => null),
        withAlerts ? GET<any[]>('/v1/alerts?limit=50').catch(() => null) : Promise.resolve(null),
      ])
      if (!alive) return
      setN((old) => ({ reviews: r ? r.length : old.reviews, alerts: a ? a.filter((x) => !x.acknowledged).length : old.alerts }))
    }
    void load()
    const t = setInterval(load, 20000)
    addEventListener('jiffy:attention', load)
    return () => { alive = false; clearInterval(t); removeEventListener('jiffy:attention', load) }
  }, [on, workspace, withAlerts])
  return n
}
export const nudgeAttention = () => dispatchEvent(new Event('jiffy:attention'))
