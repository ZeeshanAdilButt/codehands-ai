import { useContext } from 'react'
import { Hosted, getTenant, useGet, when } from './api'
import { aiReady, checklist, homeState, isLive, nextStep, serverChecklist, stepNumber, wantedConnections, type HomeFacts, type Step } from './checklist'
import { RunWithOffer } from './RunWith'
import type { ProjectsInfo } from './screens/Projects'
import { Button, Card, Chip, DataTable, EmptyState, Icon, LinkButton, Notice, PageHeader, ProgressBar, Skeleton, SkeletonLines, Stat, type Column, type IconName } from './ui'

const usd = (n: number) => `$${(n ?? 0).toFixed(n < 1 ? 4 : 2)}`

interface Need { key: string; icon: IconName; tone?: 'w' | 'b' | 'a'; title: string; note: string; href: string }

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

/**
 * The first screen. It answers three questions: what do I do next (one primary action and a checklist that follows real state),
 * what needs me (reviews, failed runs, alerts, proposals), and how are things going (recent workflows with success and cost).
 */
export function Home({ projects, owner }: { projects?: ProjectsInfo; owner: boolean }) {
  const hosted = useContext(Hosted)
  const ai = useGet<any>(hosted ? null : '/api/ai')
  const interviews = useGet<any[]>(hosted ? null : '/api/interviews', { every: 15000 })
  const clients = useGet<any[]>(hosted ? null : '/api/clients', { every: 15000 })
  const workflows = useGet<any[]>('/v1/workflows', { every: 15000 })
  const runs = useGet<any[]>('/v1/runs?limit=40', { every: 10000 })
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
  const next = nextStep(steps)
  const doneCount = steps.filter((s) => s.done).length

  const failed = (runs.data ?? []).filter((r) => r.status === 'failed')
  const unseen = (alerts.data ?? []).filter((a) => !a.acknowledged)
  const pending = (proposals.data ?? []).filter((p) => p.status === 'pending')
  const broken = (clients.data ?? []).filter((c) => !c.ok)
  const needs: Need[] = [
    ...(reviews.data?.length ? [{ key: 'rv', icon: 'inbox' as const, tone: 'w' as const, title: `${reviews.data.length} ${reviews.data.length === 1 ? 'review is' : 'reviews are'} waiting`, note: 'A run is paused until a person decides.', href: '#/review' }] : []),
    ...(failed.length ? [{ key: 'fl', icon: 'alertCircle' as const, tone: 'b' as const, title: `${failed.length} recent ${failed.length === 1 ? 'run' : 'runs'} failed`, note: `The latest was ${failed[0].workflow}, ${when(failed[0].createdAt)}.`, href: `#/runs/${failed[0].id}` }] : []),
    ...(unseen.length ? [{ key: 'al', icon: 'bell' as const, tone: 'b' as const, title: `${unseen.length} ${unseen.length === 1 ? 'alert' : 'alerts'} not seen yet`, note: unseen[0].message, href: '#/alerts' }] : []),
    ...(pending.length ? [{ key: 'pp', icon: 'gauge' as const, tone: 'a' as const, title: `${pending.length} prompt ${pending.length === 1 ? 'proposal' : 'proposals'} to look at`, note: 'A suggested rewrite, already tried on your test cases.', href: '#/proposals' }] : []),
    ...(broken.length ? [{ key: 'bk', icon: 'alertTriangle' as const, tone: 'w' as const, title: `${broken.length} client ${broken.length === 1 ? 'folder does' : 'folders do'} not compile`, note: `Start with ${broken[0].name}.`, href: `#/clients/${broken[0].name}` }] : []),
  ]
  const needsLoaded = reviews.data && runs.data && alerts.data

  const wfRows = [...(workflows.data ?? [])].sort((a, b) => (b.summary?.runs ?? 0) - (a.summary?.runs ?? 0)).slice(0, 6)
  const cols: Column<any>[] = [
    { key: 'name', header: 'Workflow', primary: true, sort: (w) => w.name, cell: (w) => w.name },
    { key: 'labels', header: 'Labels', secondary: true, cell: (w) => <span className="row">{Object.keys(w.labels).map((l) => <Chip key={l} status={l === 'live' ? 'success' : undefined}>{l}</Chip>)}</span> },
    { key: 'runs', header: 'Runs', align: 'right', sort: (w) => w.summary.runs, cell: (w) => w.summary.runs },
    { key: 'ok', header: 'Success', align: 'right', sort: (w) => w.summary.successRate, cell: (w) => (w.summary.successRate === null ? <span className="muted">too few runs</span> : `${Math.round(w.summary.successRate * 100)}%`) },
    { key: 'cost', header: 'Cost', align: 'right', sort: (w) => w.summary.costUsd, cell: (w) => usd(w.summary.costUsd) },
  ]

  const openIv = (interviews.data ?? []).filter((i) => i.phase !== 'generated').slice(0, 3)
  const name = about.data?.workspace

  return (
    <>
      <PageHeader title="Home" description={`What to do next, what needs you, and how ${name ?? 'everything'} is doing.${about.data?.demo ? ' This is the Demo workspace: its data is sample data, and the model and ERP are stand-ins that run in this server.' : ''}`} />

      {!builder && <Notice>Building is done in the console on your own machine. This server runs the workflows and takes the reviews.</Notice>}
      {builder && owner && <RunWithOffer />}
      {!listed ? null : !stepsLoaded ? <Skeleton h={96} /> : next ? (
        <div className="hero">
          <div className="col" style={{ gap: 4 }}>
            <span className="small" style={{ opacity: 0.75 }}>Next step, {stepNumber(steps, next)} of {steps.length}</span>
            <h2>{next.title}</h2>
            <p>{next.why}</p>
          </div>
          <LinkButton href={next.href} iconRight="arrowRight" onClick={doStep(next)}>{next.cta}</LinkButton>
        </div>
      ) : (
        <div className="hero">
          <div className="col" style={{ gap: 4 }}><h2>Setup is done</h2><p>{builder ? 'Describe the next process and Ask AI builds it with you.' : 'Your client can sign in and see their runs.'}</p></div>
          {builder && <LinkButton href="#/ask" iconRight="arrowRight">Ask AI to build another</LinkButton>}
        </div>
      )}

      <div className={listed ? 'home-grid' : undefined}>
        <Card title="Needs you" description="Things that wait for a person." flush>
          {!needsLoaded ? <div className="loading"><SkeletonLines n={3} /></div> : needs.length === 0 ? (
            <EmptyState icon="checkCircle" title="Nothing needs you">Reviews, failed runs, alerts and prompt proposals show up here when there is something to decide.</EmptyState>
          ) : needs.map((n) => (
            <a key={n.key} className="need" href={n.href}>
              <span className={`need-icon ${n.tone ?? ''}`}><Icon name={n.icon} size={17} /></span>
              <span className="need-body"><b>{n.title}</b><span>{n.note}</span></span>
              <Icon name="chevronRight" size={16} />
            </a>
          ))}
        </Card>

        {listed && (
          <Card title="Getting started" description={stepsLoaded ? `${doneCount} of ${steps.length} done. This follows what really exists, not what you clicked.` : undefined} flush>
            {!stepsLoaded ? <div className="loading"><SkeletonLines n={4} /></div> : (
              <>
                <div style={{ padding: '0 var(--s4) var(--s3)' }}><ProgressBar value={doneCount} max={steps.length} label="Setup steps done" /></div>
                <ol className="steps">
                  {steps.map((s, i) => (
                    <li key={s.id} className={`step ${s.done ? 'done' : s === next ? 'next' : ''}`}>
                      <span className="step-mark">{s.done ? <Icon name="check" size={14} /> : i + 1}</span>
                      <span className="step-body">
                        <span className="step-title">{s.title}{s.done && <span className="sr"> (done)</span>}</span>
                        {!s.done && <span className="step-note">{s.why}</span>}
                        {s === next && <span><a href={s.href} className="small" onClick={doStep(s)}><b>{s.cta}</b></a></span>}
                      </span>
                    </li>
                  ))}
                </ol>
              </>
            )}
          </Card>
        )}
      </div>

      <Card title="Workflows" description="The ones with the most runs. Success rate and cost are from the runs recorded so far." actions={<LinkButton size="sm" href="#/workflows" variant="quiet" iconRight="arrowRight">All workflows</LinkButton>} flush>
        {!workflows.data ? <div className="loading"><SkeletonLines n={3} /></div> : (
          <DataTable caption="Workflows with the most runs" columns={cols} rows={wfRows} rowKey={(w) => w.name} rowHref={(w) => `#/workflow/${w.name}`}
            empty={builder
              ? <EmptyState icon="workflow" title="No workflow is deployed yet" action={<LinkButton variant="primary" size="sm" href="#/ask" icon="sparkles">Ask AI to build one</LinkButton>}>A workflow is a flow of boxes that does one business process. Describe the process and Ask AI builds it, or start from a ready-made blueprint.</EmptyState>
              : <EmptyState icon="workflow" title="No workflow is deployed yet">A workflow appears here once it has been deployed to this server.</EmptyState>} />
        )}
      </Card>

      <div className={builder ? 'home-grid' : undefined}>
        {builder && (
          <Card title="Interviews in progress" flush actions={<LinkButton size="sm" variant="quiet" href="#/ask" iconRight="arrowRight">Ask AI</LinkButton>}>
            {!interviews.data ? <div className="loading"><SkeletonLines n={2} /></div> : openIv.length === 0 ? (
              <EmptyState icon="sparkles" title="No interview open" action={<LinkButton size="sm" href="#/ask" icon="plus">New interview</LinkButton>}>An interview is a conversation that ends with a workflow. You can stop and come back any time.</EmptyState>
            ) : (
              <div className="list">{openIv.map((i) => (
                <a key={i.id} className="list-item" href={`#/ask/${i.id}`}>
                  <span className="col" style={{ gap: 2 }}><b>{i.title}</b><span className="small muted">{when(i.updatedAt)} · {i.known} of {i.topics} topics known</span></span>
                  <Icon name="chevronRight" size={16} />
                </a>
              ))}</div>
            )}
          </Card>
        )}
        {desktop ? (
          <Card title="Recent projects" flush actions={<LinkButton size="sm" variant="quiet" href="#/projects" iconRight="arrowRight">All projects</LinkButton>}>
            {projects!.recent.length === 0 ? <EmptyState icon="folder" title="No project yet" action={<LinkButton size="sm" href="#/projects" icon="plus">New project</LinkButton>}>A project is a folder with its own git history. Everything you build is saved in it.</EmptyState> : (
              <div className="list">{projects!.recent.slice(0, 4).map((p) => (
                <a key={p.root} className="list-item" href="#/projects">
                  <span className="col" style={{ gap: 2, minWidth: 0 }}><b>{p.name}</b><span className="small muted" style={{ overflowWrap: 'anywhere' }}>{p.root}</span></span>
                  {projects!.current?.root === p.root ? <Chip status="success">open</Chip> : <span className="small muted">{when(p.lastOpened)}</span>}
                </a>
              ))}</div>
            )}
          </Card>
        ) : (
          <Card title="This workspace">
            <div className="row" style={{ gap: 'var(--s5)' }}>
              <Stat label="Workflows" value={workflows.data?.length ?? '...'} />
              {builder && <Stat label="Client folders" value={clients.data?.length ?? '...'} />}
              <Stat label="Runs, recent" value={runs.data?.length ?? '...'} />
            </div>
            {owner && <div className="row"><Button size="sm" onClick={() => { location.hash = '/people' }} icon="users">People</Button><Button size="sm" onClick={() => { location.hash = '/connections' }} icon="plug">Connections</Button></div>}
          </Card>
        )}
      </div>
    </>
  )
}
