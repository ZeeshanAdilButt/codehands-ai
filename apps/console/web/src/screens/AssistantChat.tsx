import { useEffect, useState } from 'react'
import { POST, useGet } from '../api'
import { CONVERSATION, ROLE, RULE, STAND_IN, answering, assistantAt, conversationAt, costWords, heldBack, pairs, stepWords, type AdminTurn, type Assistant, type Conversation, type CustomerTurn, type Pair, type Transcript } from '../assistants'
import { PassageText } from '../Passages'
import { modelLabel } from '../RunWith'
import { Section, ago, exact, pct, plural } from '../operate-ui'
import { Button, Chip, Field, Notice, Select, Spinner, Textarea, toast } from '../ui'
import '../assistants.css'

const isWebLink = (link?: string) => !!link && /^https?:\/\//i.test(link)
const Linked = ({ link, children }: { link?: string; children: string }) => (isWebLink(link) ? <a href={link} target="_blank" rel="noreferrer noopener">{children}</a> : <>{children}</>)
const Who = ({ t }: { t: { role: CustomerTurn['role']; at: string } }) => <div className="as-who"><b>{ROLE[t.role]}</b><span className="small muted" title={exact(t.at)}>{ago(t.at)}</span></div>

/** One turn as a customer gets it. Everything here is read from the server's answer for a customer, and from nothing else. */
function CustomerSide({ t }: { t?: CustomerTurn }) {
  if (!t) return <p className="small muted">The server gave nothing of this turn for a customer.</p>
  const own = t.role === 'assistant'
  return (
    <>
      <Who t={t} />
      {t.status === 'pending' ? <p className="muted" role="status">Answering</p> : t.status === 'failed' ? <p className="muted">No answer. A customer is shown no text for a turn that failed.</p> : <p className="as-text">{t.text}</p>}
      {t.handedOver && <div><Chip>Passed to a person</Chip></div>}
      {t.sources && t.sources.length > 0 && (
        <ol className="as-sources" aria-label="Sources the customer is shown">
          {t.sources.map((s) => (
            <li key={s.n} value={s.n}>
              <div><Linked link={s.link}>{s.title}</Linked>{s.heading && <span className="muted"> {s.heading}</span>}{s.page !== undefined && s.page > 1 && <span className="muted">, page {s.page}</span>}</div>
              {s.quote !== undefined && <PassageText text={s.quote} />}
            </li>
          ))}
        </ol>
      )}
      {own && t.status === 'done' && !t.sources && <p className="small muted">No sources are sent with this answer.</p>}
      {own && t.status === 'done' && t.sources?.length === 0 && <p className="small muted">The answer cites no source, so none is sent.</p>}
    </>
  )
}

/** The same turn as the client's own people get it: sources, steps and cost, as far as the settings let them through. */
function AdminSide({ t }: { t?: AdminTurn }) {
  if (!t) return <p className="small muted">The server gave nothing of this turn.</p>
  const own = t.role === 'assistant'
  const cited = new Set(t.cites ?? [])
  return (
    <>
      <div className="as-who"><b>{ROLE[t.role]}</b><span className="small muted" title={exact(t.at)}>{ago(t.at)}{t.by ? `, by ${t.by}` : ''}</span></div>
      {t.status === 'pending' ? <p className="muted" role="status">Answering</p> : t.status === 'failed' ? <p style={{ color: 'var(--bad)' }}>Failed: {t.error ?? 'the run gave no reason'}</p> : <p className="as-text">{t.text}</p>}
      {own && t.found === false && !t.handover && <div><Chip tone="w">Nothing found</Chip></div>}
      {t.handover && <p className="small"><Chip>{t.handoverState === 'closed' ? 'A person has answered' : 'Waits for a person'}</Chip> {RULE[t.handover.rule]}: {t.handover.reason}. {t.handoverState !== 'closed' && <a href="#/review">Open Review</a>}</p>}
      {t.question && <p className="small muted">Searched as: {t.question}</p>}
      {t.sources && t.sources.length > 0 && (
        <details>
          <summary>{plural(t.sources.length, 'passage')} found, {cited.size} cited</summary>
          <ol className="as-sources">
            {t.sources.map((s) => (
              <li key={s.n} value={s.n}>
                <div><a href={`#/knowledge/${encodeURIComponent(s.base)}/${encodeURIComponent(s.document)}`}>{s.title}</a>{s.heading && <span className="muted"> {s.heading}</span>} {cited.has(s.n) ? <Chip tone="g">cited</Chip> : <Chip>not cited</Chip>}</div>
                <div className="small muted">{pct(s.match)} match, found by {s.by.join(', ') || 'a tool'}, {s.id} in {s.base}{s.page > 1 ? `, page ${s.page}` : ''}{isWebLink(s.link) ? `, link ${s.link}` : ''}</div>
                <PassageText text={s.text} cut={s.text.length > 600} />
              </li>
            ))}
          </ol>
        </details>
      )}
      {own && t.status === 'done' && !t.sources && <p className="small muted">The setting "What you see" keeps the passages and the detail of the steps off this page. The run record still holds them.</p>}
      {t.steps && t.steps.length > 0 && (
        <details>
          <summary>{plural(t.steps.length, 'step')}</summary>
          <ol className="as-steps">{t.steps.map((s, i) => <li key={i}>{stepWords(s)}{s.detail && <pre className="as-detail">{s.detail}</pre>}</li>)}</ol>
        </details>
      )}
      {(t.cost || t.runId) && <p className="small muted">{t.cost ? `${costWords(t.cost)}. ` : ''}{t.runId && <a href={`#/runs/${encodeURIComponent(t.runId)}`}>Open the run</a>}</p>}
    </>
  )
}

