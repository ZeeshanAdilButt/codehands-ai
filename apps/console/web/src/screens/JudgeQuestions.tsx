import { useState } from 'react'
import { ApiError, POST } from '../api'
import { Button, Chip, LinkButton, Notice, Textarea, toast } from '../ui'
import { Confirm, ago, exact, plural, short, useAct } from '../operate-ui'
import { SAID, changedWords, placeWords, refusedUse, type Verdict, type Version } from '../judge-words'
import { judgeHref, runTitle, useJudgeRuns, type Judge } from './JudgeBits'
import { EditJudge } from './JudgeForm'
import { Said } from './RunMark'

/** What the judge asks now, and its versions: compare one, use it, or go back to it. */
export function JudgeQuestions({ j, reload }: { j: Judge; reload: () => void }) {
  const now = j.versions.find((v) => v.version === j.currentVersion)!
  const [edit, setEdit] = useState<Version>()
  return (
    <>
      <section className="jd-section" aria-labelledby="jd-asks">
        <div className="jd-head"><h2 id="jd-asks">{now.kind === 'plain' ? 'What it is asked' : now.kind === 'sources' ? 'What it checks' : 'What it asks'}</h2>{now.kind !== 'sources' && <Button onClick={() => setEdit(now)}>{now.kind === 'plain' ? 'Change the prompt' : 'Change the questions'}</Button>}</div>
        <Content v={now} />
      </section>
      <section className="jd-section" aria-labelledby="jd-versions">
        <h2 id="jd-versions">Versions</h2>
        <ul className="jd-rows">{j.versions.map((v) => <VersionRow key={v.version} j={j} v={v} now={now} was={j.versions.find((x) => x.version === v.version - 1)} onEdit={() => setEdit(v)} reload={reload} />)}</ul>
      </section>
      {edit && <EditJudge j={j} from={edit} onClose={() => setEdit(undefined)} onSaved={() => { setEdit(undefined); reload() }} />}
    </>
  )
}

function Content({ v }: { v: Version }) {
  const s = v.settings
  const reads = v.kind === 'plain' ? '' : `Reads ${placeWords(s.text) ? `the ${placeWords(s.text)}` : 'all that the step made'}${s.about && v.kind === 'checklist' ? `, with ${placeWords(s.about) ? `the ${placeWords(s.about)}` : 'what came in'} beside it` : ''}${s.as ? `, as ${s.as}` : ''}. `
  return (
    <>
      {v.kind === 'checklist' ? (
        <ul className="jd-questions">{v.checks.map((c) => <li key={c.id}><span>{c.question}</span><span className="small muted">{c.must ? 'Must be met' : 'Only warns'}{c.needsQuote ? ', a yes needs a quote' : ''}</span></li>)}</ul>
      ) : v.kind === 'sources' ? <p>Takes every claim of the text and looks for it in the {placeWords(s.passages ?? '') || 'sources'} the run kept. A claim that is not there makes the text bad.</p>
        : <pre className="jd-text">{v.prompt}</pre>}
      <p className="small muted">{reads}Asks {v.model}{s.otherModels.length ? ` and ${s.otherModels.join(', ')}` : ''}{s.votes > 1 ? `, ${s.votes} times` : ''}{v.examples.length ? `, with ${plural(v.examples.length, 'example')}` : ''}.</p>
    </>
  )
}

interface Side { version: number; agreement: number | null; decided: number; unsure: number }
interface Versus { runs: number; examplesLeftOut: number; a: Side; b: Side; flips: { runId: string; human: 'pass' | 'fail'; a: Verdict; b: Verdict; right: 'a' | 'b' | null }[]; unreadRuns: { runId: string; why: string }[] }

function VersionRow({ j, v, now, was, onEdit, reload }: { j: Judge; v: Version; now: Version; was?: Version; onEdit: () => void; reload: () => void }) {
  const used = v.version === now.version
  const [open, setOpen] = useState<'look' | 'compare'>()
  const [asking, setAsking] = useState(false)
  const toggle = (x: 'look' | 'compare') => setOpen(open === x ? undefined : x)
  const use = v.draft ? 'Use it' : 'Go back to it'
  return (
    <li>
      <div className="jd-what">
        <span className="row"><b>Version {v.version}</b>{used ? <Chip plain>In use</Chip> : v.draft ? <Chip tone="a" plain>Draft</Chip> : null}</span>
        <span className="small">{changedWords(was, v)}</span>
        <span className="small muted" title={exact(v.createdAt)}>Written {ago(v.createdAt)}{v.createdBy ? ` by ${v.createdBy}` : ''}{v.usedAt && v.version > 1 && <span title={exact(v.usedAt)}>, used since {ago(v.usedAt)}{v.usedBy && v.usedBy !== v.createdBy ? ` by ${v.usedBy}` : ''}</span>}</span>
      </div>
      {!used && (
        <span className="row">
          <Button size="sm" variant="quiet" aria-expanded={open === 'look'} onClick={() => toggle('look')}>Look at it</Button>
          <LinkButton size="sm" variant="quiet" href={judgeHref(j.id, 'try', { version: String(v.version) })}>Try it</LinkButton>
          <Button size="sm" aria-expanded={open === 'compare'} onClick={() => toggle('compare')}>Compare</Button>
          <Button size="sm" variant={v.draft ? 'primary' : 'secondary'} onClick={() => setAsking(true)}>{use}</Button>
        </span>
      )}
      {open === 'look' && <div className="jd-wide jd-section"><Content v={v} />{v.kind !== 'sources' && <div className="row"><Button size="sm" onClick={onEdit}>Start a new draft from it</Button></div>}</div>}
      {open === 'compare' && <div className="jd-wide"><Compare j={j} a={now.version} b={v.version} /></div>}
      {asking && <UseIt j={j} v={v} title={v.draft ? `Use version ${v.version}?` : `Go back to version ${v.version}?`} confirm={use} onDone={(ok) => { setAsking(false); if (ok) reload() }} />}
    </li>
  )
}

