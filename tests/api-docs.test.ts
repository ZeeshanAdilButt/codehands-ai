import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { createApp, createPlatform } from '@ap/control-api'

/** True when `line` contains `path` as a whole path (not as the start of a longer one). */
function mentions(line: string, path: string): boolean {
  let from = 0
  for (;;) {
    const i = line.indexOf(path, from)
    if (i < 0) return false
    const next = line[i + path.length] ?? ' '
    if (!/[A-Za-z0-9_:/-]/.test(next)) return true
    from = i + 1
  }
}

describe('docs/api.md lists every route', () => {
  it('has a line for each method and path the app registers', async () => {
    const p = await createPlatform()
    const lines = readFileSync(new URL('../docs/api.md', import.meta.url), 'utf8').split('\n')
    const missing: string[] = []
    for (const r of createApp(p).routes) {
      if (r.method === 'ALL') continue
      // a doc line names the method and the path, e.g. "`GET /v1/runs/:id`"; related calls may share a line
      const ok = lines.some((l) => mentions(l, r.path) && l.includes(r.method))
      if (!ok) missing.push(`${r.method} ${r.path}`)
    }
    await p.close()
    expect(missing).toEqual([])
  })
})
