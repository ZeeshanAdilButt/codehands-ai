import { existsSync } from 'node:fs'
import type { LocalReadiness, SettingsStore } from '@ap/ai-providers'
import { isLocalModel, isStandInModel } from '@ap/core'
import type { ConsoleContext } from './context.ts'
import { HttpError } from './errors.ts'

/**
 * "Run workflows with" in AI settings: who answers for the steps that name no real model of their own.
 *
 * The choice is written into each deployment when it is made (`TuningSnapshot.runWith`), so a run can always be explained by
 * its deployment. Changing it moves the drafts and staging versions of the workspace along at once. A live workflow keeps
 * what it was published with until it is published again, or until the owner says here that it should change too.
 */

const PRACTICE = 'practice'
const DEFAULT = '*'

/**
 * Whether this console serves the person at this computer and nobody else. Anything that looks like a server others reach
 * says no: then Claude Code and Codex are not there for runs at all.
 */
export function onOwnComputer(env: Record<string, string | undefined>, inContainer = existsSync('/.dockerenv')): boolean {
  if (inContainer || env.KUBERNETES_SERVICE_HOST || env.AP_GUEST_LOGIN === '1') return false
  return [env.AP_CONSOLE_URL, env.AP_PUBLIC_URL].every((url) => {
    if (!url) return true
    try {
      return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)
    } catch {
      return false
    }
  })
}

/** What a workspace's new deployments run with. Undefined: practice answers. */
export function chosenModel(settings: SettingsStore, tenant: string, local: boolean): string | undefined {
  const all = settings.read().runWith ?? {}
  const v = all[tenant] ?? all[DEFAULT]
  return !v || v === PRACTICE || (isLocalModel(v) && !local) ? undefined : v
}

export interface RunWithView {
  model: string | null
  /** False until somebody chose, practice answers included. */
  chosen: boolean
  /** Claude Code and Codex, with what to do when one is not ready. Empty where they cannot be used. */
  programs: LocalReadiness[]
  /** Real models of this workspace that are switched on and have a key. */
  models: string[]
  /** The programs of this computer by name, for a step that picks one of its own. Always there when they can be used, ready or not. */
  local: string[]
  /** Live workflows with a step the choice is for, and what they run with now. */
  live: { workflow: string; model: string | null }[]
}

type Labelled = Awaited<ReturnType<ConsoleContext['p']['services']['deployments']['labelled']>>[number]
const names = (v: unknown): boolean => (typeof v === 'string' ? isStandInModel(v) : !!v && typeof v === 'object' && Object.values(v).some(names))

/** Whether a step of the deployment names a stand-in: in the workflow, in its settings, or because its component does when nobody says otherwise. */
function hasStandIn(c: ConsoleContext, tenant: string, d: Labelled): boolean {
  const boxes = c.p.registry.scoped(tenant)
  return Object.entries(d.ir.nodes).some(([id, node]) => {
    const config = { ...node.config, ...d.nodeConfig[id] }
    const all = boxes.get(node.use)?.config.safeParse(config)
    return names(all?.success ? all.data : config)
  })
}

async function modelsWithKey(c: ConsoleContext, tenant: string): Promise<string[]> {
  const chat = new Map(await Promise.all(c.p.chatProviders.map(async (p) => [p.id as string, !!(await p.configuration()).apiKey] as const)))
  const anthropic = !!((await c.p.vault.get('ANTHROPIC_API_KEY')) ?? (await c.savedKey()))
  return (await c.p.services.admin.models(tenant))
    .filter((m) => m.enabled && !isStandInModel(m.name) && !isLocalModel(m.name) && (m.provider === 'anthropic' ? anthropic : chat.get(m.provider)))
    .map((m) => m.name)
}

/** `offer`: for Home, which has nothing to ask once a choice was made, so no program is started then. */
export async function runWithView(c: ConsoleContext, tenant: string, o: { fresh?: boolean; offer?: boolean } = {}): Promise<RunWithView> {
  const model = chosenModel(c.settings, tenant, !!c.local) ?? null
  const saved = c.settings.read().runWith ?? {}
  const chosen = !!(saved[tenant] ?? saved[DEFAULT])
  const local = c.local?.names ?? []
  if (o.offer && (chosen || !c.local)) return { model, chosen, programs: [], models: [], local, live: [] }
  const live = (await c.p.services.deployments.labelled(tenant, ['live', 'canary'])).filter((d) => hasStandIn(c, tenant, d))
  // one line per workflow; when live and canary differ, the one that is not the choice is the one to show
  live.sort((a, b) => Number(a.runWith !== model) - Number(b.runWith !== model))
  return {
    model, chosen,
    programs: c.local ? await c.local.readiness(o.fresh) : [],
    models: await modelsWithKey(c, tenant),
    local,
    live: [...new Map(live.map((d) => [d.workflow, { workflow: d.workflow, model: d.runWith }])).values()],
  }
}

/** Saves the choice and moves what may move. `live`: the owner also wants the workflows that are live now to change. */
export async function chooseRunWith(c: ConsoleContext, tenant: string, b: { model: string | null; live?: boolean }, by: string) {
  const { model } = b
  if (model && isLocalModel(model)) {
    const p = (await c.local?.readiness(true))?.find((x) => x.model === model)
    if (!p) throw new HttpError(409, 'Claude Code and Codex can run workflows only on your own computer.')
    if (!p.ready) throw new HttpError(409, p.say!)
  } else if (model && !(await modelsWithKey(c, tenant)).includes(model)) {
    throw new HttpError(409, `${model} has no key, is switched off, or is not on the Models screen of this workspace.`)
  }
  const value = model ?? PRACTICE
  // a model of an API belongs to one workspace's list; the programs of this computer are there for every workspace
  c.settings.update({ runWith: { ...c.settings.read().runWith, [tenant]: value, ...(model && !isLocalModel(model) ? {} : { [DEFAULT]: value }) } })
  await c.p.services.admin.writeAudit(tenant, by, 'run_with.changed', value, { live: !!b.live })
  const { deployments } = c.p.services
  const labels = b.live ? (['draft', 'staging', 'live', 'canary'] as const) : (['draft', 'staging'] as const)
  const workflows = [...new Set((await deployments.labelled(tenant, labels)).filter((d) => hasStandIn(c, tenant, d)).map((d) => d.workflow))]
  const { moved, failed } = await deployments.runLabelsWith(tenant, labels, model, { by, workflows })
  return { ...(await runWithView(c, tenant)), moved, failed }
}
