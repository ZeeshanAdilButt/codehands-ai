import { useContext } from 'react'
import { Hosted, getTenant, useGet } from './api'
import { browserShell } from './browser-shell'
import { aiReady, checklist, homeState, isLive, nextStep, serverChecklist, wantedConnections, type HomeFacts, type Step } from './checklist'
import type { ProjectsInfo } from './screens/Projects'
import { Card, EmptyState, Icon, LinkButton, PageHeader, SkeletonLines } from './ui'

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
export const doStep = (s: Step) => (e: React.MouseEvent) => {
  if (!s.event) return
  e.preventDefault()
  dispatchEvent(new CustomEvent(s.event))
}

/** What is set up and what is not, read from the real state. Home shows the way to a first workflow with it, Settings the whole list. */
export function useSetup(owner: boolean, projects?: ProjectsInfo) {
  const hosted = useContext(Hosted)
  const ai = useGet<any>(hosted ? null : '/api/ai')
  const interviews = useGet<any[]>(hosted ? null : '/api/interviews', { every: 15000 })
  const clients = useGet<any[]>(hosted ? null : '/api/clients', { every: 15000 })
  const workflows = useGet<any[]>('/v1/workflows', { every: 15000 })
  const runs = useGet<any[]>('/v1/runs?limit=1', { every: 15000 })
  const about = useGet<any>(hosted ? null : '/api/about')
  const desktop = !!projects?.enabled

  const state = hosted ? 'no-builder' : homeState({ ai, interviews, clients, workflows, runs })
  const loaded = state === 'ready'
  const builder = state !== 'no-builder'
  const deployed = new Set((workflows.data ?? []).map((w) => w.name))
  const facts: HomeFacts = {
    aiReady: aiReady(ai.data?.providers),
    desktop,
    browser: !!browserShell(),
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
  return { steps, listed, loaded: stepsLoaded, next, desktop, builder, interviews, clients, workflows, runs, about }
}

/** Settings, Setup: everything a workspace needs once, with what is done and what is left. */
export function Setup({ owner, projects }: { owner: boolean; projects?: ProjectsInfo }) {
  const { steps, listed, loaded, next } = useSetup(owner, projects)
  const left = steps.filter((s) => !s.done).length
  return (
    <>
      <PageHeader title="Setup" description={!listed ? null : !loaded ? 'Checking what is set up' : left ? `${left} of ${steps.length} left to do.` : 'Everything is set up.'} />
      <Card flush>
        {!listed ? <EmptyState title="Owner only">Only the agency owner sets this server up.</EmptyState> : !loaded ? <SkeletonLines n={6} /> : (
          <ol className="setup">
            {steps.map((s) => (
              <li key={s.id} data-done={s.done}>
                <span className="mark">{s.done && <Icon name="check" size={16} />}</span>
                <span className="col" style={{ gap: 0 }}><b>{s.title}{s.done && <span className="sr"> (done)</span>}</b>{!s.done && <span className="small muted">{s.why}</span>}</span>
                {!s.done && <LinkButton size="sm" variant={s === next ? 'primary' : 'secondary'} href={s.href} onClick={doStep(s)}>{s.cta}</LinkButton>}
              </li>
            ))}
          </ol>
        )}
      </Card>
    </>
  )
}
