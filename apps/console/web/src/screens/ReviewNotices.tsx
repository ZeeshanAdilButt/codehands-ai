import { useState } from 'react'
import { POST, PUT, type Loaded } from '../api'
import { Spinner } from '../ui'
import { Async, Section, Tag, ago, exact, useAct } from '../operate-ui'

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
  return (
    <Section id="notices" title="Tell reviewers" hint="When a run stops to wait for a person, send an email or a Slack message with a link to the review. The message holds no data from the run, and answering needs a sign-in, unless you allow email links or Slack buttons below. Test runs are not announced.">
      <Async state={state} what="review notices" rows={3}>{() => <Form view={state.data!} reload={state.reload} />}</Async>
    </Section>
  )
}

/** What Save sends about email links. With links off the hours stay as stored, so they can always be switched off. */
export function linkPatch(links: boolean, hours: number): { answerLinks: boolean; linkHours?: number } | { error: string } {
  if (!links) return { answerLinks: false }
  if (!Number.isInteger(hours) || hours < 1 || hours > 168) return { error: 'Hours a link works must be a whole number from 1 to 168.' }
  return { answerLinks: true, linkHours: hours }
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
    <div className="col" style={{ gap: 'var(--s3)' }}>
      {!view.mailConfigured && <div className="notice warn">No mail server is set up, so no email can be sent. Set SMTP_URL where the server runs and restart it. Slack works without it.</div>}
      {view.linkLocalOnly && <div className="notice warn">The link in a message starts with {view.linkBase}, so it opens only on the computer this server runs on. To tell other people, run it where they can reach it and set AP_CONSOLE_URL to that address.</div>}

      <label className="row"><input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} /> <span>Send a notice when a run waits for a person</span></label>

      <label className="field">Email these addresses (one per line). Each person needs a sign-in here to answer.
        <textarea rows={3} value={emails} onChange={(e) => setEmails(e.target.value)} placeholder="reviewer@example.com" autoComplete="off" />
      </label>
      {view.people.length > 0 && <div className="row"><button className="sm" onClick={addPeople}>Add the people who can sign in to this workspace</button></div>}

      <label className="row"><input type="checkbox" checked={links} disabled={!links && !!view.answerLinksUnavailable} onChange={(e) => setLinks(e.target.checked)} /> <span>Let reviewers answer from the email</span></label>
      <span className="small muted">Anyone who gets hold of the link can see the data to check and answer as that person until it is used or expires. No password or second step is asked.</span>
      {view.answerLinksUnavailable && <span className="small muted">Not available: {view.answerLinksUnavailable}.</span>}
      {links && (
        <label className="field">Hours a link works (1 to 168)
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
          {view.slack.configured ? <Tag tone="g">Slack is set up</Tag> : <Tag tone="b">The saved webhook cannot be read</Tag>}
          <span className="muted">{view.slack.from === 'env' ? `Read from ${view.slack.envName}.` : 'Kept in the secret store and never shown again.'}</span>
          <button className="sm quiet" disabled={busy === 'remove'} onClick={removeHook}>Remove the webhook</button>
        </div>
      )}

      <label className="row"><input type="checkbox" checked={buttons} disabled={!buttons && !!view.slackButtonsUnavailable} onChange={(e) => setButtons(e.target.checked)} /> <span>Let reviewers answer from buttons in a Slack channel</span></label>
      <span className="small muted">Everyone in the channel sees the question and the data to check. Only the people listed here can answer, and no password or second step is asked.</span>
      {view.slackButtonsUnavailable && <span className="small muted">Not available: {view.slackButtonsUnavailable}.</span>}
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
        <button className="pri" disabled={!dirty || !!hoursError || busy === 'save'} onClick={() => void save()}>{busy === 'save' ? <Spinner /> : 'Save'}</button>
        <button disabled={dirty || nothing || busy === 'test'} onClick={() => { setResults(undefined); void act('test', async () => setResults((await POST<{ results: Result[] }>('/v1/review-notices/test')).results)) }}>{busy === 'test' ? <><Spinner /> Sending</> : 'Send a test message'}</button>
        {dirty && <span className="small muted">Save before testing.</span>}
      </div>

      {results && (
        <ul className="col" role="status" style={{ margin: 0, padding: 0, listStyle: 'none', gap: 'var(--s2)' }}>
          {results.map((r) => <li key={`${r.channel}:${r.to}`} className={`notice ${r.ok ? 'good' : 'bad'}`}><span className="notice-body">{r.ok ? `Sent to ${r.to}.` : `Not sent to ${r.to}: ${r.error}`}</span></li>)}
        </ul>
      )}

      {view.failures.length > 0 && (
        <div className="col" style={{ gap: 4 }}>
          <b className="small">Notices that did not arrive</b>
          {view.failures.map((f) => <span key={`${f.reviewId}:${f.channel}:${f.recipient}`} className="small op-wrap" title={exact(f.at)}>{f.channel === 'slack' ? 'Slack' : f.recipient}, {ago(f.at)}: {f.error}{f.attempts >= 5 ? ' (given up)' : ''} <a href={`#/review/${f.reviewId}`}>See the review</a></span>)}
        </div>
      )}
    </div>
  )
}
