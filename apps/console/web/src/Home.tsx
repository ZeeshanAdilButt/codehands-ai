import { useGet, when } from './api'
import { browserShell } from './browser-shell'
import type { Step } from './checklist'
import { doStep, useSetup } from './Setup'
import { RunWithOffer } from './RunWith'
import type { ProjectsInfo } from './screens/Projects'
import { Card, Chip, DataTable, EmptyState, Icon, LinkButton, Loading, PageHeader, Skeleton, type Column } from './ui'
import { RunLine, ago, causeWords, dur, plural, short, usd, useStepNames } from './operate-ui'

interface Need { key: string; n: number; tone?: 'w' | 'b' | 'a'; title: string; note: string; href: string }
interface Recent { items: { id: string; workflow: string; status: string; createdAt: string }[]; total: number; counts: Record<string, number>; causes: { cause: string; example?: string; nodeId: string | null; count: number; runIds: string[]; lastSeen: string }[] }

/** The way to a first workflow, in three steps. Every line of the setup list (Settings, Setup) is in one of them, and the first one not done is the button. */
const THREE: { title: string; says: string; ids: string[] }[] = [
  { title: 'Describe the work', says: 'Say in your own words what comes in, what happens to it and what goes out. Ask AI asks about the rest.', ids: ['ai', 'project', 'interview'] },
  { title: 'Read what was built', says: 'You get a picture of the steps, with the parts that need a person marked. Nothing is used until you accept it.', ids: ['generate', 'build'] },
  { title: 'Try it, then switch it on', says: 'Run it on one example, look at the result, and make it live when it is right.', ids: ['run', 'live'] },
]

/** In one browser tab there is no AI until the visitor has put in a key. The sample runs without one, so it comes first. */
function sampleFirst(next: Step | undefined, sample?: boolean): Step | undefined {
  return next?.id === 'ai' && sample ? { ...next, why: 'See a sample first: an order with an unknown product, which stops and asks you. To describe your own work, Ask AI needs an API key of yours. It stays in this browser.', href: '#/workflow/order-intake?test=1', cta: 'Run a sample' } : next
}

function StartHere({ next: first, sample }: { next?: Step; sample?: boolean }) {
  const next = sampleFirst(first, sample)
  const at = next ? THREE.findIndex((g) => g.ids.includes(next.id)) : -1
  return (
    <section className="start" aria-label="Your first workflow">
      {THREE.map((g, i) => (
        <div key={g.title} className={`start-step${i === at ? ' now' : ''}`} aria-current={i === at ? 'step' : undefined}>
          <h2><span>{i < at ? <Icon name="check" size={15} /> : i + 1}</span>{g.title}{i < at && <span className="sr"> (done)</span>}</h2>
          <p>{next && i === at && next.id !== g.ids[g.ids.length - 1] ? next.why : g.says}</p>
          {!next && i === 0 && <Skeleton h={36} w={160} />}{next && i === at && <span className="row"><LinkButton variant="primary" href={next.href} onClick={doStep(next)}>{next.cta}</LinkButton>{i === 0 && (sample && first?.id === 'ai' ? <LinkButton variant="quiet" href={first.href}>{first.cta}</LinkButton> : <LinkButton variant="quiet" href="#/blueprints">Start from a blueprint</LinkButton>)}</span>}
        </div>
      ))}
    </section>
  )
}

/** Runs of the last seven days, newest first. The time is cut to the hour, so the address stays the same between refreshes. */
const weekUrl = () => `/v1/run-list?${new URLSearchParams({ mode: 'live,test', limit: '200', from: new Date(Math.floor((Date.now() - 7 * 86400e3) / 3600e3) * 3600e3).toISOString() })}`

/**
 * The first screen. What needs me now, what failed and why, and how each workflow is running. A workspace with no run yet gets
 * three plain steps to its first workflow in place of empty lists.
 */
