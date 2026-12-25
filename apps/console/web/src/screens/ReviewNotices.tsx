import { useState } from 'react'
import { POST, PUT, type Loaded } from '../api'
import { linkPatch } from '../link-patch'
import { Button } from '../ui'
import { Async, Section, ago, exact, plural, useAct } from '../operate-ui'

export interface NoticeView {
  enabled: boolean
  emails: string[]
  slack: { configured: boolean; from: 'saved' | 'env' | null; envName?: string }
  canStoreSecret: boolean
  answerLinks: boolean
  linkHours: number
  answerLinksUnavailable?: string
  slackButtons: { botEnv: string; signingEnv: string; channel: string; users: { id: string; email: string }[]; ready: boolean } | null
  slackRequestUrl: string
  slackButtonsUnavailable?: string
  mailConfigured: boolean
  linkBase: string
  linkLocalOnly: boolean
  people: { email: string; name: string; role: string }[]
  failures: { reviewId: string; channel: string; recipient: string; attempts: number; error: string; at: string }[]
}

interface Result { channel: string; to: string; ok: boolean; error?: string }

/** Who is told, by email and Slack, when a run stops to wait for a person. */
export function ReviewNotices({ state }: { state: Loaded<NoticeView> }) {
  const [open, setOpen] = useState(false)
  const v = state.data
  const ways = v ? [v.emails.length && `email to ${plural(v.emails.length, 'person', 'people')}`, v.slack.from && 'Slack', v.slackButtons && 'buttons in Slack'].filter(Boolean).join(' and ') : ''
  const says = !v ? undefined : !v.enabled ? 'Nobody is told. Reviews wait until someone opens this app.' : `Told by ${ways || 'nobody yet'}, with a link to the review and no data from the run.`
  return (
    <Section id="notices" title="When a run waits for a person" hint={says} actions={v && <Button size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Close' : v.enabled ? 'Change' : 'Tell people'}</Button>}>
      <Async state={state} what="review notices" rows={1}>{() => <>{open && <Form view={v!} reload={state.reload} />}<Failures view={v!} /></>}</Async>
    </Section>
  )
}

function Failures({ view }: { view: NoticeView }) {
  if (!view.failures.length) return null
  return (
    <div className="col" style={{ gap: 4 }}>
      <b className="small cx-bad">These did not arrive</b>
      {view.failures.map((f) => <span key={`${f.reviewId}:${f.channel}:${f.recipient}`} className="small op-wrap" title={exact(f.at)}>{f.channel === 'slack' ? 'Slack' : f.recipient}, {ago(f.at)}: {f.error}{f.attempts >= 5 ? ' (given up)' : ''} <a href={`#/review/${f.reviewId}`}>See the review</a></span>)}
    </div>
  )
}

const lines = (s: string) => [...new Set(s.split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))]

