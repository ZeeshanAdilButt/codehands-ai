import { useEffect, useState } from 'react'
import { GET, useGet } from './api'
import { mergeRows } from './merge-rows'
import { Button, toast } from './ui'

/**
 * A history list read a page at a time, newest first. The first page is polled like any other load; "Load more" adds older
 * ones. `url` carries the filters, and a screen that changes them must remount (a `key`) so the pages start again.
 */
export function usePaged<T extends { id: string }>(url: string, time: (row: T) => string, o: { size?: number; every?: number } = {}) {
  const size = o.size ?? 100
  const at = (limit: number, offset: number) => `${url}${url.includes('?') ? '&' : '?'}limit=${limit}&offset=${offset}`
  const first = useGet<T[]>(at(size, 0), { every: o.every })
  const [older, setOlder] = useState<T[]>([])
  const [end, setEnd] = useState(false)
  const [busy, setBusy] = useState(false)
  const rows = first.data ? mergeRows(older, first.data, time) : undefined
  // rows that the next poll pushes off the first page stay on screen
  useEffect(() => { if (first.data) setOlder((have) => mergeRows(have, first.data!, time)) }, [first.data])
  const loadMore = async () => {
    setBusy(true)
    try {
      const got = await GET<T[]>(at(size, rows!.length))
      setOlder((have) => mergeRows(have, got, time))
      if (got.length < size) setEnd(true)
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }
  /** After a change to one of the rows: every page that is on screen is read again. */
  const reload = async () => {
    try {
      let all: T[] = []
      for (let offset = 0; offset < (rows?.length ?? 0); offset += size) all = mergeRows(all, await GET<T[]>(at(size, offset)), time)
      setOlder(all)
    } catch (e) {
      toast((e as Error).message, true)
    }
    first.reload()
  }
  return { rows, error: first.error, reload, more: !!first.data && first.data.length === size && !end, busy, loadMore }
}

export function LoadMore({ list }: { list: { more: boolean; busy: boolean; loadMore: () => void } }) {
  if (!list.more) return null
  return <div className="row" style={{ justifyContent: 'center', padding: 'var(--s3)' }}><Button loading={list.busy} onClick={() => list.loadMore()}>Load older ones</Button></div>
}
