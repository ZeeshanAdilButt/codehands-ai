const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
const AUTH_HEADER_RE = /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{8,})/gi
const CHO_KEY_RE = /\bcho_[A-Za-z0-9]{8,}\.[A-Za-z0-9]{16,}\b/g
const API_KEY_RE = /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|gh[pousr]_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/g
const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g
const KV_SECRET_RE = /\b(api[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|private[_-]?key|secret|password|passwd|pwd|authorization)\b(\s*[:=]\s*)(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})'|([^\s,;'"&}\r\n]{4,}))/gi
const PHONE_RE = /(?<!\w)(?:\+\d{1,3}[-.\s()]*)?(?:\(?\d{3}\)?[-.\s]+\d{3}[-.\s]+\d{4}|\+\d{1,3}[-.\s]?\d{2,4}[-.\s]?\d{3,4}[-.\s]?\d{3,4}|03\d{2}[-.\s]?\d{7})(?!\w)/g

const SENSITIVE_KEY_RE = /^(?:.*[_-])?(?:password|passwd|pwd|secret|api_?key|access_?token|refresh_?token|auth(?:orization)?|cookie|private_?key|client_?secret|ssn|credit_?card|card_?number|cvv)$/i
const PII_NAME_KEY_RE = /^(?:user_?name|full_?name|customer_?name|first_?name|last_?name|contact_?name|person_?name|caller_?name|sender_?name|recipient_?name|employee_?name|author_?name|user_?email|email)$/i
const HUMAN_NAME_VALUE_RE = /^[A-Z][a-z]{1,24}(?:\s+[A-Z][a-z]{1,24}){1,2}$/
const INTRO_NAME_RE = /\b([Hh]i|[Hh]ello|[Hh]ey)(,?\s+(?:[Ii]\s+am|[Ii]'m|[Tt]his\s+is)\s+)([A-Z][a-z]{1,24}(?:\s+[A-Z][a-z]{1,24}){0,2})\b/g
const SELF_NAME_RE = /\b([Mm]y\s+name\s+is|[Ii]\s+am|[Ii]'m|[Cc]all\s+me)(\s+)([A-Z][a-z]{1,24}(?:\s+[A-Z][a-z]{1,24}){0,2})\b/g
const LABELED_NAME_RE = /\b((?:full|user|customer|contact|sender|recipient|person)[_ ]?name\s*[:=]\s*)(?:"([^"\r\n]{2,60})"|'([^'\r\n]{2,60})'|([A-Z][a-z]{1,24}(?:\s+[A-Z][a-z]{1,24}){0,2}))/gi
const TOKEN_COUNT_KEY_RE = /^(?:max_?tokens?|tokens?_?(?:in|out|count|used|limit|usage))$/i

export function redactText(text: string): string {
  if (!text) return text
  return text
    .replace(AUTH_HEADER_RE, (_, scheme: string) => `${scheme} [REDACTED_TOKEN]`)
    .replace(CHO_KEY_RE, '[REDACTED_KEY]')
    .replace(API_KEY_RE, '[REDACTED_KEY]')
    .replace(JWT_RE, '[REDACTED_JWT]')
    .replace(KV_SECRET_RE, (full, key: string, sep: string, dq?: string, sq?: string, bare?: string) => {
      const val = dq ?? sq ?? bare ?? ''
      if (!val || val.startsWith('[REDACTED_') || /^(?:true|false|null|undefined)$/i.test(val)) return full
      const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : ''
      return `${key}${sep}${quote}[REDACTED_SECRET]${quote}`
    })
    .replace(EMAIL_RE, '[REDACTED_EMAIL]')
    .replace(PHONE_RE, '[REDACTED_PHONE]')
    .replace(INTRO_NAME_RE, '$1$2[REDACTED_NAME]')
    .replace(SELF_NAME_RE, '$1$2[REDACTED_NAME]')
    .replace(LABELED_NAME_RE, (full, prefix: string, dq?: string, sq?: string, bare?: string) => {
      const val = dq ?? sq ?? bare ?? ''
      if (!val || val.startsWith('[REDACTED_')) return full
      const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : ''
      return `${prefix}${quote}[REDACTED_NAME]${quote}`
    })
}

export function redactValue(value: unknown, keyHint?: string, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === 'string') {
    if (value.startsWith('[REDACTED_')) return value
    if (keyHint) {
      if (SENSITIVE_KEY_RE.test(keyHint) && !TOKEN_COUNT_KEY_RE.test(keyHint)) {
        return value ? '[REDACTED_SECRET]' : value
      }
      if (PII_NAME_KEY_RE.test(keyHint)) {
        return value.includes('@') ? '[REDACTED_EMAIL]' : value ? '[REDACTED_NAME]' : value
      }
      if (keyHint.toLowerCase() === 'name' && HUMAN_NAME_VALUE_RE.test(value.trim())) {
        return '[REDACTED_NAME]'
      }
    }
    return redactText(value)
  }
  if (typeof value !== 'object') return value
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  if (Array.isArray(value)) return value.map((item) => redactValue(item, undefined, seen))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = redactValue(v, k, seen)
  }
  return out
}

export function sanitizeUserId(userId: string | null): string | null {
  if (userId === null) return null
  const redacted = redactText(userId)
  return redacted
}

export function sanitizeRawSpan<T extends {
  name: string
  error?: string | null
  input?: unknown
  output?: unknown
  metadata?: Record<string, unknown> | null
  userId?: string | null
}>(span: T): T {
  return {
    ...span,
    name: redactText(span.name),
    error: span.error == null ? span.error : redactText(span.error),
    input: redactValue(span.input),
    output: redactValue(span.output),
    metadata: span.metadata == null ? span.metadata : (redactValue(span.metadata) as Record<string, unknown>),
    userId: span.userId == null ? span.userId : redactText(span.userId),
  }
}
