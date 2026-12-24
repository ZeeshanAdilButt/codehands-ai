import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FatalError, InputError, RetryWithFeedback, type BundleCode, type ComponentDef } from '@ap/core'
import { z } from 'zod'
import { eachBox, type CodeLoader } from '../bundle-code.ts'
import { componentIn, type ComponentImporter } from '../client.ts'
import { bundleBox } from '../component-loader.ts'
import { HOST_SOURCE } from './host-source.ts'
import { preflight } from './preflight.ts'
import { BoxFault, inBox, limitsFrom, type BoxAnswer, type BoxLimits } from './runner.ts'

/**
 * What the server holds for a box it runs apart from itself. The box's code is never imported here: the box process
 * describes it (names, exits, and its shapes as JSON Schema), and this builds a definition from that whose `run` starts
 * a process. The real checks of input, settings and output are made in the box process.
 */

const PART = ['config', 'input', 'output'] as const
type Part = (typeof PART)[number]
export interface Issue {
  path: PropertyKey[]
  message: string
}
const CHECK = Symbol.for('ap.box.check')
type Check = (part: Part, value: unknown) => Promise<Issue[] | undefined>

/**
 * Why `value` does not fit a part of a box's contract, or undefined. A box run apart is asked in its own process: the
 * shapes the server holds are rebuilt and cannot tell (a coercion, a refinement).
 */
export async function checkPart(owner: unknown, part: Part, value: unknown): Promise<Issue[] | undefined> {
  const o = owner as Record<string | symbol, any>
  if (o[CHECK]) return (o[CHECK] as Check)(part, value)
  const r = o[part]?.safeParse(value)
  return !r || r.success ? undefined : r.error.issues
}

type JsonBoth = { input: unknown; output: unknown } | null
interface Described {
  def: null | { kind: any; name: any; description?: any; prompts?: any; tools?: any; connections?: any; ports?: string[] | { fromConfig: string }; hasRun: boolean }
  schemas: Record<Part, JsonBoth>
  /** The settings the box turns into another value before it checks them; `true` when its whole config does. */
  converts?: string[] | true
}

/** The config shape without a judgement on the settings that convert: the box takes them as written, in its process. */
function asWritten(schema: z.ZodType | undefined, converts: Described['converts']): z.ZodType | undefined {
  if (!schema || !converts || (Array.isArray(converts) && !converts.length)) return schema
  const json = (schema as z.ZodType & { jsonSchema?: unknown }).jsonSchema
  const loose = converts !== true && schema instanceof z.ZodObject ? schema.extend(Object.fromEntries(converts.map((k) => [k, z.unknown().optional()]))) : z.any()
  return Object.defineProperty(loose, 'jsonSchema', { value: json })
}

function rebuilt(json: JsonBoth): z.ZodType | undefined {
  if (!json) return undefined
  let schema: z.ZodType
  try {
    schema = json.input ? (z.fromJSONSchema(json.input as any) as z.ZodType) : z.any()
  } catch {
    schema = z.any()
  }
  // the compiler reads these as they are, so it sees what it would see of the box's own shapes (runtime/typecheck.ts)
  return Object.defineProperty(schema, 'jsonSchema', { value: json })
}

const PLAIN = ['runId', 'tenantId', 'nodeId', 'attempt', 'feedback', 'customer', 'idempotencyKey', 'dryRun'] as const
const MEMBERS = ['signal', 'prompt', 'model', 'tools', 'askHuman', 'documents', 'connections'] as const

const text = z.string()
const record = z.record(z.string(), z.unknown())
const optional = <T>(v: T) => (v === null || v === undefined ? undefined : v)

/** The calls a box may make, each through the real `ctx`. Nothing the box sends is ever used as a property name. */
export function callsOf(ctx: any): (method: string, args: unknown[]) => Promise<unknown> {
  const handles: { kind: 'db' | 'http'; of: any }[] = []
  const handle = (n: unknown, kind: 'db' | 'http') => {
    const h = handles[z.number().int().parse(n)]
    if (!h || h.kind !== kind) throw new FatalError('the box used a connection it did not open', 'connection_not_allowed')
    return h.of
  }
  return async (method, a) => {
    switch (method) {
      case 'prompt':
        return ctx.prompt(text.parse(a[0]), optional(record.nullish().parse(a[1])))
      case 'model.generate':
        return ctx.model.generate(record.parse(a[0]))
      case 'tools.call':
        return ctx.tools.call(text.parse(a[0]), a[1])
      case 'askHuman':
        return ctx.askHuman(record.parse(a[0]))
      case 'db.open':
        return handles.push({ kind: 'db', of: await ctx.connections.database(text.parse(a[0])) }) - 1
      case 'db.query':
        return handle(a[0], 'db').query(text.parse(a[1]), optional(z.array(z.unknown()).nullish().parse(a[2])))
      case 'db.exec':
        return handle(a[0], 'db').exec(text.parse(a[1]))
      case 'http.open':
        return handles.push({ kind: 'http', of: await ctx.connections.http(text.parse(a[0])) }) - 1
      case 'http.request':
        return handle(a[0], 'http').request(record.parse(a[1]))
      case 'documents.put':
        return ctx.documents.put(text.parse(a[0]), z.union([text, z.instanceof(Uint8Array)]).parse(a[1]), optional(record.nullish().parse(a[2])))
      case 'documents.get':
        return ctx.documents.get(text.parse(a[0]))
      case 'documents.exists':
        return ctx.documents.exists(text.parse(a[0]))
      case 'documents.list':
        return ctx.documents.list(text.parse(a[0]))
      case 'documents.delete':
        return ctx.documents.delete(text.parse(a[0]))
      default:
        throw new FatalError('the box asked for something a box may not do', 'not_allowed')
    }
  }
}

