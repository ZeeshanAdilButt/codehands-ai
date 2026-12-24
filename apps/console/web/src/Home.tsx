import { useContext } from 'react'
import { Hosted, getTenant, useGet, when } from './api'
import { aiReady, checklist, homeState, isLive, nextStep, serverChecklist, stepNumber, wantedConnections, type HomeFacts, type Step } from './checklist'
import type { ProjectsInfo } from './screens/Projects'
import { Card, Chip, DataTable, EmptyState, Icon, LinkButton, PageHeader, Skeleton, SkeletonLines, type Column } from './ui'
import { RunLine, ago, causeWords, dur, plural, short, usd, useStepNames } from './operate-ui'

interface Need { key: string; n: number; tone?: 'w' | 'b' | 'a'; title: string; note: string; href: string }
interface Recent { items: { id: string; workflow: string; status: string; createdAt: string }[]; total: number; counts: Record<string, number>; causes: { cause: string; nodeId: string | null; count: number; runIds: string[]; lastSeen: string }[] }

/** The server owner's steps for the current workspace, from the /v1 routes. Undefined until everything has answered. */
function useServerSteps(on: boolean, workflows: any[] | undefined): Step[] | undefined {
  const target = (workflows?.find((w) => w.labels.live) ?? workflows?.[0])?.name
  const spaces = useGet<any[]>(on ? '/v1/workspaces' : null)
  const flow = useGet<any>(on && target ? `/v1/workflows/${encodeURIComponent(target)}` : null, { every: 15000 })
  const components = useGet<any[]>(on ? '/v1/components' : null)
  const connections = useGet<any[]>(on ? '/v1/connections' : null, { every: 15000 })
  const members = useGet<any[]>(on ? '/v1/members' : null)
  const invites = useGet<any[]>(on ? '/v1/invitations' : null)
  if (!on || !workflows || !spaces.data || !components.data || !connections.data || !members.data || !invites.data || (target && !flow.data)) return undefined
  const tenant = getTenant()
  return serverChecklist({
    hasWorkspace: spaces.data.length > 0,
    imported: !!target,
    wanted: wantedConnections(flow.data?.ir, components.data),
    connected: connections.data.filter((x) => x.env === 'live').map((x) => x.name),
    live: workflows.some((w) => w.labels.live),
    invited: [...members.data, ...invites.data].some((x) => x.tenantId === tenant && String(x.role).startsWith('client-')),
  })
}

/** A step is done by going somewhere, or by an action of the frame around the screen. */
const doStep = (s: Step) => (e: React.MouseEvent) => {
  if (!s.event) return
  e.preventDefault()
  dispatchEvent(new CustomEvent(s.event))
}

/** The checklist in three plain steps. Every line of it is in one of them, and the first line not done says what to do now. */
const THREE: { title: string; says: string; ids: string[] }[] = [
  { title: 'Describe the work', says: 'Say in your own words what comes in, what happens to it and what goes out. Ask AI asks about the rest.', ids: ['ai', 'project', 'interview'] },
  { title: 'Read what was built', says: 'You get a picture of the steps, with the parts that need a person marked. Nothing is used until you accept it.', ids: ['generate', 'build'] },
  { title: 'Try it, then switch it on', says: 'Run it on one example, look at the result, and make it live when it is right.', ids: ['run', 'live'] },
]

function StartHere({ steps, next }: { steps: Step[]; next: Step }) {
  const at = THREE.findIndex((g) => g.ids.includes(next.id))
  return (
    <section className="start" aria-label="Your first workflow">
      {THREE.map((g, i) => (
        <div key={g.title} className={`start-step${i === at ? ' now' : ''}`} aria-current={i === at ? 'step' : undefined}>
          <h2><span>{i < at ? <Icon name="check" size={15} /> : i + 1}</span>{g.title}{i < at && <span className="sr"> (done)</span>}</h2>
          <p>{i === at && next.id !== g.ids[g.ids.length - 1] ? next.why : g.says}</p>
          {i === at && <span className="row"><LinkButton variant="primary" href={next.href} onClick={doStep(next)}>{next.cta}</LinkButton>{i === 0 && <LinkButton variant="quiet" href="#/blueprints">Start from a blueprint</LinkButton>}</span>}
        </div>
      ))}
      <AllSteps steps={steps} next={next} />
    </section>
  )
}

function AllSteps({ steps, next }: { steps: Step[]; next: Step }) {
  return (
    <details className="start-foot">
      <summary>Next step, {stepNumber(steps, next)} of {steps.length}: {next.title}</summary>
      <ol>{steps.map((s) => <li key={s.id} className={s.done ? 'done' : undefined}>{s.done || s === next ? s.title : <a href={s.href} onClick={doStep(s)}>{s.title}</a>}{s.done && ' (done)'}</li>)}</ol>
    </details>
  )
}

