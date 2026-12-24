import type { LogFields, Logger } from '@ap/ports'

const LIMIT = 500

/** A name that is followed by a secret: token=..., "password": "...", client_secret: ... */
const NAMED = String.raw`(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|[?&]code)`

/** Shapes that are a secret wherever they turn up in a message. The order matters: the wider ones come first. */
const MASKS: [RegExp, string][] = [
  // a JSON parse error quotes the text it was given, which can be a request body
  [/(Unexpected [^,]*,\s*)[\s\S]*( is not valid JSON)/g, '$1[input]$2'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 ***'],
  // what another system answered, or a model said, can repeat what was sent to it: the run record keeps it, the log does not
  [/\b((?:failed with|answered|anthropic) \d{3}\b[^:]*:|send failed: \d{3}|mcp tool \S+ failed:|label must be one of [^"]*, got) .*/gi, '$1 [answer not logged]'],
  // a quoted value goes as a whole, spaces and all, up to its closing quote or the end of a cut-off message. First in JSON
  // that sits inside a string (\"password\":\"...\"), then as written. Before the rules below, which stop at a space.
  [new RegExp(String.raw`(${NAMED}(?:\\["'])?\s*[=:]\s*)(\\["'])[\s\S]*?(\2|$)`, 'gi'), '$1$2***$3'],
  [new RegExp(String.raw`(${NAMED}["']?\s*[=:]\s*)(["'])(?:\\.|(?!\2)[^\\])*(\2|\\?$)`, 'gi'), '$1$2***$3'],
  // the platform's own session, invitation, reset, webhook and sign-in step tokens
  [/\bjf[sirwc]_[A-Za-z0-9_-]+/g, '***'],
  // provider keys and tokens: OpenAI and Anthropic, Stripe, Slack, GitHub, Google, and signed JSON tokens
  [/\b(sk-|[sr]k_(?:live|test)_|xox[abeoprs]-|gh[opsur]_|github_pat_|AIza|ya29\.)[A-Za-z0-9._-]{8,}/g, '***'],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '***'],
  // any path on a Slack webhook host is the secret, the government one included
  [/(hooks\.slack(?:-gov)?\.com\/)[^\s"'\\]+/g, '$1***'],
  // a password inside an address, up to the last @ before the path: postgres://user:pa@ss@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:"']*:[^\s/]*@/gi, '$1***@'],
  // the same names with a value that is not quoted
  [new RegExp(String.raw`(${NAMED}["']?\s*[=:]\s*["']?)(?!\*\*\*|\\["']|Bearer |Basic )[^\s"'&,;}]+`, 'gi'), '$1***'],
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

/**
 * For a long-running server. A promise nobody handled, or an error nobody caught, leaves it in an unknown state: say
 * so in one line, close what can be closed within a few seconds, and exit with a failure so the supervisor (compose,
 * a service manager) starts it again.
 */
export function exitOnCrash(log: Logger, close: () => Promise<unknown> = async () => {}, o: { closeWithinMs?: number } = {}) {
  let crashed = false
  const crash = (event: string) => (error: unknown) => {
    if (crashed) return
    crashed = true
    log.error(event, { error })
    const exit = () => process.exit(1)
    setTimeout(exit, o.closeWithinMs ?? 5000)
    Promise.resolve().then(close).then(exit, exit)
  }
  process.on('unhandledRejection', crash('unhandled rejection'))
  process.on('uncaughtException', crash('uncaught error'))
}
