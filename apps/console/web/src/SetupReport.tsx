import { useEffect, useState } from 'react'
import { POST } from './api'
import { Button, Notice, toast } from './ui'
import { draftWaitingWords, type WaitingAssistant } from './assistants'
import { needsLooking, otherWaiting, setupLines, type DocumentsChat } from './setup-report'

const list = (items: string[]) => <ul style={{ margin: '4px 0', paddingLeft: 18 }}>{items.map((x, i) => <li key={i}>{x}</li>)}</ul>

/** One button for each collection that a person may confirm for the folder. The setup runs again and says what it did. */
export function ConfirmCollections({ folder, names, onDone }: { folder: string; names: string[]; onDone: (setup: DocumentsChat, name: string) => void }) {
  const [going, setGoing] = useState<string>()
  const confirm = async (name: string) => {
    setGoing(name)
    try {
      onDone(await POST<DocumentsChat>(`/api/clients/${encodeURIComponent(folder)}/documents-chat`, { confirm: [name] }), name)
      toast(`The collection "${name}" is confirmed for this folder.`)
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setGoing(undefined)
    }
  }
  return (
    <div className="row" style={{ marginTop: 8 }}>
      {names.map((n) => <Button key={n} size="sm" loading={going === n} disabled={!!going} onClick={() => void confirm(n)}>Confirm the collection "{n}" for this folder</Button>)}
    </div>
  )
}

/** What a deploy or a first draft set up besides the workflow. Nothing is drawn when there is nothing to say. */
export function SetupReport({ setup, waiting, folder, words }: { setup?: DocumentsChat; waiting?: WaitingAssistant[]; folder?: string; /** The words for the other waiting assistants, where a test says more than a deploy. */ words?: (waiting: WaitingAssistant[]) => string | undefined }) {
  // what the setup answered after a person confirmed a collection takes the place of what it said before
  const [after, setAfter] = useState<DocumentsChat>()
  useEffect(() => setAfter(undefined), [setup])
  const now = after ?? setup
  // after a confirmation the list from before is old: the new answer names what still waits
  const rest = after ? [] : otherWaiting(waiting, now)
  const said = rest.length ? (words ?? draftWaitingWords)(rest) : undefined
  const lines = now ? setupLines(now) : []
  const at = setup?.folder ?? folder
  if (!lines.length && !now?.notes.length && !said) return null
  return (
    <Notice tone={needsLooking(now, rest) ? 'warn' : 'good'}>
      {(lines.length > 0 || !!now?.notes.length) && <b>Documents and chat of this setup</b>}
      {lines.length > 0 && list(lines)}
      {!!now?.notes.length && list(now.notes)}
      {said && <div>{said}</div>}
      {at && !!now?.toConfirm?.length && <ConfirmCollections folder={at} names={now.toConfirm} onDone={setAfter} />}
    </Notice>
  )
}

/** A deploy that was refused until a person confirms a collection: the server's words and the buttons. */
export interface Refused { message: string; folder: string; confirm: string[] }

/** The refusal that a button can mend, read off the body of an error answer, or nothing. */
export function refusedFor(e: unknown): Refused | undefined {
  const body = (e as { body?: { confirm?: string[]; folder?: string } })?.body
  return body?.confirm?.length && body.folder ? { message: (e as Error).message, folder: body.folder, confirm: body.confirm } : undefined
}

export function ConfirmRefusal({ refused, onDone }: { refused: Refused; onDone: () => void }) {
  const [left, setLeft] = useState(refused.confirm)
  useEffect(() => setLeft(refused.confirm), [refused])
  return (
    <Notice tone="warn">
      {refused.message}
      <ConfirmCollections folder={refused.folder} names={left} onDone={(_, name) => { const rest = left.filter((x) => x !== name); setLeft(rest); if (!rest.length) onDone() }} />
    </Notice>
  )
}
