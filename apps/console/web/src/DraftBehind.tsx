import { useState } from 'react'
import { ApiError, POST } from './api'
import { PromptConflicts, type PromptChoices, type PromptConflict } from './PromptConflicts'
import { Button, Notice, toast } from './ui'
import { behindWords, modelWords, tookFromFiles, type Behind } from './draft-behind'

/** Says that a test would run a draft without the latest changes in the files, with the button that takes them in. */
export function DraftBehind({ workflow, behind, onDeployed, deploy, busy }: { workflow: string; behind: Behind | null | undefined; onDeployed?: (bundleId: string) => void; /** The page's own Deploy as draft, where it has one. */ deploy?: () => void; busy?: boolean }) {
  const [going, setGoing] = useState(false)
  // prompts that changed on screen and in the file, and what was already answered for earlier ones
  const [conflicts, setConflicts] = useState<PromptConflict[]>([])
  const [answers, setAnswers] = useState<PromptChoices>({})
  if (!behind) return null
  const done = () => { setConflicts([]); setAnswers({}) }
  const own = async (promptChoices: PromptChoices = {}) => {
    setGoing(true)
    try {
      const r = await POST<{ bundleId: string; promptsReplaced?: { key: string; version: number }[]; promptsKept?: string[] }>(`/api/clients/${encodeURIComponent(behind.folder)}/deploy`, { promptChoices })
      done()
      toast(`Deployed as draft. A test now runs your latest files. ${tookFromFiles(r)}`.trim())
      onDeployed?.(r.bundleId)
    } catch (e) {
      const found: PromptConflict[] | undefined = e instanceof ApiError ? e.body?.promptConflicts : undefined
      if (found) {
        setAnswers(promptChoices)
        setConflicts(found)
      } else toast((e as Error).message, true)
    } finally {
      setGoing(false)
    }
  }
  const newer = async () => {
    setGoing(true)
    try {
      const r = await POST<{ bundleId: string }>(`/api/workflows/${encodeURIComponent(workflow)}/example`, {})
      toast('The newer version is the draft now. A test runs it.')
      onDeployed?.(r.bundleId)
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setGoing(false)
    }
  }
  if (behind.example) return (
    <Notice tone="warn" action={<Button size="sm" icon="rocket" loading={going || busy} disabled={going || busy} onClick={() => void newer()}>Use the newer version</Button>}>
      <b>Code Hands AI came with a newer version of this example.</b> The button makes it the draft, with your prompts and models. What is live does not change.
    </Notice>
  )
  return <>
    <Notice tone="warn" action={<Button size="sm" icon="rocket" loading={going || busy} disabled={going || busy} onClick={deploy ?? (() => void own())}>Deploy as draft</Button>}>
      <b>The draft is older than your files.</b> {behindWords(behind.files)}{behind.models.length > 0 && modelWords(behind.models)}
    </Notice>
    {conflicts.length > 0 && <PromptConflicts conflicts={conflicts} busy={going} onClose={done} onChoose={(picked) => void own({ ...answers, ...picked })} />}
  </>
}