/** Runs of the last seven days, newest first. The time is cut to the hour, so the address stays the same between refreshes. */
const weekUrl = () => `/v1/run-list?${new URLSearchParams({ mode: 'live,test', limit: '200', from: new Date(Math.floor((Date.now() - 7 * 86400e3) / 3600e3) * 3600e3).toISOString() })}`

/**
 * The first screen. What needs me now, what failed and why, and how each workflow is running. A workspace with no run yet gets
 * three plain steps to its first workflow in place of empty lists.
 */
export function Home({ projects, owner }: { projects?: ProjectsInfo; owner: boolean }) {
  const hosted = useContext(Hosted)
  const ai = useGet<any>(hosted ? null : '/api/ai')
  const interviews = useGet<any[]>(hosted ? null : '/api/interviews', { every: 15000 })
  const clients = useGet<any[]>(hosted ? null : '/api/clients', { every: 15000 })
  const workflows = useGet<any[]>('/v1/workflows', { every: 15000 })
  const runs = useGet<any[]>('/v1/runs?limit=1', { every: 15000 })
  const week = useGet<Recent>(weekUrl(), { every: 15000 })
  const reviews = useGet<any[]>('/v1/reviews', { every: 10000 })
  const alerts = useGet<any[]>('/v1/alerts?limit=50', { every: 20000 })
  const proposals = useGet<any[]>('/v1/prompt-proposals', { every: 30000 })
  const about = useGet<any>(hosted ? null : '/api/about')
  const desktop = !!projects?.enabled

  const state = hosted ? 'no-builder' : homeState({ ai, interviews, clients, workflows, runs })
  const loaded = state === 'ready'
  const builder = state !== 'no-builder'
  const deployed = new Set((workflows.data ?? []).map((w) => w.name))
  const facts: HomeFacts = {
    aiReady: aiReady(ai.data?.providers),
    desktop,
    hasProject: desktop ? !!projects?.current : !!about.data && !about.data.demo,
    live: isLive({ desktop, demo: !!about.data?.demo, workflows: workflows.data ?? [], folders: (clients.data ?? []).map((c) => c.workflow) }),
    interviews: interviews.data?.length ?? 0,
    generated: Math.max((interviews.data ?? []).filter((i) => i.phase === 'generated').length, clients.data?.length ?? 0),
    builtBox: (clients.data ?? []).some((c) => c.built > 0 || (c.needsCode === 0 && c.boxes > 0)),
    ranSample: (clients.data ?? []).some((c) => deployed.has(c.workflow)) && (runs.data?.length ?? 0) > 0,
    runTarget: clients.data?.[0]?.workflow ?? workflows.data?.[0]?.name,
  }
  const serverSteps = useServerSteps(hosted && owner, workflows.data)
  // only the owner makes workspaces: anybody else picks one in the sidebar
  const steps = builder ? checklist(facts).map((s) => (s.event && !owner ? { ...s, event: undefined, cta: 'Choose a workspace' } : s)) : serverSteps ?? []
  const listed = builder || (hosted && owner)
  const stepsLoaded = builder ? loaded && !!about.data : !!serverSteps
  const next = stepsLoaded ? nextStep(steps) : undefined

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
  const name = useStepNames(oldest.slice(0, 4).map((r) => r.workflow).concat((w?.items ?? []).filter((r) => r.status === 'failed').map((r) => r.workflow)))
  const stepName = (id: string) => (w?.items ?? []).map((r) => name(r.workflow, id)).find((x) => x !== id) ?? id

  const byFlow = new Map<string, Recent['items']>()
  for (const r of w?.items ?? []) byFlow.set(r.workflow, [...(byFlow.get(r.workflow) ?? []), r])
  const wfRows = [...(workflows.data ?? [])].sort((a, b) => (b.summary?.runs ?? 0) - (a.summary?.runs ?? 0)).slice(0, 8)
  const cols: Column<any>[] = [
    { key: 'name', header: 'Workflow', primary: true, sort: (x) => x.name, cell: (x) => x.name },
    { key: 'line', header: 'Runs this week, newest at the right', phone: 'wide', cell: (x) => (byFlow.get(x.name)?.length ? <RunLine runs={byFlow.get(x.name)!} max={48} /> : <span className="muted">None this week</span>) },
    { key: 'live', header: 'Version', phone: 'end', cell: (x) => (x.labels.live ? <span className="op-quiet">Live</span> : <Chip>Not live</Chip>) },
    { key: 'runs', header: 'All runs', align: 'right', sort: (x) => x.summary.runs, cell: (x) => x.summary.runs },
    { key: 'ok', header: 'Success', align: 'right', sort: (x) => x.summary.successRate, cell: (x) => (x.summary.successRate === null ? <span className="muted">Too few</span> : `${Math.round(x.summary.successRate * 100)}%`) },
    { key: 'cost', header: 'Cost', align: 'right', sort: (x) => x.summary.costUsd, cell: (x) => usd(x.summary.costUsd) },
  ]
  const openIv = (interviews.data ?? []).filter((i) => i.phase !== 'generated').slice(0, 3)
  // a workspace where nothing has run has nothing to list: it gets the way to its first workflow and no empty tables
  const fresh = runs.data?.length === 0 && !reviews.data?.length

  const waiting = reviews.data?.length ?? 0
  const line = !needsLoaded || !w ? 'Loading the numbers' : fresh ? 'Nothing has run here yet.' : `${waiting ? `${plural(waiting, 'review')} ${waiting === 1 ? 'waits' : 'wait'} for you.` : 'Nothing waits for you.'} ${w.total ? `${failed ? failed.toLocaleString() : 'None'} of ${plural(w.total, 'run')} failed this week.` : 'No runs this week.'}`

  // in a workspace that is running, what needs a person comes before what is left to set up
  const setup = !listed ? null : !stepsLoaded ? (fresh ? <Skeleton h={180} /> : null) : next && (fresh && builder ? <StartHere steps={steps} next={next} /> : (
    <section className="next-step" aria-label="Next step">
      <div className="col" style={{ gap: 0 }}><b>{next.title}</b><p>Next step, {stepNumber(steps, next)} of {steps.length}. {next.why}</p></div>
      <LinkButton variant={fresh ? 'primary' : 'secondary'} href={next.href} onClick={doStep(next)}>{next.cta}</LinkButton>
    </section>
  ))

  return (
    <>
      <PageHeader title={about.data?.demo ? <>Home <Chip>Demo data</Chip></> : 'Home'} description={line}
        actions={!fresh && (waiting ? <LinkButton variant="primary" href="#/review">Start reviewing</LinkButton> : builder && !next ? <LinkButton variant="primary" href="#/ask">Build a workflow</LinkButton> : undefined)} />

      {fresh && setup}

      {!(fresh && !needs.length) && (
        <div className="home-grid">
          <Card title="Needs you" flush>
            {!needsLoaded ? <div className="loading"><SkeletonLines n={4} /></div> : needs.length === 0 && !waiting ? (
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
            {!w ? <div className="loading"><SkeletonLines n={4} /></div> : !w.causes.length ? <EmptyState title="Nothing failed">{w.total ? `All ${plural(w.total, 'run')} this week went through or are still going.` : 'No runs this week.'}</EmptyState> : (
              <div>{w.causes.slice(0, 5).map((c) => (
                <a key={`${c.nodeId}|${c.cause}`} className="need" href={`#/runs/${c.runIds[0]}`} title={`Open the latest, run ${short(c.runIds[0])}`}><span className="need-n" data-tone="b">{c.count}</span><span className="need-body"><b style={{ fontWeight: 400 }}>{causeWords(c.cause)}</b><span>{c.nodeId ? `At ${stepName(c.nodeId)}, last` : 'Last'} {ago(c.lastSeen)}</span></span><Icon name="chevronRight" size={16} /></a>
              ))}</div>
            )}
          </Card>
        </div>
      )}

      {!(fresh && !wfRows.length) && (
        <Card title="Workflows" actions={<LinkButton size="sm" href="#/workflows" variant="quiet">All workflows</LinkButton>} flush>
          {!workflows.data ? <div className="loading"><SkeletonLines n={3} /></div> : (
            <DataTable caption="Workflows with the most runs" columns={cols} rows={wfRows} rowKey={(x) => x.name} rowHref={(x) => `#/workflow/${x.name}`}
              empty={builder
                ? <EmptyState title="No workflow yet" action={<LinkButton size="sm" href="#/ask">Describe one to Ask AI</LinkButton>}>A workflow takes one kind of work through its steps. Describe the work, or start from a blueprint.</EmptyState>
                : <EmptyState title="No workflow yet">Workflows are built in the console on your own machine and appear here once they are sent to this server.</EmptyState>} />
          )}
        </Card>
      )}

      {!fresh && setup}

      {builder && openIv.length > 0 && (
        <Card title="Interviews to finish" flush actions={<LinkButton size="sm" variant="quiet" href="#/ask">All interviews</LinkButton>}>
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
