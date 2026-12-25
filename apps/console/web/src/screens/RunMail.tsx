/** The emails of a run that waits for a reply, and the two practice buttons where every system is a stand-in. */
import { useState } from 'react'
import { POST } from '../api'
import { toast } from '../ui'
import { ago, exact, short } from '../operate-ui'
import { inWords } from '../readable-value'
import type { Ctx } from './RunPanes'

export interface Mail { id: string; nodeId: string | null; direction: 'in' | 'out'; outcome: string; about: string | null; from: string | null; to: string | null; subject: string | null; body: string | null; at: string; startedRunId: string | null }

const NOTE: Record<string, string> = {
  automatic: 'An automatic reply. The run keeps waiting.',
  early: 'It came before the run waited for it.',
  late: 'It came too late for this run.',
  'other sender': 'Somebody else wrote it, so it is no answer to this run.',
}

export function RunMail({ ctx }: { ctx: Ctx }) {
  const { messages = [], replyToRunId, waitingFor, practice, run } = ctx.run
  if (!messages.length && !replyToRunId && !practice) return null
  return (
    <>
      {replyToRunId && <p className="small">The email answers one that <a href={`#/runs/${replyToRunId}`}>run {short(replyToRunId)}</a> sent.</p>}
      {messages.map((m) => (
        <section key={m.id} className={m.outcome === 'automatic' ? 'col small muted' : 'col'} aria-label={m.direction === 'out' ? 'Email sent' : 'Reply'}>
          <p className="op-wrap"><b>{m.direction === 'out' ? `Asked ${m.to ? inWords(m.to) : 'by email'}` : `Reply from ${m.from ? inWords(m.from) : 'the customer'}`}</b> <span className="small muted" title={exact(m.at)}>{ago(m.at)}</span></p>
          {m.subject && <span className="small op-wrap">{inWords(m.subject)}</span>}
          {m.body && <blockquote className="op-wrap">{inWords(m.body)}</blockquote>}
          {NOTE[m.outcome] && <span className="small">{NOTE[m.outcome]}{m.startedRunId && <> <a href={`#/runs/${m.startedRunId}`}>It started run {short(m.startedRunId)}</a>.</>}</span>}
        </section>
      ))}
      {practice && run.status === 'waiting' && <Practice runId={run.id} byMail={waitingFor?.kind === 'message'} />}
    </>
  )
}

function Practice({ runId, byMail }: { runId: string; byMail: boolean }) {
  const [text, setText] = useState('')
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const send = async (body: Record<string, unknown>, said: string) => {
    setBusy(true)
    try {
      await POST(`/v1/runs/${runId}/practice`, body)
      toast(said)
      setText('')
      setOpen(false)
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="col" aria-label="Practice">
      {open && <label className="field">What the customer writes<textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} /></label>}
      <div className="row">
        {byMail && (open
          ? <>
              <button type="button" className="sm pri" disabled={busy || !text.trim()} onClick={() => void send({ do: 'reply', body: text }, 'The reply is in.')}>Send the reply</button>
              <button type="button" className="sm" disabled={busy} onClick={() => void send({ do: 'reply', automatic: true, subject: 'Out of office', body: text.trim() || 'I am out of the office and will answer when I am back.' }, 'The automatic reply is in.')}>Send an out of office note</button>
              <button type="button" className="sm" disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
            </>
          : <button type="button" className="sm" disabled={busy} onClick={() => setOpen(true)}>Answer as the customer</button>)}
        {!open && <button type="button" className="sm" disabled={busy} onClick={() => void send({ do: 'time' }, 'The time has passed.')}>Let the time pass</button>}
      </div>
    </section>
  )
}
