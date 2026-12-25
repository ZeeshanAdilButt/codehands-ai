import type { KeyState } from './key-state.ts'
import type { Usage } from './usage.ts'

export type ChatApiId = 'deepseek' | 'openai' | 'compatible'
export type ProviderId = 'anthropic' | 'claude-cli' | 'codex-cli' | 'scripted' | ChatApiId

/** What the "Ask with" choice shows for one provider. Computed without spending anything. */
export interface Readiness {
  id: ProviderId
  label: string
  ready: boolean
  /** Not ready because a key was turned down. Test can still be pressed. */
  refused?: boolean
  /** One plain sentence: what was found, or what is missing and how to fix it. */
  detail: string
  /** Whether this provider edits files in a working copy (CLIs) or returns files for us to write (API). */
  buildMode: 'edits files' | 'returns files'
  /** Which login the provider uses and who is billed, in plain words. */
  login?: LoginInfo
  api?: { model: string; baseUrl?: string; source?: string; keyName: string }
}

/** Whose account pays for a call. Worked out from what the CLI itself reports (`claude auth status`, `codex login status`). */
export interface LoginInfo {
  billing: 'api-key' | 'subscription' | 'unknown'
  /** Where the sign-in comes from, as the CLI says it (ANTHROPIC_API_KEY, claude.ai, ChatGPT). */
  source: string
  /** One plain sentence for the screen. */
  summary: string
  /** How to switch to the other kind of login, when the owner may want to. */
  howToSwitch?: string
}

/** A conversation kept alive between turns, so a later turn sends only what changed. Only the CLIs support it. */
export interface ChatSession {
  /** A folder that stays the same for the whole conversation (the CLIs file sessions by folder). */
  dir: string
  /** The session of the last turn. Absent on the first turn: the provider starts one and returns its id. */
  id?: string
}

export interface ChatRequest {
  system: string
  prompt: string
  timeoutMs?: number
  signal?: AbortSignal
  session?: ChatSession
  /** Set when the call is not a turn of a conversation. Only the scripted provider reads it. */
  purpose?: 'test-cases'
  /** Plain-words progress while the provider works. */
  onProgress?: (text: string) => void
}

export interface ChatResult {
  text: string
  provider: ProviderId
  ms: number
  /** Set when the call ran in a session: the id to continue it with, and whether this call continued an earlier one. */
  sessionId?: string
  resumed?: boolean
  /** Only when the provider reported it. */
  usage?: Usage
}

export interface BuildRequest {
  /** Working copy. The provider may change files only inside it. */
  cwd: string
  system: string
  prompt: string
  timeoutMs?: number
  signal?: AbortSignal
}

export interface BuildResult {
  text: string
  provider: ProviderId
  ms: number
  /** Files an API provider returned and we wrote. CLI providers edit directly, so this is empty. */
  written: string[]
  /** Only when the provider reported it. */
  usage?: Usage
}

export interface AiProvider {
  id: ProviderId
  label: string
  check(): Promise<Readiness>
  chat(req: ChatRequest): Promise<ChatResult>
  build(req: BuildRequest): Promise<BuildResult>
  /** True when `chat` can continue a session (`ChatRequest.session`). */
  sessions?: boolean
  /** Kept by providers that can have a key turned down. */
  keyState?: KeyState
  /** A model change starts a fresh conversation even if the CLI stays the same. */
  sessionModel?(): string | undefined
  /** A request-scoped model selection. Credentials and endpoints stay with the configured provider. */
  withModel?(id: string): AiProvider
}

export class ProviderError extends Error {
  /** `usage`: what the call used before it failed, when the provider said. A failed call can cost money too. */
  constructor(readonly provider: ProviderId, message: string, readonly usage?: Usage) {
    super(message)
  }
}

/** A session that cannot be continued any more (deleted, or its folder changed). The caller starts a fresh one with the full prompt. */
export class SessionLostError extends ProviderError {}
