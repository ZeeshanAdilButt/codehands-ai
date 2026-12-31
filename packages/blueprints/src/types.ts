import { z } from 'zod'
import type { ComponentDef, WorkflowIR } from '@ap/core'
import type { ModelRequest } from '@ap/ports'

/** `blueprint.yaml`: what a business owner and the builder's interview need to know about a blueprint. */
export const blueprintMetaSchema = z.object({
  name: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
  title: z.string(),
  /** One or two plain sentences, written for a business owner. */
  summary: z.string(),
  /** The pain this removes, in the owner's words. */
  problem: z.string(),
  /** Kinds of business this fits, for search: wholesale, retail, agency, software-team. */
  business_types: z.array(z.string()).min(1),
  tags: z.array(z.string()).default([]),
  /** Outside systems the client has to connect, by connection name. */
  systems: z.array(z.object({ name: z.string(), kind: z.string(), why: z.string() })).default([]),
  /** Documents it answers from, as files in `knowledge/<name>/`. A workspace gets them as a knowledge base of that name. */
  knowledge: z.array(z.object({ name: z.string(), title: z.string(), why: z.string() })).default([]),
  /** Where a person is asked, in plain words. */
  people_in_the_loop: z.array(z.string()).default([]),
  /** Questions the builder's interview should ask the owner to tune this blueprint. */
  interview: z.array(z.string()).default([]),
})
export type BlueprintMeta = z.infer<typeof blueprintMetaSchema>

export const caseSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  /** Trigger input. A value `{ $file: "fixtures/x.txt", contentType }` is stored as a file and replaced by a reference. */
  input: z.any().optional(),
  /** Anything a blueprint's own `start` hook needs (for example which email fixture to deliver). */
  start: z.any().optional(),
  /** Answers for the reviews that come up, in order. */
  answers: z.array(z.object({ decision: z.string(), changes: z.record(z.string(), z.unknown()).optional(), comment: z.string().optional(), by: z.string().optional() })).default([]),
  expect: z.object({
    /** What the run is after all answers are given. */
    status: z.enum(['finished', 'waiting', 'failed']),
    /** Boxes that ran, in order, repeats included. */
    path: z.array(z.string()).optional(),
    /** `box.path.to.field` -> value it must have. */
    outputs: z.record(z.string(), z.unknown()).default({}),
  }),
})
export type BlueprintCase = z.infer<typeof caseSchema>

export interface ModelSeed {
  name: string
  provider: string
  inputPerMTok: number
  outputPerMTok: number
  fallback?: string
}

export interface Blueprint {
  meta: BlueprintMeta
  /** Folder of the blueprint. */
  dir: string
  workflowYaml: string
  ir: WorkflowIR
  /** Components this blueprint adds beside the shared library. */
  components: ComponentDef[]
  /** Prompt key -> first version of the text (from `prompts/*.md`). */
  prompts: Record<string, string>
  models: ModelSeed[]
  /** Plays the model in the demo engine. No network. */
  fakeModel: (req: ModelRequest) => unknown | Promise<unknown>
  /**
   * Connections, policies and fake outside systems for a tenant. Returns the fakes so tests can look at them.
   * `dataDir`, when given, is a folder the stand-in systems may keep their data in, so they survive a restart.
   */
  setup?: (platform: any, tenantId: string, o?: { dataDir?: string }) => Promise<Record<string, any>>
  /** The first documents of its knowledge bases, read from `knowledge/<name>/`. */
  knowledge: { name: string; title: string; documents: { id: string; filename: string; data: string }[] }[]
  /** Stand-in systems it no longer asks for, which workflows deployed earlier still use. `setup` makes them again after a restart. */
  oldSystems?: string[]
  /** `setup` adds what is missing and leaves the rest alone, so it runs even when the connections are there already. */
  setupAgain?: boolean
  /**
   * Registers the stand-in systems again in a restarted process (they live in memory or in `dataDir`), for a tenant
   * that was set up before. Does nothing for a tenant the blueprint was never set up for.
   */
  restore?: (platform: any, tenantId: string, o?: { dataDir?: string }) => Promise<void>
  /** Starts a run in a way other than a plain API call (for example by delivering an email). Returns the run id. */
  start?: (platform: any, tenantId: string, c: BlueprintCase, input: unknown) => Promise<string>
  cases: BlueprintCase[]
  /** Library ids of every component the workflow uses. */
  componentsUsed: string[]
}
