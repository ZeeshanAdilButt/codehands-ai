/** What was typed into a form that is not sent yet, kept for this browser tab so a reload or Back does not lose it. */
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export function readDraft<T extends Record<string, string>>(key: string, empty: T, store?: Store): T {
  try {
    const raw = (store ?? sessionStorage).getItem(key)
    return raw ? { ...empty, ...(JSON.parse(raw) as Partial<T>) } : empty
  } catch {
    return empty
  }
}

export function writeDraft(key: string, value: Record<string, string>, store?: Store): void {
  try {
    const s = store ?? sessionStorage
    Object.values(value).some((v) => v) ? s.setItem(key, JSON.stringify(value)) : s.removeItem(key)
  } catch {
    /* storage can be blocked; the text then lives only as long as the screen */
  }
}

/** The prompts and models changed on a workflow and not saved yet: another tab or screen must not throw them away. */
export function readChanges<M>(key: string, store?: Store): { texts: Record<string, string>; models: Record<string, M> } {
  const raw = readDraft(key, { texts: '', models: '' }, store)
  const parse = (v: string) => { try { return v ? JSON.parse(v) : {} } catch { return {} } }
  return { texts: parse(raw.texts), models: parse(raw.models) }
}

export function writeChanges(key: string, texts: Record<string, string>, models: Record<string, unknown>, store?: Store): void {
  const pack = (o: Record<string, unknown>) => (Object.keys(o).length ? JSON.stringify(o) : '')
  writeDraft(key, { texts: pack(texts), models: pack(models) }, store)
}
