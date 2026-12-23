import { useState } from 'react'
import { TextDiff } from './operate-ui'
import { Button, Dialog } from './ui'

/** A prompt that changed both on screen and in the folder's file, as Deploy as draft reports it. */
export interface PromptConflict { key: string; id: string; version: number; screenText: string; fileText: string }
export type PromptChoices = Record<string, { take: 'screen' | 'file'; seen: string }>

/** Asks, for each such prompt, which text to deploy. Nothing was written yet. */
export function PromptConflicts({ conflicts, busy, onClose, onChoose }: { conflicts: PromptConflict[]; busy: boolean; onClose: () => void; onChoose: (choices: PromptChoices) => void }) {
  // by conflict id, so a text that moved since it was shown has to be chosen again
  const [picked, setPicked] = useState<Record<string, 'screen' | 'file'>>({})
  const all = conflicts.every((x) => picked[x.id])
  return (
    <Dialog size="lg" title="Which prompt text should be deployed?" description="These prompts changed both on screen and in the files of this folder. Nothing was deployed or saved yet." onClose={onClose} busy={busy}
      footer={<><Button disabled={busy} onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={!all} onClick={() => onChoose(Object.fromEntries(conflicts.map((x) => [x.key, { take: picked[x.id], seen: x.id }])))}>Deploy with these texts</Button></>}>
      <div className="col" style={{ gap: 'var(--s4)' }}>
        {conflicts.map((x) => (
          <fieldset key={x.id} className="col" style={{ border: 0, padding: 0, margin: 0 }}>
            <legend><b><code>{x.key}</code></b></legend>
            <span className="small muted">Lines marked - are only in the screen text (version {x.version}). Lines marked + are only in <code>prompts/{x.key}.md</code>.</span>
            <TextDiff a={x.screenText} b={x.fileText} />
            <label className="row"><input type="radio" name={x.id} checked={picked[x.id] === 'screen'} onChange={() => setPicked({ ...picked, [x.id]: 'screen' })} /> Keep the screen text. The file stays as it is.</label>
            <label className="row"><input type="radio" name={x.id} checked={picked[x.id] === 'file'} onChange={() => setPicked({ ...picked, [x.id]: 'file' })} /> Use the file text. The screen text stays in the version history.</label>
          </fieldset>
        ))}
      </div>
    </Dialog>
  )
}
