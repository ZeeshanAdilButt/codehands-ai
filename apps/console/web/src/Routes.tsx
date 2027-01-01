import type { ReactNode } from 'react'
import { go } from './api'
import { Design } from './Design'
import { Home } from './Home'
import { People } from './People'
import { AskInterview, AskList } from './screens/AskAI'
import { Deployments, Memory, Models, Settings } from './screens/Admin'
import { ApiKeys } from './screens/ApiKeys'
import { AssistantList, AssistantPage } from './screens/Assistants'
import { Client } from './screens/Client'
import { Blueprints } from './screens/Library'
import { Connectors } from './screens/Connectors'
import { Data } from './screens/Data'
import { KnowledgeBase, KnowledgeDocument, KnowledgeList } from './screens/Knowledge'
import { Database } from './screens/Database'
import { Licence } from './screens/Licence'
import { Alerts, Cost, Judges, Proposals, Schedules } from './screens/Ops'
import { Feedback } from './screens/Feedback'
import { Retention } from './screens/Retention'
import { Setup } from './Setup'
import { Security } from './screens/Security'
import { Customer, Customers } from './screens/Customers'
import { PlaygroundMoved } from './screens/Playground'
import { Prompts } from './screens/PromptMetrics'
import { RunDetail, Review, Runs, Tests } from './screens/Runs'
import { Builder, Workflows } from './screens/Workflows'
import { Projects, type ProjectsInfo } from './screens/Projects'
import { Card, EmptyState, LinkButton } from './ui'

export interface RouteRole { owner: boolean; tenant: string; /** The name of the workspace, in an app that sells Pro. */ pro?: string; projects?: { info: ProjectsInfo; reload: () => void } }

const OwnerOnly = ({ what }: { what: string }) => <Card flush><EmptyState icon="lock" title="Owner only">{what}</EmptyState></Card>

/** A part of the address as it was meant. One that was cut or mistyped is kept as it is, and the screen says it knows none like it. */
const decoded = (part: string) => { try { return decodeURIComponent(part) } catch { return part } }

/** The agency console's screens. `key` says which navigation item is current, `el` is the screen. */
export function agencyRoute(path: string, role: RouteRole): { key: string; el: ReactNode } {
  const [p] = path.split('?')
  const [a, b, d] = p.split('/').filter(Boolean)
  if (a === 'projects' && role.projects) return { key: '/projects', el: <Projects info={role.projects.info} reload={role.projects.reload} /> }
  if (!a) return { key: '/', el: <Home projects={role.projects?.info} owner={role.owner} /> }
  if (a === 'design') return { key: '/design', el: <Design /> }
  if (a === 'workflows') return { key: '/workflows', el: <Workflows /> }
  if (a === 'ask') return { key: '/ask', el: b ? <AskInterview key={b} id={b} /> : <AskList /> }
  if (a === 'blueprints') return { key: '/blueprints', el: <Blueprints /> }
  if (a === 'workflow' && b) return { key: '/workflows', el: <Builder key={b} name={b} /> }
  if (a === 'clients' && b) return { key: '/workflows', el: <Client key={b} name={b} owner={role.owner} /> }
  if (a === 'runs') return { key: '/runs', el: b ? <RunDetail key={b} id={b} /> : <Runs /> }
  if (a === 'review') return { key: '/review', el: <Review linked={b} /> }
  if (a === 'feedback') return { key: '/judges', el: <Feedback /> }
  if (a === 'tests') return { key: '/tests', el: <Tests /> }
  if (a === 'deployments') return { key: '/deployments', el: <Deployments name={b} /> }
  if (a === 'schedules') return { key: '/schedules', el: <Schedules /> }
  if (a === 'alerts') return { key: '/alerts', el: <Alerts canEdit={role.owner} /> }
  if (a === 'cost') return { key: '/cost', el: <Cost canEdit={role.owner} report={role.owner ? role.pro : undefined} /> }
  if (a === 'judges') return { key: '/judges', el: <Judges /> }
  if (a === 'proposals') return { key: '/judges', el: <Proposals /> }
  if (a === 'playground') return { key: '/workflows', el: <PlaygroundMoved /> }
  if (a === 'prompts') return { key: '/prompts', el: <Prompts k={b && decoded(b)} /> }
  if (a === 'knowledge') return { key: '/knowledge', el: d ? <KnowledgeDocument key={`${b} ${d}`} base={decoded(b!)} id={decoded(d)} /> : b ? <KnowledgeBase key={b} name={decoded(b)} /> : <KnowledgeList /> }
  if (a === 'assistants') return { key: '/assistants', el: b ? <AssistantPage key={b} name={decoded(b)} /> : <AssistantList /> }
  if (a === 'data') return { key: '/data', el: <Data /> }
  if (a === 'customers') return { key: '/customers', el: b ? <Customer key={b} id={decoded(b)} /> : <Customers /> }
  if (a === 'setup') return { key: '/setup', el: <Setup owner={role.owner} projects={role.projects?.info} /> }
  if (a === 'connections') return { key: '/connections', el: <Connectors canEdit /> }
  if (a === 'models') return { key: '/models', el: <Models /> }
  if (a === 'memory') return { key: '/memory', el: <Memory /> }
  if (a === 'people') return { key: '/people', el: role.owner ? <People key={role.tenant} workspace={role.tenant} mine="agency-owner" /> : <OwnerOnly what="Only the agency owner invites people to the agency and to every workspace." /> }
  if (a === 'api-keys') return { key: '/api-keys', el: role.owner ? <ApiKeys key={role.tenant} /> : <OwnerOnly what="Only the agency owner makes and revokes the keys of other products." /> }
  if (a === 'security' && !role.projects) return { key: '/security', el: role.owner ? <Security /> : <OwnerOnly what="Only the agency owner sees who signed in and decides who needs two-step sign-in." /> }
  if (a === 'retention') return { key: '/retention', el: role.owner ? <Retention key={role.tenant} /> : <OwnerOnly what="Only the agency owner decides how long run data is kept." /> }
  if (a === 'settings') return { key: '/settings', el: role.owner ? <Settings /> : <OwnerOnly what="Only the agency owner changes the AI settings and the saved key." /> }
  if (a === 'database') return { key: '/database', el: role.owner ? <Database /> : <OwnerOnly what="Only the agency owner changes the database." /> }
  if (a === 'licence' && role.projects) return { key: '/licence', el: role.owner ? <Licence /> : <OwnerOnly what="Only the agency owner changes the licence." /> }
  return { key: '', el: <Card flush><EmptyState icon="search" title="There is no screen here" action={<LinkButton variant="primary" href="#/">Go to Home</LinkButton>}>The address may be old or mistyped.</EmptyState></Card> }
}