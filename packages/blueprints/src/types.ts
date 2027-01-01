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
  knowledge: z.array(z.object({
    name: z.string(), title: z.string(), why: z.string(),
    /**
     * How its documents are cut and searched, where that differs from the defaults: `{ chunk: { by, size, overlap },
     * search: { methods, take, candidates, perDocument, strictness, least, rerank, rerankMode } }`. It is checked when
     * the blueprint is set up (this package does not know the documents package), and a wrong name stops the setup.
     */
    settings: z.record(z.string(), z.unknown()).optional(),
    /** Why these settings, in plain words. */
    settings_why: z.string().optional(),
    /**
     * Questions for the test bench, each with the document that answers it (`document`), or the documents
     * (`documents`). A question with neither is one that no document answers: the right answer to it is nothing.
     */
    questions: z.array(z.object({ question: z.string(), document: z.string().optional(), documents: z.array(z.string()).optional() })).default([]),
    /** Which workflows may search it, and who may open it. Left out, every workflow of the workspace may. */
    access: z.object({ workflows: z.array(z.string()).nullable().optional(), readers: z.enum(['everyone', 'builders']).optional() }).optional(),
    /** The customer it belongs to: only runs for that customer read it. Left out, it is the client's own. */
    customer: z.string().optional(),
    /** Whether the routes for other products may reach it. Left out: no. */
    api: z.boolean().optional(),
    /** Details of single documents, by the id of the document (its file name without the ending). `url` is the link a customer is shown for a source. */
    document_details: z.record(z.string(), z.record(z.string(), z.string())).default({}),
  })).default([]),
  /** Chat assistants it sets up. Left out, the blueprint has no chat. */
  assistants: z.array(z.object({
    name: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/), title: z.string(), why: z.string(),
    /**
     * The workflow that runs one turn. Left out, it is the blueprint's own workflow, which then has to start with
     * `triggers/chat`. `assistant-<name>` gives the assistant the workflow that every assistant gets when it is made
     * by hand, and the blueprint's own workflow can be about something else.
     */
    workflow: z.string().optional(),
    /** Its settings, where they differ from the defaults (see `AssistantSettings` in @ap/ports). */
    settings: z.record(z.string(), z.unknown()).default({}),
  })).default([]),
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
    /**
     * Only for a case that is one turn of a chat (see `chatStart` in blueprints/_kit.ts). `path.to.field` -> value in
     * what a customer is shown of the answer: `text`, `status`, `handedOver`, `sources.0.title`, `sources.0.link`,
     * `sources.0.quote`. A value of null means: the field is not there.
     */
    customer_view: z.record(z.string(), z.unknown()).optional(),
    /** The same for what the client's own people are shown: also `found`, `question`, `cites`, `handover.rule`, `sources.0.match`, `steps.0.kind`. */
    admin_view: z.record(z.string(), z.unknown()).optional(),
    /** The same for the conversation after the case: `status`, `turns`, and `said.<n>.role`, `said.<n>.text` for each turn as the customer sees it, counted from 0. */
    conversation: z.record(z.string(), z.unknown()).optional(),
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
  knowledge: {
    name: string
    title: string
    /** `details` come from `document_details` of blueprint.yaml. */
    documents: { id: string; filename: string; data: string; details?: Record<string, string> }[]
    settings?: Record<string, unknown>
    /** `documents` is empty for a question that no document answers. */
    questions: { question: string; documents: string[] }[]
    access?: { workflows?: string[] | null; readers?: 'everyone' | 'builders' }
    customer?: string
    api?: boolean
  }[]
  /** The chat assistants it sets up, each with the workflow that runs one turn. */
  assistants: { name: string; title: string; workflow: string; settings: Record<string, unknown> }[]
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
