import type { LogFields, Logger } from '@ap/ports'

const LIMIT = 500

/** Shapes that are a secret wherever they turn up in a message. The order matters: the wider ones come first. */
const MASKS: [RegExp, string][] = [
  // a JSON parse error quotes the text it was given, which can be a request body
  [/(Unexpected [^,]*,\s*)[\s\S]*( is not valid JSON)/g, '$1[input]$2'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 ***'],
  // what another system answered, or a model said, can repeat what was sent to it: the run record keeps it, the log does not
  [/\b((?:failed with|answered|anthropic) \d{3}\b[^:]*:|send failed: \d{3}|mcp tool \S+ failed:|label must be one of [^"]*, got) .*/gi, '$1 [answer not logged]'],
  // the platform's own session, invitation and reset tokens
  [/\bjf[sir]_[A-Za-z0-9_-]+/g, '***'],
  // provider keys and tokens: OpenAI and Anthropic, Slack, GitHub, Google, and signed JSON tokens
  [/\b(sk-|xox[abeoprs]-|gh[opsur]_|github_pat_|AIza|ya29\.)[A-Za-z0-9._-]{8,}/g, '***'],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '***'],
  [/(hooks\.slack\.com\/services\/)\S+/g, '$1***'],
  // a password inside an address: postgres://user:password@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*:[^\s/@]*@/gi, '$1***@'],
  // token=..., "password": "...", client_secret: ...
  [/((?:password|passwd|secret|token|api[_-]?key|authorization|cookie|[?&]code)["']?\s*[=:]\s*["']?)(?!\*\*\*|Bearer |Basic )[^\s"'&,;}]+/gi, '$1***'],
]

/** One line, no secrets, not too long. For messages that go into a log. */
export function maskSecrets(text: string): string {
  // cut before matching too: a huge message must not cost a long time
  let s = text.slice(0, 4 * LIMIT).replace(/\s+/g, ' ').trim()
  for (const [re, to] of MASKS) s = s.replace(re, to)
  return s.length > LIMIT ? `${s.slice(0, LIMIT)}...` : s
}

/** The message of anything thrown, and nothing else it carries. */
const messageOf = (e: unknown) => (e instanceof Error ? e.message : typeof e === 'string' ? e : String(e))

/**
 * Server logs as one JSON object per line: time, level, event, then what is known (workspace, run, error, ...).
 * Lines go to stderr, because stdout belongs to others: the MCP protocol, and the desktop app's ready signal.
 */
export function createLogger(o: { write?: (line: string) => void; now?: () => Date } = {}): Logger {
  const write = o.write ?? ((line: string) => void process.stderr.write(line + '\n'))
  const now = o.now ?? (() => new Date())
  const at = (level: 'info' | 'warn' | 'error') => (event: string, fields: LogFields = {}) => {
    const line: Record<string, unknown> = { time: now().toISOString(), level, event }
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined || v === null || v === '') continue
      line[k] = k === 'error' ? maskSecrets(messageOf(v)) : typeof v === 'number' || typeof v === 'boolean' ? v : maskSecrets(String(v))
    }
    write(JSON.stringify(line))
  }
  return { info: at('info'), warn: at('warn'), error: at('error') }
}