function Form({ view, reload }: { view: NoticeView; reload: () => void }) {
  const [on, setOn] = useState(view.enabled)
  const [emails, setEmails] = useState(view.emails.join('\n'))
  const [hook, setHook] = useState('')
  const [links, setLinks] = useState(view.answerLinks)
  const [hours, setHours] = useState(view.linkHours)
  const [results, setResults] = useState<Result[]>()
  const { busy, act } = useAct(reload)
  const saved = view.slackButtons
  const [buttons, setButtons] = useState(!!saved)
  const [botEnv, setBotEnv] = useState(saved?.botEnv ?? 'AP_NOTIFY_SLACK_BOT')
  const [signingEnv, setSigningEnv] = useState(saved?.signingEnv ?? 'AP_NOTIFY_SLACK_SIGNING')
  const [channel, setChannel] = useState(saved?.channel ?? '')
  const [who, setWho] = useState(saved?.users.map((u) => `${u.id} ${u.email}`).join('\n') ?? '')
  const slackButtons = buttons ? { botEnv: botEnv.trim(), signingEnv: signingEnv.trim(), channel: channel.trim(), users: who.split('\n').map((l) => l.trim().split(/[\s,;]+/)).filter((x) => x[0]).map(([id, email]) => ({ id, email: (email ?? '').toLowerCase() })) } : null
  const buttonsChanged = JSON.stringify(slackButtons) !== JSON.stringify(saved ? { botEnv: saved.botEnv, signingEnv: saved.signingEnv, channel: saved.channel, users: saved.users } : null)
  const dirty = on !== view.enabled || lines(emails).join() !== view.emails.join() || hook.trim() !== '' || links !== view.answerLinks || (links && hours !== view.linkHours) || buttonsChanged
  const linkFields = linkPatch(links, hours)
  const hoursError = 'error' in linkFields ? linkFields.error : undefined
  const webhook = () => (!hook.trim() ? {} : view.canStoreSecret ? { webhookUrl: hook.trim() } : { webhookEnv: hook.trim() })
  const save = async () => {
    setResults(undefined)
    if (await act('save', () => PUT('/v1/review-notices', { enabled: on, emails: lines(emails), ...linkFields, ...(buttonsChanged ? { slackButtons } : {}), ...webhook() }), on ? 'Saved. Runs that start waiting from now on are announced.' : 'Saved. Nothing is sent while this is off.')) setHook('')
  }
  const removeHook = () => {
    setResults(undefined)
    const off = lines(emails).length === 0 && !view.slackButtons
    if (off) setOn(false)
    void act('remove', () => PUT('/v1/review-notices', { webhookUrl: null, emails: lines(emails), ...(off ? { enabled: false } : {}) }), 'Slack webhook removed.')
  }
  const noLink = lines(emails).filter((e) => !view.people.some((p) => p.email.toLowerCase() === e))
  const addPeople = () => setEmails(lines([emails, ...view.people.map((p) => p.email)].join('\n')).join('\n'))
  const nothing = !view.emails.length && !view.slack.from && !view.slackButtons

  return (
    <div className="col" style={{ gap: 'var(--s4)', maxWidth: 640 }}>
      {!view.mailConfigured && <div className="notice warn">No mail server is set up, so no email can be sent. Set SMTP_URL where the server runs and restart it. Slack works without it.</div>}
      {view.linkLocalOnly && <div className="notice warn">The link in a message starts with {view.linkBase}, so it opens only on the computer this server runs on. To tell other people, run it where they can reach it and set AP_CONSOLE_URL to that address.</div>}

      <label className="check-row"><input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} /><span>Tell people when a run waits for them<br /><span className="small muted">Runs from tests are not announced.</span></span></label>

      <label className="field">Email addresses, one per line
        <textarea rows={3} value={emails} onChange={(e) => setEmails(e.target.value)} placeholder="reviewer@example.com" autoComplete="off" />
      </label>
      {view.people.length > 0 && <div><Button size="sm" variant="quiet" onClick={addPeople}>Add everyone who can sign in here</Button></div>}

      <label className="check-row"><input type="checkbox" checked={links} disabled={!links && !!view.answerLinksUnavailable} onChange={(e) => setLinks(e.target.checked)} /><span>Let them answer from the email, without signing in<br /><span className="small muted">{view.answerLinksUnavailable ? `Not available: ${view.answerLinksUnavailable}.` : 'Anyone who gets hold of the link can see the data and answer as that person, until it is used or expires.'}</span></span></label>
      {links && (
        <label className="field">Hours the link works, up to 168
          <input type="number" min={1} max={168} value={hours} onChange={(e) => setHours(Number(e.target.value))} aria-invalid={!!hoursError} />
          {hoursError && <span className="notice bad" role="alert">{hoursError}</span>}
        </label>
      )}
      {links && noLink.length > 0 && <span className="small muted">No link for {noLink.join(', ')}: not a member here.</span>}

      <label className="field">{view.canStoreSecret ? 'Slack incoming webhook address (optional)' : 'Name of the server variable that holds the Slack webhook (optional)'}
        <input type={view.canStoreSecret ? 'password' : 'text'} value={hook} onChange={(e) => setHook(e.target.value)} autoComplete="off" placeholder={view.canStoreSecret ? (view.slack.configured ? 'Saved. Type a new one to replace it.' : 'https://hooks.slack.com/services/...') : 'AP_NOTIFY_SLACK_WEBHOOK'} />
      </label>
      {view.slack.from && (
        <div className="row small">
          {view.slack.configured ? <span>Slack is set up.</span> : <span className="cx-bad">The saved webhook cannot be read.</span>}
          <span className="muted">{view.slack.from === 'env' ? `Read from ${view.slack.envName}.` : 'Kept in the secret store and never shown again.'}</span>
          <Button size="sm" variant="quiet" disabled={busy === 'remove'} onClick={removeHook}>Remove the webhook</Button>
        </div>
      )}

      <label className="check-row"><input type="checkbox" checked={buttons} disabled={!buttons && !!view.slackButtonsUnavailable} onChange={(e) => setButtons(e.target.checked)} /><span>Let them answer with buttons in a Slack channel<br /><span className="small muted">{view.slackButtonsUnavailable ? `Not available: ${view.slackButtonsUnavailable}.` : 'Everyone in the channel sees the question and the data. Only the people you list can answer, without signing in.'}</span></span></label>
      {buttons && (
        <>
          <span className="small muted op-wrap">In the Slack app, turn on Interactivity with this request URL: {view.slackRequestUrl}</span>
          <label className="field">Server variable that holds the bot token<input value={botEnv} onChange={(e) => setBotEnv(e.target.value)} autoComplete="off" /></label>
          <label className="field">Server variable that holds the signing secret<input value={signingEnv} onChange={(e) => setSigningEnv(e.target.value)} autoComplete="off" /></label>
          <label className="field">Channel id or #name<input value={channel} onChange={(e) => setChannel(e.target.value)} autoComplete="off" /></label>
          <label className="field">Who may answer, one per line: Slack member id, then their email address here
            <textarea rows={3} value={who} onChange={(e) => setWho(e.target.value)} placeholder="U012ABC reviewer@example.com" autoComplete="off" />
          </label>
          {saved && !saved.ready && <span className="notice warn">The bot token or the signing secret is not set on this server.</span>}
        </>
      )}

      <div className="row">
        <Button variant="primary" disabled={!dirty || !!hoursError} loading={busy === 'save'} onClick={() => void save()}>Save</Button>
        <Button disabled={dirty || nothing} loading={busy === 'test'} onClick={() => { setResults(undefined); void act('test', async () => setResults((await POST<{ results: Result[] }>('/v1/review-notices/test')).results)) }}>Send a test message</Button>
        {dirty && <span className="small muted">Save before testing.</span>}
      </div>

      {results && (
        <ul className="col" role="status" style={{ margin: 0, padding: 0, listStyle: 'none', gap: 'var(--s2)' }}>
          {results.map((r) => <li key={`${r.channel}:${r.to}`} className={`notice ${r.ok ? 'good' : 'bad'}`}><span className="notice-body">{r.ok ? `Sent to ${r.to}.` : `Not sent to ${r.to}: ${r.error}`}</span></li>)}
        </ul>
      )}

    </div>
  )
}
