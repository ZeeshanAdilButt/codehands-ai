/** Adds a page to the rows already loaded: a row seen again takes its new copy, and the newest stay first. */
export function mergeRows<T extends { id: string }>(have: T[], got: T[], time: (row: T) => string): T[] {
  const by = new Map(have.map((r) => [r.id, r]))
  for (const r of got) by.set(r.id, r)
  return [...by.values()].sort((a, b) => time(b).localeCompare(time(a)) || b.id.localeCompare(a.id))
}