/** A run that pauses for a person throws this: the box ends here and is run again from the start with the answer. */
const isInterrupt = (e: unknown) => ['GraphInterrupt', 'NodeInterrupt'].includes((e as { name?: string })?.name ?? '')

/** The error to throw in the server for what the box failed with. */
function failure(answer: BoxAnswer, ctx: any): unknown {
  const f = answer.error
  if (answer.thrown.has(f.callId)) return answer.thrown.get(f.callId) // the server's own error, as it was
  if (typeof f.missing === 'string') {
    try {
      void ctx[f.missing] // a test case's context throws its own error here
    } catch (e) {
      return e
    }
  }
  const message = String(f.message)
  if (f.badInput) return Object.assign(new InputError(message), { badInput: true })
  const E = f.kind === 'TypeError' ? TypeError : f.kind === 'ReferenceError' ? ReferenceError : f.kind === 'RangeError' ? RangeError : Error
  const error = Array.isArray(f.problems) ? new RetryWithFeedback(message, f.problems) : f.fatal ? new FatalError(message, f.code ? String(f.code) : undefined) : new E(message)
  return f.noRetry ? Object.assign(error, { noRetry: true }) : error
}

export interface IsolationOptions {
  /** The folder with `packages/core`, `ports` and `components`: a box is bundled from these sources. */
  repoRoot: string
  zodDir: string
  /** Where descriptions of boxes are kept, so a restart does not start a process for each. */
  cacheDir: string
  limits?: BoxLimits
  /** The longest a box may take to load, be described or check a value. */
  loadMs?: number
}

/**
 * The importer that keeps a client's code out of the server: `setComponentImporter(isolatedImporter(...))`. It never
 * falls back to importing the file here: a box that cannot be run apart fails to load and says why.
 */
export function isolatedImporter(o: IsolationOptions): ComponentImporter {
  const box = boxFrom(o)
  return async (file) => box(() => bundleBox(file, o))
}

/** The code of a deployment, each box in a process of its own. It never falls back to loading the code here either. */
export function isolatedCode(o: IsolationOptions): CodeLoader {
  const box = boxFrom(o)
  const bundle = (code: BundleCode, file: string) => bundleBox(file, { ...o, files: code.files })
  return {
    load: (code) => eachBox(code, async (file, use) => componentIn(await box(() => bundle(code, file)), use)),
    check: async (code) => void (await eachBox(code, (file) => bundle(code, file))),
  }
}

/** Makes the stand-in for a bundled box: described once in its own process, and run in a new one each time. */
function boxFrom(o: IsolationOptions) {
  const limits = o.limits ?? limitsFrom(process.env)
  const ask = async (job: { op: 'describe' | 'check'; bundle: string; [k: string]: unknown }) => {
    const c = new AbortController()
    let t: ReturnType<typeof setTimeout> | undefined
    const started = () => {
      t = setTimeout(() => c.abort(new BoxFault(`It did not finish loading in ${(o.loadMs ?? 30_000) / 1000} seconds`)), o.loadMs ?? 30_000)
    }
    try {
      const a = await inBox(job, { signal: c.signal, limits, started })
      if (a.error) throw failure(a, {})
      return a.value
    } finally {
      clearTimeout(t)
    }
  }

  return async (bundled: () => Promise<string>): Promise<{ default?: unknown } & Record<string, unknown>> => {
    const why = preflight()
    if (why) throw new Error(why)
    const bundle = await bundled()
    const cached = join(o.cacheDir, createHash('sha256').update(HOST_SOURCE).update(bundle).digest('hex') + '.box.json')
    let d: Described
    try {
      d = JSON.parse(readFileSync(cached, 'utf8'))
    } catch {
      d = (await ask({ op: 'describe', bundle })) as Described
      try {
        mkdirSync(o.cacheDir, { recursive: true })
        writeFileSync(cached, JSON.stringify(d))
      } catch {
        /* asked again next time */
      }
    }
    const check: Check = async (part, value) => ((await ask({ op: 'check', bundle, part, value })) as Issue[] | null) ?? undefined
    const schemas = Object.fromEntries(PART.map((p) => [p, rebuilt(d.schemas[p])]))
    schemas.config = asWritten(schemas.config, d.converts)
    if (!d.def) return { ...schemas, [CHECK]: check }

    const { ports, hasRun, ...meta } = d.def
    const fromConfig = ports && !Array.isArray(ports) ? ports.fromConfig : undefined
    const def = {
      ...meta,
      ...schemas,
      ...(fromConfig ? { ports: (config: any) => config[fromConfig] } : ports ? { ports } : {}),
      isolated: true,
      [CHECK]: check,
      ...(hasRun
        ? {
            async run({ input, config, ctx, checked, started }: { input: unknown; config: unknown; ctx: any; checked?: boolean; started?: () => void }) {
              const missing: string[] = []
              const plain: Record<string, unknown> = {}
              for (const k of PLAIN) try { plain[k] = ctx[k] } catch { missing.push(k) }
              for (const k of MEMBERS) try { void ctx[k] } catch { missing.push(k) }
              let strict = false // a test case's context throws for anything it cannot give
              try { void ctx.__probe } catch { strict = true }
              const signal: AbortSignal = ctx.signal ?? new AbortController().signal
              const a = await inBox({ op: 'run', bundle, input, config, plain, missing, strict, checked: !!checked }, { signal, limits, call: callsOf(ctx), stops: isInterrupt, started })
              if (a.error) throw failure(a, ctx)
              return a.value
            },
          }
        : {}),
    } as unknown as ComponentDef
    return { default: def }
  }
}