/** Both versions on the same marked runs: what changes, and who the person agrees with. */
function Compare({ j, a, b }: { j: Judge; a: number; b: number }) {
  const [r, setR] = useState<Versus>()
  const runs = useJudgeRuns(r?.flips.length ? j : undefined).runs
  const { busy, act } = useAct()
  const ask = () => act('compare', async () => setR(await POST<Versus>(`/v1/judges/${j.id}/compare-versions`, { a, b })))
  if (!r) return <div className="row"><Button size="sm" variant="primary" loading={!!busy} onClick={ask}>Compare with version {a} on the marked runs</Button><span className="small muted">Asks the model only about runs a version has not read yet.</span></div>
  const line = (s: Side) => `Version ${s.version} agreed with people on ${Math.round((s.agreement ?? 0) * s.decided)} of ${s.decided}${s.unsure ? ` and was not sure about ${s.unsure}` : ''}.`
  const better = [r.flips.filter((f) => f.right === 'a').length, r.flips.filter((f) => f.right === 'b').length]
  return !r.runs ? <p>There is no marked run to compare them on. Mark some runs first.</p> : (
    <div className="jd-section">
      <p>{line(r.a)} {line(r.b)}</p>
      <p>{!r.flips.length ? `They say the same about ${r.runs === 1 ? 'the one marked run' : `all ${r.runs} marked runs`}.` : `They differ on ${r.flips.length} of ${plural(r.runs, 'marked run')}: people side with version ${a} on ${better[0]} and with version ${b} on ${better[1]}.`}</p>
      {r.flips.length > 0 && <ul className="jd-rows">{r.flips.map((f) => (
        <li key={f.runId}><div className="jd-what"><b>{runTitle(runs, f.runId)}</b><span>People said {SAID[f.human].word.toLowerCase()}. Version {a} says <Said plain look={{ ...SAID[f.a], tone: undefined }} />, version {b} says <Said plain look={{ ...SAID[f.b], tone: undefined }} />.</span></div>
          <LinkButton size="sm" variant="quiet" href={judgeHref(j.id, 'try', { run: f.runId, version: String(b) })}>See its answers</LinkButton></li>
      ))}</ul>}
      {r.runs < 20 && <p className="small muted">That is on {plural(r.runs, 'run')} only, so a small difference can be luck.</p>}
      {r.unreadRuns.length > 0 && <p className="small muted">{plural(r.unreadRuns.length, 'run')} could not be read.</p>}
    </div>
  )
}

/** Puts a version in use. When it drops what caught a bad run, or a question nobody tried on one, the server asks for a reason. */
function UseIt({ j, v, title, confirm, onDone }: { j: Judge; v: Version; title: string; confirm: string; onDone: (ok: boolean) => void }) {
  const [busy, setBusy] = useState(false)
  const [lost, setLost] = useState<{ runs: string[]; untried: boolean }>()
  const [reason, setReason] = useState('')
  const use = async () => {
    setBusy(true)
    try {
      const r = await POST<{ warnings: string[] }>(`/v1/judges/${j.id}/versions/${v.version}/use`, reason.trim() ? { reason: reason.trim() } : {})
      toast([`Version ${v.version} is in use.`, ...r.warnings].join(' '))
      onDone(true)
    } catch (e) {
      const why = e instanceof ApiError && e.status === 409 ? refusedUse(e.message) : undefined
      if (why) setLost(why)
      else toast((e as Error).message, true)
      setBusy(false)
    }
  }
  return (
    <Confirm title={title} confirm={lost ? 'Use it anyway' : confirm} busy={busy} disabled={!!lost && !reason.trim()} onConfirm={use} onCancel={() => onDone(false)}>
      {!lost ? <p>From now on the judge works with version {v.version}. Nothing is lost: version {j.currentVersion} stays in the list, and you can go back to it.</p> : (
        <>
          <Notice tone="warn">
            {lost.runs.length > 0 && <>What this version drops or changes was all that caught {lost.runs.length === 1 ? 'a bad run' : `${lost.runs.length} bad runs`}: {lost.runs.map((id, i) => <span key={id}>{i > 0 && ', '}<a href={`#/runs/${id}`}>run {short(id)}</a></span>)}. Nothing shows that version {v.version} would catch {lost.runs.length === 1 ? 'it' : 'them'}. </>}
            {lost.untried && <>{lost.runs.length > 0 ? 'It also drops or changes a question' : 'This version drops or changes a question'} that no version was tried with on a marked bad run, so nobody knows what it catches.</>}
          </Notice>
          <label className="field">Why is that all right?<Textarea rows={2} autoFocus value={reason} onChange={(e) => setReason(e.target.value)} placeholder="The new question covers it" /></label>
          <p className="small muted">Your reason is written down. To be sure instead, close this and {lost.runs.length > 0 ? 'compare the versions' : 'check the judge against the marks'} first.</p>
        </>
      )}
    </Confirm>
  )
}
