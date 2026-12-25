import { useState } from 'react'
import { POST } from './api'
import { Button, Notice, toast } from './ui'
import { behindWords, type Behind } from './draft-behind'

/** Says that a test would run a draft without the latest changes in the files, with the button that takes them in. */
export function DraftBehind({ behind, onDeployed, deploy, busy }: { behind: Behind | null | undefined; onDeployed?: (bundleId: string) => void; /** The page's own Deploy as draft, where it has one. */ deploy?: () => void; busy?: boolean }) {
  const [going, setGoing] = useState(false)
  if (!behind) return null
  const own = async () => {
    setGoing(true)
    try {
      const r = await POST<{ bundleId: string }>(`/api/clients/${encodeURIComponent(behind.folder)}/deploy`, {})
      toast('Deployed as draft. A test now runs your latest files.')
      onDeployed?.(r.bundleId)
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setGoing(false)
    }
  }
  return (
    <Notice tone="warn" action={<Button size="sm" icon="rocket" loading={going || busy} disabled={going || busy} onClick={deploy ?? (() => void own())}>Deploy as draft</Button>}>
      <b>The draft is older than your files.</b> {behindWords(behind.files)}
    </Notice>
  )
}