function Turn({ p }: { p: Pair }) {
  const held = heldBack(p)
  return (
    <div className="as-turn">
      <div className="as-side" role="group" aria-label={`Turn ${p.n}, what the customer sees`}><span className="as-which">What the customer sees</span><CustomerSide t={p.customer} /></div>
      <div className="as-side" role="group" aria-label={`Turn ${p.n}, what you see`}><span className="as-which">What you see</span><AdminSide t={p.admin} /></div>
      {held.length > 0 && <p className="as-held small">Not sent to the customer for this turn: {held.join(', ')}.</p>}
    </div>
  )
}

/**
 * The test chat of an assistant. Each turn is shown twice: as the server gives it to a customer, and as it gives it to the
 * client's own people. Both come from the server, in two reads of the conversation, so what is missing on the customer's
 * side was never sent to this page for that side.
 */
export function TestChat({ a, conversation, onConversation }: { a: Assistant; conversation?: string; onConversation: (id: string | undefined) => void }) {
  const customers = useGet<{ customers: { id: string; name: string; active: boolean }[] }>('/v1/customers')
  const [message, setMessage] = useState('')
  const [customer, setCustomer] = useState('')
  const [busy, setBusy] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const every = waiting ? 2000 : undefined
  const forUs = useGet<Transcript<AdminTurn>>(conversation ? conversationAt(conversation) : null, { every })
  const forThem = useGet<Transcript<CustomerTurn>>(conversation ? conversationAt(conversation, 'customer') : null, { every })
  // what was read for another conversation is not this one's
  const ours = conversation && forUs.data?.conversation.id === conversation ? forUs.data : undefined
  const theirs = conversation && forThem.data?.conversation.id === conversation ? forThem.data : undefined
  const pending = answering(ours?.turns) || answering(theirs?.turns)
  // while an answer is written the two reads are made again, and each read lets the server write down a run that has ended
  useEffect(() => setWaiting(pending), [pending])
  const rows = pairs(ours?.turns ?? [], theirs?.turns ?? [])
  const state: Conversation | undefined = ours?.conversation
  const again = () => { forUs.reload(); forThem.reload() }

  const send = async () => {
    const text = message.trim()
    if (!text || busy || pending) return
    setBusy(true)
    try {
      const r = await POST<{ conversation: Conversation }>(assistantAt(a.name, '/ask'), { message: text, ...(conversation ? { conversation } : customer ? { customer } : {}) })
      setMessage('')
      if (r.conversation.id === conversation) again()
      else onConversation(r.conversation.id)
    } catch (e) { toast((e as Error).message, true) } finally { setBusy(false) }
  }
  const failed = conversation ? forUs.error ?? forThem.error : undefined
  return (
    <>
      <Notice>Every message here is a live run of {a.workflow}: it counts in the numbers and the cost of this workspace. {a.settings.model ? `${modelLabel(a.settings.model)} answers.` : 'No model is chosen in the settings, so the model this workspace runs with answers, and the stand-in with practice answers where none is set.'} {STAND_IN}</Notice>
      <Section title={conversation ? 'One conversation, seen from both sides' : 'A new conversation'} hint={conversation ? <>{state ? `${CONVERSATION[state.status]}. ` : ''}{state?.customer ? `For the customer ${state.customer}. ` : ''}The left side is what the server gives a customer for a turn, the right side is what it gives you.</> : 'Write as a customer would. The answer comes back twice: as a customer sees it, and with the sources, steps and cost that you see.'}
        actions={conversation ? <><Button size="sm" onClick={again}>Look again</Button><Button size="sm" onClick={() => onConversation(undefined)}>New conversation</Button></> : undefined}>
        {failed && <Notice tone="bad" action={<Button size="sm" onClick={again}>Try again</Button>}>{failed}</Notice>}
        {rows.length > 0 && (
          <div className="as-chat" role="log" aria-label="Test chat" aria-busy={pending}>
            <div className="as-heads"><h3>What the customer sees</h3><h3>What you see</h3></div>
            {rows.map((p) => <Turn key={p.id} p={p} />)}
          </div>
        )}
        {state?.status === 'waiting-person' && <p className="small muted">A person was asked. Their answer shows here as a turn of its own after they answered in <a href="#/review">Review</a>: press Look again.</p>}
        <form className="as-send" style={{ marginTop: rows.length ? 'var(--s4)' : undefined }} onSubmit={(e) => { e.preventDefault(); void send() }}>
          {!conversation && (
            <Field label="As which customer" optional help="The customer's own prompt texts apply and, when the settings allow it, the customer's own collections are read. A conversation keeps its customer.">
              <Select value={customer} onChange={(e) => setCustomer(e.target.value)}><option value="">No customer</option>{(customers.data?.customers ?? []).filter((c) => c.active).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</Select>
            </Field>
          )}
          <Field label="Message" help="Ctrl and Enter sends it.">
            <Textarea rows={3} value={message} onChange={(e) => setMessage(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void send() } }} />
          </Field>
          <div className="row"><Button type="submit" variant="primary" loading={busy} disabled={!message.trim() || pending || state?.status === 'closed'}>Send</Button>{(busy || pending) && <span className="small muted" role="status"><Spinner /> The assistant is answering. One message of a conversation at a time.</span>}</div>
        </form>
      </Section>
    </>
  )
}
