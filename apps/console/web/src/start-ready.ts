/** What the address asks to try, against what has been read for it. */
export interface Asked { run?: string; sample?: string; version?: string }
export interface Read { version?: string | null; run?: { id: string } | null; sample?: { id: string } | null }

/**
 * Whether the page still shows the start that was chosen before. Run has to wait for the new one: on a slow computer it
 * would run the old email while the list already names the new one. An answer that names something else is taken as it is,
 * because the server falls back to the first sample when the one asked for is gone.
 */
export function startIsLate(asked: Asked, read: Read | undefined, o: { loading: boolean; failed: boolean }): boolean {
  if (!read || !(o.loading || o.failed)) return false
  if (asked.version && read.version !== asked.version) return true
  return asked.run ? read.run?.id !== asked.run : !!asked.sample && read.sample?.id !== asked.sample
}
