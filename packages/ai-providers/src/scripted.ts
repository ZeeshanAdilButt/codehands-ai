import { applyFileEdits, parseFileEdits } from './files.ts'
import { tryParseJson } from './json.ts'
import { usageOf } from './usage.ts'
import { ProviderError, type AiProvider, type BuildRequest, type BuildResult, type ChatRequest, type ChatResult, type Readiness } from './types.ts'

export type ScriptReply = string | object
export type ScriptHandler = (req: { kind: 'chat' | 'build'; system: string; prompt: string; call: number }) => ScriptReply | Promise<ScriptReply>

/**
 * Plays the model from a script. For tests and for the scripted walk-through only: it is listed in the console
 * only when JIFFY_AI_SCRIPT points at a script file, and it says so in its label.
 */
export class ScriptedProvider implements AiProvider {
  id = 'scripted' as const
  label = 'Scripted replies (testing only)'
  calls: { kind: 'chat' | 'build'; system: string; prompt: string }[] = []
  constructor(private handler: ScriptHandler | ScriptReply[]) {}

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
