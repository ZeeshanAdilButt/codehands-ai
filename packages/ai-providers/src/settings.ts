import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ProviderId } from './types.ts'

export interface AiSettings {
  /** Stored outside git, in the data folder. The environment variable ANTHROPIC_API_KEY wins when set. */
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
  update(patch: Partial<AiSettings>): AiSettings {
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
  publicView(env: NodeJS.ProcessEnv = process.env) {
    const s = this.read()
    const fromEnv = !!env.ANTHROPIC_API_KEY
    const key = env.ANTHROPIC_API_KEY ?? s.anthropicApiKey
    return {
      anthropicKey: key ? { source: fromEnv ? 'environment' : 'settings', hint: '...' + key.slice(-4) } : null,
      anthropicModel: s.anthropicModel ?? '',
      claudeModel: s.claudeModel ?? '',
      codexModel: s.codexModel ?? '',
      claudeUseEnvKey: !!s.claudeUseEnvKey,
      lastProvider: s.lastProvider ?? null,
    }
  }
}