export function Home({ projects, owner }: { projects?: ProjectsInfo; owner: boolean }) {
  const week = useGet<Recent>(weekUrl(), { every: 15000 })
  const reviews = useGet<any[]>('/v1/reviews', { every: 10000 })
  const alerts = useGet<any[]>('/v1/alerts?limit=50', { every: 20000 })
  const proposals = useGet<any[]>('/v1/prompt-proposals', { every: 30000 })
  const { steps, listed, loaded: stepsLoaded, next, desktop, builder, interviews, clients, workflows, runs, about } = useSetup(owner, projects)

  const w = week.data
  const failed = w?.counts.failed ?? 0
  const unseen = (alerts.data ?? []).filter((a) => !a.acknowledged)
  const pending = (proposals.data ?? []).filter((p) => p.status === 'pending')
  const broken = (clients.data ?? []).filter((c) => !c.ok)
  const oldest = [...(reviews.data ?? [])].sort((a, b) => a.askedAt.localeCompare(b.askedAt))
  const needs: Need[] = [
    ...(unseen.length ? [{ key: 'al', n: unseen.length, tone: 'b' as const, title: `${unseen.length === 1 ? 'alert' : 'alerts'} not seen yet`, note: unseen[0].message, href: '#/alerts' }] : []),
    ...(pending.length ? [{ key: 'pp', n: pending.length, tone: 'a' as const, title: `prompt ${pending.length === 1 ? 'proposal' : 'proposals'} to look at`, note: 'A suggested rewrite, already tried on your test cases', href: '#/proposals' }] : []),
    ...(broken.length ? [{ key: 'bk', n: broken.length, tone: 'w' as const, title: `client ${broken.length === 1 ? 'folder has' : 'folders have'} an error`, note: `Start with ${broken[0].name}`, href: `#/clients/${broken[0].name}` }] : []),
  ]
  const needsLoaded = reviews.data && alerts.data
  // a number that never came must not read as one that is still on its way
  const unread = [week, reviews, alerts].some((x) => x.data === undefined && x.error)
  const name = useStepNames(oldest.slice(0, 4).map((r) => r.workflow).concat((w?.items ?? []).filter((r) => r.status === 'failed').map((r) => r.workflow)))
  const stepName = (id: string) => (w?.items ?? []).map((r) => name(r.workflow, id)).find((x) => x !== id) ?? id

  const byFlow = new Map<string, Recent['items']>()
  for (const r of w?.items ?? []) byFlow.set(r.workflow, [...(byFlow.get(r.workflow) ?? []), r])
  const wfRows = [...(workflows.data ?? [])].sort((a, b) => (b.summary?.runs ?? 0) - (a.summary?.runs ?? 0)).slice(0, 8)
  // the menu and the list call a workflow by its folder, which can differ from the name it runs under
  const nameOf = (x: { name: string }) => (clients.data ?? []).find((c) => c.workflow === x.name)?.name ?? x.name
  // the last three columns count live runs only; the week line and the header above also count test runs
  const cols: Column<any>[] = [
    { key: 'name', header: 'Workflow', primary: true, sort: nameOf, cell: nameOf },
    { key: 'line', header: 'Runs this week, newest at the right', phone: 'wide', cell: (x) => (byFlow.get(x.name)?.length ? <RunLine runs={byFlow.get(x.name)!} max={48} /> : <span className="muted">None this week</span>) },
    { key: 'live', header: 'Version', phone: 'end', cell: (x) => (x.labels.live ? <span className="op-quiet">Live</span> : <Chip>Not live</Chip>) },
    { key: 'runs', header: 'Live runs', align: 'right', sort: (x) => x.summary.runs, cell: (x) => x.summary.runs },
    { key: 'ok', header: 'Live success', align: 'right', sort: (x) => x.summary.successRate, cell: (x) => (x.summary.successRate === null ? <span className="muted">Too few</span> : `${Math.round(x.summary.successRate * 100)}%`) },
    { key: 'cost', header: 'Live cost', align: 'right', sort: (x) => x.summary.costUsd, cell: (x) => usd(x.summary.costUsd) },
  ]
  const openIv = (interviews.data ?? []).filter((i) => i.phase !== 'generated').slice(0, 3)
  // a workspace where nothing has run has nothing to list: it gets the way to its first workflow and no empty tables
  const fresh = runs.data?.length === 0 && !reviews.data?.length

  const waiting = reviews.data?.length ?? 0
  const line = !needsLoaded || !w ? (unread ? 'The numbers could not be loaded.' : 'Loading the numbers') : fresh ? 'Nothing has run here yet.' : `${waiting ? `${plural(waiting, 'review')} ${waiting === 1 ? 'waits' : 'wait'} for you.` : 'Nothing waits for you.'} ${w.total ? `${failed ? failed.toLocaleString() : 'None'} of ${plural(w.total, 'run')} failed this week.` : 'No runs this week.'}`

  // the rest of the setup is under Settings: Home shows the way only while there is nothing else to show
  const sample = !!browserShell() && !!workflows.data?.some((w) => w.name === 'order-intake')
  const setup = !fresh || !listed ? null : !stepsLoaded ? (builder ? <StartHere /> : <Skeleton h={64} />) : next && (builder ? <StartHere next={next} sample={sample} /> : (
    <section className="next-step" aria-label="Next step">
      <div className="col" style={{ gap: 0 }}><b>{next.title}</b><p>{next.why}</p></div>
      <LinkButton variant="primary" href={next.href} onClick={doStep(next)}>{next.cta}</LinkButton>
    </section>
  ))

  return (
    <>
      <PageHeader title={about.data?.demo ? <>Home <Chip>Demo data</Chip></> : 'Home'} description={line}
        actions={!fresh && (waiting ? <LinkButton variant="primary" href="#/review">Start reviewing</LinkButton> : builder ? <LinkButton variant="primary" href="#/ask">Build a workflow</LinkButton> : undefined)} />

      {builder && owner && <RunWithOffer />}
      {setup}

      {!(fresh && !needs.length) && (
        <div className="home-grid">
          <Card title="Needs you" flush>
            {!needsLoaded ? <Loading what="what needs you" /> : needs.length === 0 && !waiting ? (
              <EmptyState title="Nothing needs you">Reviews, alerts and prompt proposals show up here when there is something to decide.</EmptyState>
            ) : (
              <div>
                {waiting > 0 && <a className="need" href="#/review"><span className="need-n" data-tone="a">{waiting}</span><span className="need-body"><b>{waiting === 1 ? 'review waits' : 'reviews wait'} for an answer</b></span><Icon name="chevronRight" size={16} /></a>}
                {oldest.slice(0, 4).map((r) => (
                  <a key={r.id} className="need sub" href={`#/review/${r.id}`}><span /><span className="need-body"><b>{r.question}</b></span><span className="when">{r.customer ? `${r.customer}, ` : ''}{dur(Date.now() - new Date(r.askedAt).getTime())}</span></a>
                ))}
                {needs.map((n) => (
                  <a key={n.key} className="need" href={n.href}><span className="need-n" data-tone={n.tone}>{n.n}</span><span className="need-body"><b>{n.title}</b><span title={n.note}>{n.note}</span></span><Icon name="chevronRight" size={16} /></a>
                ))}
              </div>
            )}
          </Card>

          <Card title="What failed this week" flush actions={failed > 0 && <LinkButton size="sm" variant="quiet" href="#/runs?status=failed&range=7d">See {failed === 1 ? 'it' : `all ${failed}`}</LinkButton>}>
            {!w ? <Loading what="this week's runs" /> : !w.causes.length ? <EmptyState title="Nothing failed">{w.total ? `All ${plural(w.total, 'run')} this week went through or are still going.` : 'No runs this week.'}</EmptyState> : (
              <div>{w.causes.slice(0, 5).map((c) => (
                <a key={`${c.nodeId}|${c.cause}`} className="need" href={`#/runs/${c.runIds[0]}`} title={`Open the latest, run ${short(c.runIds[0])}`}><span className="need-n" data-tone="b">{c.count}</span><span className="need-body"><b style={{ fontWeight: 400 }}>{causeWords(c)}</b><span>{c.nodeId ? `At ${stepName(c.nodeId)}, last` : 'Last'} {ago(c.lastSeen)}</span></span><Icon name="chevronRight" size={16} /></a>
              ))}</div>
            )}
          </Card>
        </div>
      )}

      {!(fresh && !wfRows.length) && (
        <Card title="Workflows" actions={<LinkButton size="sm" href="#/workflows" variant="quiet">All workflows</LinkButton>} flush>
          {!workflows.data ? <Loading what="your workflows" /> : (
            <DataTable caption="Workflows with the most runs" columns={cols} rows={wfRows} rowKey={(x) => x.name} rowHref={(x) => `#/workflow/${x.name}`}
              empty={builder
                ? <EmptyState title="No workflow yet" action={<LinkButton size="sm" href="#/ask">Describe one to Ask AI</LinkButton>}>A workflow takes one kind of work through its steps. Describe the work, or start from a blueprint.</EmptyState>
                : <EmptyState title="No workflow yet">Workflows are built in the console on your own machine and appear here once they are sent to this server.</EmptyState>} />
          )}
        </Card>
      )}

      {builder && openIv.length > 0 && (
        <Card title="Conversations to finish" flush actions={<LinkButton size="sm" variant="quiet" href="#/ask">Open Ask AI</LinkButton>}>
          <div className="list">{openIv.map((i) => (
            <a key={i.id} className="list-item" href={`#/ask/${i.id}`}><b>{i.title}</b><span className="small muted">{i.known} of {i.topics} topics known, {ago(i.updatedAt)}</span></a>
          ))}</div>
        </Card>
      )}
      {desktop && projects!.recent.length > 1 && (
        <Card title="Recent projects" flush actions={<LinkButton size="sm" variant="quiet" href="#/projects">All projects</LinkButton>}>
          <div className="list">{projects!.recent.slice(0, 4).map((p) => (
            <a key={p.root} className="list-item" href="#/projects"><b title={p.root}>{p.name}</b><span className="small muted">{projects!.current?.root === p.root ? 'Open now' : when(p.lastOpened)}</span></a>
          ))}</div>
        </Card>
      )}
    </>
  )
}
