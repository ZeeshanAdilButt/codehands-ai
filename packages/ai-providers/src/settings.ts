import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ProviderId } from './types.ts'

export interface AiSettings {
  /** Only ever read: where older versions kept the key. It is moved to the encrypted vault at start. */
  anthropicApiKey?: string
  anthropicModel?: string
  deepseekModel?: string
  openaiModel?: string
  compatibleModel?: string
  claudeModel?: string
  codexModel?: string
  /** Let Claude Code see ANTHROPIC_API_KEY. Off by default, so it uses the owner's Claude subscription sign-in. */
  claudeUseEnvKey?: boolean
  lastProvider?: ProviderId
  /**
   * Per workspace: the model that answers for steps that name only a stand-in, or `practice`. Under `*` the last program or
   * practice that was chosen, for a workspace where nobody chose yet (see apps/console/src/run-with.ts).
   */
  runWith?: Record<string, string>
  /** How many workflow steps may use Claude Code or Codex at once; the others wait in line. Default 2. */
  localAtOnce?: number
}

/** Console settings in one JSON file under .data (ignored by git). */
export class SettingsStore {
  constructor(readonly file: string) {}
  read(): AiSettings {
    try {
      return JSON.parse(readFileSync(this.file, 'utf8')) as AiSettings
    } catch {
      return {}
    }
  }
  /** A key cannot be written here, only removed: it belongs in the encrypted vault. */
  update(patch: Partial<Omit<AiSettings, 'anthropicApiKey'>> & { anthropicApiKey?: undefined }): AiSettings {
    const next: AiSettings = { ...this.read() }
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === '' || v === null) delete (next as any)[k]
      else (next as any)[k] = v
    }
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = this.file + '.tmp'
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    renameSync(tmp, this.file)
    return next
  }
  /** What the browser may see: never the key itself. */
  publicView(env: NodeJS.ProcessEnv = process.env, savedKey?: string) {
    const s = this.read()
    const fromEnv = !!env.ANTHROPIC_API_KEY
    const key = env.ANTHROPIC_API_KEY || savedKey || s.anthropicApiKey
    return {
      anthropicKey: key ? { source: fromEnv ? 'environment' : 'settings', hint: '...' + key.slice(-4) } : null,
      anthropicModel: s.anthropicModel ?? '',
      claudeModel: s.claudeModel ?? '',
      codexModel: s.codexModel ?? '',
      claudeUseEnvKey: !!s.claudeUseEnvKey,
      localAtOnce: s.localAtOnce ?? 2,
      lastProvider: s.lastProvider ?? null,
    }
  }
}
