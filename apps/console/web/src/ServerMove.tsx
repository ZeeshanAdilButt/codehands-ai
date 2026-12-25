import { useRef, useState } from 'react'
import { ApiError, POST, api } from './api'
import { answerName } from './RunWith'
import { Button, confirmDialog, toast } from './ui'

// A workflow built on this computer, moved to the client's server: download it here, import it there (docs/deploy.md).

/** Saves the workflow, its prompt texts and its model entries as one file. A workflow that cannot move says why. */
export function DownloadForServer({ name, disabled }: { name: string; disabled?: string }) {
  const [busy, setBusy] = useState(false)
  const download = async () => {
    setBusy(true)
    try {
      const file = await api<{ workflow: string; runWith?: string }>('GET', `/api/clients/${name}/export`)
      const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }))
      const a = document.createElement('a')
      a.href = url
      a.download = `${file.workflow}.workflow.json`
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
      if (file.runWith) toast(`Saved. ${answerName(file.runWith)} answers here, but on the server the steps without a model of their own give practice answers. Choose a real model in those steps, then download again.`, true)
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }
  return <Button icon="file" loading={busy} disabled={!!disabled} title={disabled} onClick={() => void download()}>Download for the server</Button>
}

/** Takes such a file in as a new draft of the workspace on screen. */
export function ImportWorkflow({ onDone }: { onDone: (workflow: string) => void }) {
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const take = async (file: File) => {
    setBusy(true)
    try {
      let f: any
      try {
        f = JSON.parse(await file.text())
      } catch {
        f = undefined
      }
      if (f?.format !== 1 || typeof f.yaml !== 'string') throw new Error('That is not a workflow file. Use "Download for the server" on the client folder.')
      const send = (replacePrompts: boolean) => POST<{ modelsMissing: string[] }>(`/v1/workflows/${encodeURIComponent(f.workflow)}/bundles`, { yaml: f.yaml, promptTexts: f.prompts ?? {}, models: f.models, replacePrompts })
      let r
      try {
        r = await send(false)
      } catch (e) {
        if (!(e instanceof ApiError && e.body?.promptConflicts)) throw e
        if (!(await confirmDialog({ title: 'Replace the prompt texts changed here?', body: `These were changed here and differ from the file: ${e.body.promptConflicts.join(', ')}.`, confirmLabel: "Use the file's texts" }))) return
        r = await send(true)
      }
      toast(r.modelsMissing.length ? `Imported as draft. Ask the agency owner to add these models: ${r.modelsMissing.join(', ')}.` : 'Imported as draft. Next: check its connections, then make it live.')
      onDone(f.workflow)
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <input ref={input} type="file" accept=".json,application/json" hidden aria-label="Workflow file" onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void take(file) }} />
      <Button icon="file" loading={busy} onClick={() => input.current?.click()}>Import a workflow</Button>
    </>
  )
}
