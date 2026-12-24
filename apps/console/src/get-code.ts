import { existsSync, readFileSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { clientSlug, codeRuleBreaks, makeFolder, notLoadable, promptKeysOf, readBlueprintSamples, writeOut, type CopiedStep } from '@ap/builder'
import type { ConsoleContext } from './context.ts'
import type { FolderTools } from './code-routes.ts'
import { HttpError } from './errors.ts'
import { currentVersion } from './prompt-sync.ts'
import { platformStep } from './step-source.ts'

/** A free name for the copy of a step: `code/match-invoice` becomes `code/match-invoice-copy`. */
export function copyName(use: string, taken: (name: string) => boolean): string {
  for (let i = 1; ; i++) {
    const name = `${use}-copy${i === 1 ? '' : `-${i}`}`
    if (!taken(name)) return name
  }
}

/**
 * Writes the folder of a workflow that has none, from what runs now: the live version, else the draft, else the
 * blueprint. The steps a blueprint brings are copied under new names; built in library steps stay where they are.
 */
export async function getCode(c: ConsoleContext, h: FolderTools, workflow: string): Promise<{ folder: string; copied: { from: string; as: string }[] }> {
  const there = h.folderOf(workflow)
  if (there) return { folder: there, copied: [] }
  const tenant = h.tenant()
  const s = c.p.services
  const labels = await s.deployments.labels(tenant, workflow)
  const at = labels.live ?? labels.staging ?? labels.draft
  const bundle = at && (await s.deployments.get(tenant, at.bundleId))
  const bp = c.blueprints.get(workflow)
  const ir = bundle?.ir ?? bp?.ir
  if (!ir) throw new HttpError(404, `There is no workflow called ${workflow}.`)

  const own = bundle?.code?.components ?? {}
  const registry = h.componentsOf(clientSlug(workflow))
  const copied: CopiedStep[] = []
  for (const use of new Set(Object.values(ir.nodes).map((n) => n.use))) {
    if (Object.hasOwn(own, use)) continue
    const step = platformStep(c, use)
    if (step?.origin !== 'blueprint') continue
    const shapes = join(dirname(step.file), 'schemas.ts')
    const source = readFileSync(step.file, 'utf8')
    copied.push({
      use, as: copyName(use, (n) => !!registry.get(n) || !!platformStep(c, n)), what: registry.get(use)?.description ?? '', source,
      ...(source.includes("'./schemas.ts'") && existsSync(shapes) ? { shapes: readFileSync(shapes, 'utf8') } : {}),
    })
  }

  // the words in use now, so the first deploy from the folder finds nothing to choose between
  const prompts: Record<string, string> = {}
  for (const key of new Set(Object.values(ir.nodes).flatMap((n) => promptKeysOf(n, registry)))) {
    const text = currentVersion(await s.prompts.versions(tenant, key))?.text ?? bp?.prompts[key]
    if (text !== undefined) prompts[key] = text
  }

  const known = await s.connections.list(tenant)
  const names = new Set([
    ...(bp?.meta.systems ?? []).map((x) => x.name),
    ...Object.values(ir.nodes).map((n) => n.config.connection).filter((x): x is string => typeof x === 'string'),
  ])
  const connections = [...names].map((name) => {
    const system = bp?.meta.systems.find((x) => x.name === name)
    const have = known.find((x) => x.name === name)
    return { name, kind: system?.kind.replace(/\s*\(.*\)$/, '') ?? have?.kind ?? 'http', ...(system ? { purpose: system.why } : {}), readOnly: have?.readOnly ?? !!system?.kind.includes('read only') }
  })

  let made
  try {
    made = writeOut({
      ir, nodeConfig: bundle?.tuning.nodeConfig, prompts, copied, code: bundle?.code, connections,
      ...(bp ? { blueprint: { name: bp.meta.name, title: bp.meta.title }, samples: readBlueprintSamples(bp.dir) } : {}),
    })
  } catch (e) {
    throw new HttpError(409, (e as Error).message)
  }

  // looked at in a folder of its own first, so a step that would not load never reaches the client folders
  const trial = join(c.dataDir, 'tmp', `code-${randomUUID()}`)
  try {
    makeFolder(trial, made.files)
    for (const { as } of copied) {
      const folder = join(trial, 'components', ...as.split('/'))
      const file = join(folder, 'component.ts')
      const breaks = await codeRuleBreaks({ base: trial, roots: [folder, join(trial, 'schemas')], files: [file] })
      const why = breaks[0]?.text ?? (await notLoadable(file, as))
      if (why) throw new HttpError(409, `The step ${as} could not be copied: ${why}`)
    }
  } finally {
    rmSync(trial, { recursive: true, force: true })
  }

  const slug = clientSlug(workflow)
  let folder = slug
  for (let i = 2; existsSync(h.clientDir(folder)); i++) folder = `${slug}-${i}`
  makeFolder(h.clientDir(folder), made.files)
  await h.loadOwn(folder)
  return { folder, copied: copied.map((x) => ({ from: x.use, as: x.as })) }
}
