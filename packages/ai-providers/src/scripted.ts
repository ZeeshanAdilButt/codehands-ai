import { applyFileEdits, parseFileEdits } from './files.ts'
import { tryParseJson } from './json.ts'
import { usageOf } from './usage.ts'
import { ProviderError, type AiProvider, type BuildRequest, type BuildResult, type ChatRequest, type ChatResult, type Readiness } from './types.ts'

export type ScriptReply = string | object
export type ScriptHandler = (req: { kind: 'chat' | 'build'; system: string; prompt: string; call: number }) => ScriptReply | Promise<ScriptReply>

/** A reply that answers a request for extra test cases. In a list of replies these are kept apart from the others. */
const isCases = (r: ScriptReply) => typeof r === 'object' && Array.isArray((r as { cases?: unknown }).cases)

/**
 * Plays the model from a script. For tests and for the scripted walk-through only: it is listed in the console
 * only when JIFFY_AI_SCRIPT points at a script file, and it says so in its label.
 */
export class ScriptedProvider implements AiProvider {
  id = 'scripted' as const
  label = 'Scripted replies (testing only)'
  calls: { kind: 'chat' | 'build'; system: string; prompt: string }[] = []
  /** The requests for extra test cases. They are not in `calls` and do not move the script on. */
  caseCalls: { system: string; prompt: string }[] = []
  private handler: ScriptHandler | ScriptReply[]
  private cases: ScriptReply[]
  constructor(handler: ScriptHandler | ScriptReply[]) {
    this.cases = Array.isArray(handler) ? handler.filter(isCases) : []
    this.handler = Array.isArray(handler) ? handler.filter((r) => !isCases(r)) : handler
  }

  async check(): Promise<Readiness> {
    return { id: this.id, label: this.label, ready: true, detail: 'Answers from a prepared script. No model is called.', buildMode: 'returns files' }
  }

  private async next(kind: 'chat' | 'build', system: string, prompt: string): Promise<string> {
    this.calls.push({ kind, system, prompt })
    const call = this.calls.length - 1
    let r: ScriptReply | undefined
    if (typeof this.handler === 'function') r = await this.handler({ kind, system, prompt, call })
    else r = this.handler[Math.min(call, this.handler.length - 1)]
    if (r === undefined) throw new ProviderError(this.id, 'The script has no reply for this call.')
    return typeof r === 'string' ? r : JSON.stringify(r)
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const t = Date.now()
    if (req.purpose === 'test-cases') {
      this.caseCalls.push({ system: req.system, prompt: req.prompt })
      // a script with nothing to say about test cases gives none, and nothing was used
      const r = (this.cases[Math.min(this.caseCalls.length, this.cases.length) - 1] ?? { cases: [], usage: { tokensIn: 0, tokensOut: 0, costUsd: 0 } }) as { usage?: object }
      const usage = usageOf(r.usage)
      return { text: JSON.stringify(r), provider: this.id, ms: Date.now() - t, ...(usage ? { usage } : {}) }
    }
    return { text: await this.next('chat', req.system, req.prompt), provider: this.id, ms: Date.now() - t }
  }

  async build(req: BuildRequest): Promise<BuildResult> {
    const t = Date.now()
    const text = await this.next('build', req.system, req.prompt)
    const parsed = parseFileEdits(text)
    // a reply may say what it "used", so the screens that show it can be tried without a model
    const usage = usageOf((tryParseJson(text) as { usage?: object } | undefined)?.usage)
    return { text: parsed.notes, provider: this.id, ms: Date.now() - t, written: applyFileEdits(req.cwd, parsed.files), ...(usage ? { usage } : {}) }
  }
}
