import { POST, useGet } from '../api'
import { Button, LinkButton, Icon, Notice } from '../ui'
import { ago, exact, plural, useAct } from '../operate-ui'
import { SAID, peopleWords, reasonWords, trustOf, type People, type TrustWords } from '../judge-words'
import { judgeHref, runTitle, useJudgeRuns, type Judge } from './JudgeBits'
import { Said } from './RunMark'

export function TrustLine({ t }: { t: TrustWords }) {
  return (
    <div className="jd-trust" data-level={t.level}>
      <h2><Icon name={t.icon} size={20} />{t.word}</h2>
      <p>{t.says}</p>
      {t.next && <p className="muted">{t.next}</p>}
    </div>
  )
}

/** How well the judge agrees with people, how well people agree with each other, and the runs where they differ. */
export function JudgeTrust({ j, reload }: { j: Judge; reload: () => void }) {
  const people = useGet<People>(`/v1/judges/${j.id}/people`)
  const { busy, act } = useAct(() => { reload(); people.reload() })
  const runs = useJudgeRuns(j).runs
  const c = j.latest
  const t = trustOf(j)
  const v = j.versions.find((x) => x.version === j.currentVersion)!
  const pw = people.data && peopleWords(people.data)
  const [good, bad] = c ? [c.confusion.pass_pass + c.confusion.pass_fail, c.confusion.fail_pass + c.confusion.fail_fail] : [0, 0]
  // bad work that got through comes first: it is what a judge is there to stop
  const differs = [...(c?.disagreements ?? [])].sort((a, b) => Number(b.human === 'fail') - Number(a.human === 'fail'))
  const unsure = c?.details?.unsureRuns ?? []
  const noted = c?.details?.questions.filter((q) => q.noOnPassed.length || q.noOnFailed.length) ?? []
  const at = (run: string) => judgeHref(j.id, 'try', { run, version: String(c!.version) })
  const check = (
    <Button variant={people.data?.people && (!c || c.olderCriteria) ? 'primary' : 'secondary'} loading={busy === 'check'} onClick={() => act('check', () => POST(`/v1/judges/${j.id}/calibrate`, {}), 'Checked against the marks of people.')}>{c ? 'Check again' : 'Check it against the marks'}</Button>
  )
  return (
    <>
      <section className="jd-section" aria-label="How far to trust it">
        <TrustLine t={t} />
        <div className="row">{check}</div>
        <p className="small muted">A check asks {v.model} about every marked run that this version has not read yet{v.settings.votes > 1 ? `, ${v.settings.votes} times each` : ''}.{c && <> <span title={exact(c.createdAt)}>The last one was {ago(c.createdAt)}, with version {c.version}.</span></>}</p>
      </section>

      {c && (c.samples > 0 || c.unsure > 0) && (
        <section className="jd-section" aria-labelledby="jd-with">
          <h2 id="jd-with">The judge and people</h2>
          <dl className="jd-facts">
            <dt>Good runs it called good</dt><dd>{good ? `${c.confusion.pass_pass} of ${good}` : 'No good run was marked'}</dd>
            <dt>Bad runs it caught</dt><dd>{bad ? `${c.confusion.fail_fail} of ${bad}` : 'No bad run was marked'}</dd>
            {c.unsure > 0 && <><dt>Left to a person</dt><dd>{plural(c.unsure, 'run')} it was not sure about</dd></>}
            {c.unread > 0 && <><dt>Could not be read</dt><dd>{plural(c.unread, 'run')}</dd></>}
          </dl>
        </section>
      )}

      <section className="jd-section" aria-labelledby="jd-people">
        <h2 id="jd-people">People and each other</h2>
        {pw?.low ? <Notice tone="warn">{pw.says}</Notice> : <p>{pw?.says ?? (people.error ? 'This could not be loaded.' : 'Loading')}</p>}
        {!!people.data?.cannotTell && <p className="small muted">{plural(people.data.cannotTell, 'mark')} said cannot tell.</p>}
      </section>

      {c && differs.length + unsure.length > 0 && (
        <section className="jd-section" aria-labelledby="jd-differ">
          <h2 id="jd-differ">Where they differ ({differs.length + unsure.length})</h2>
          <ul className="jd-rows">
            {[...differs, ...unsure.map((u) => ({ ...u, judge: 'unsure' as const }))].map((d) => (
              <li key={d.runId}>
                <div className="jd-what">
                  <b>{runTitle(runs, d.runId)}</b>
                  <span>People said <Said look={{ ...SAID[d.human], tone: undefined }} />, the judge said <Said look={{ ...SAID[d.judge], tone: undefined }} /></span>
                  {d.reason && <span className="small muted">{reasonWords(d.reason)}</span>}
                </div>
                <span className="row"><LinkButton size="sm" href={at(d.runId)}>See its answers</LinkButton><LinkButton size="sm" variant="quiet" href={`#/runs/${d.runId}?box=${encodeURIComponent(j.nodeId)}`}>Open the run</LinkButton></span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {c && (
        <details className="jd-more">
          <summary>More about this check</summary>
          <div className="jd-section">
            {noted.length > 0 && (
              <>
                <h3>What each question did</h3>
                <ul className="jd-rows">{noted.map((q) => (
                  <li key={q.id}><div className="jd-what"><span>{q.question}</span>
                    <span className="small muted">Said no to {plural(q.noOnFailed.length, 'bad run')} and {plural(q.noOnPassed.length, 'good run')}{q.onlyCatch.length > 0 && `. Without it ${q.onlyCatch.length === 1 ? 'one bad run' : `${q.onlyCatch.length} bad runs`} would get through`}.</span></div></li>
                ))}</ul>
              </>
            )}
            {!!c.details?.askWhy && <p className="small">{plural(c.details.askWhy, 'run was', 'runs were')} approved with changes and not counted: a change can be a mistake or a matter of taste. Mark them to count them.</p>}
            {!!c.details?.examplesLeftOut && <p className="small">{plural(c.details.examplesLeftOut, 'marked run is', 'marked runs are')} left out, because the judge sees them as examples.</p>}
            {c.details?.trust && <p className="small">{c.details.trust.note[0]!.toUpperCase() + c.details.trust.note.slice(1)}.</p>}
            {c.kappa !== null && <p className="small">With luck taken out (kappa) its agreement is {c.kappa.toFixed(2)}. 1 is perfect, 0 is guessing.</p>}
            {people.data?.alpha != null && <p className="small">Between people the same kind of number (alpha) is {people.data.alpha.toFixed(2)}.</p>}
            {(c.details?.unreadRuns ?? []).map((u) => <p key={u.runId} className="small muted">{u.why}</p>)}
            <p className="small muted">All of this is about runs like the marked ones. It is a measurement, not a promise about other runs.</p>
          </div>
        </details>
      )}
    </>
  )
}
