import { isIP } from 'node:net'
import type { Database } from './index.ts'

export const categories = ['email', 'phone', 'name', 'ip', 'card', 'nationalId', 'gmail', 'slack'] as const
type Category = typeof categories[number]
export interface RecordingPolicy {
  disabled?: Category[]
  fields?: string[]
}

const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
const secret = /(?:password|passwd|passphrase|secret|token|apikey|authorization|cookie|privatekey|credentials?|signature|sessionid|accesskey|authkey|signingkey|secretkey|passwordhash|pwd)$|^(?:auth|bearer|cvv|cvc|pin)$/
const fields: Partial<Record<Category, RegExp>> = {
  email: /email(address)?s?$/,
  phone: /(?:phone(number)?|mobile|telephone|fax)$/,
  name: /^(first|last|full|given|family|display|real|contact|person|recipient)name$|^surname$/,
  ip: /^(client|remote|source|destination)?ip(address)?$/,
  card: /^(creditcard|debitcard|card)(number)?$|^pan$/,
  nationalId: /^(ssn|nationalid(number)?|socialsecuritynumber|cnic|aadhaar)$/,
}
export const hasRedaction = (v: unknown) => /\[REDACTED_[A-Z_]+\]/.test(JSON.stringify(v))

export function redactor(policy: RecordingPolicy = {}) {
  const custom = new Set(policy.fields?.map(normalize))
  const enabled = (c: Category) => !policy.disabled?.includes(c)
  function clean(s: string) {
    let out = s
      .replace(/([?&])([^?&=\s]+)=([^&#\s]*)/g, (all, sep, field) =>
        secret.test(normalize(field)) || custom.has(normalize(field)) ? sep + field + '=[REDACTED_SECRET]' : all)
      .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_SECRET]')
      .replace(/\b(?:Bearer|Basic)\s+[^\s"'<>,]+|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|ya29\.|AIza|AKIA)[\w.-]{6,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+/gi, '[REDACTED_SECRET]')
      .replace(/(\b[a-zA-Z][\w.-]{0,20}:\/\/)[^/\s@]+@/g, '$1[REDACTED_SECRET]@')
    // Advance past values only for sensitive assignments. A generic prefix such as
    // "error:" must not consume a following "password=..." assignment.
    const assignments = /(?<![\w.-])([\w.-]{1,128})["']?\s*[:=]\s*/g
    const value = /"[^"]*"|'[^']*'|[^\s&,;]+/y
    let start = 0
    let filtered = ''
    for (let match; (match = assignments.exec(out));) {
      const key = normalize(match[1])
      if (!secret.test(key) && !custom.has(key)) continue
      value.lastIndex = assignments.lastIndex
      if (!value.test(out)) continue
      filtered += out.slice(start, assignments.lastIndex) + '[REDACTED_SECRET]'
      start = assignments.lastIndex = value.lastIndex
    }
    out = filtered + out.slice(start)
    if (enabled('email')) out = out.replace(/(?<![\w.%+-])[\w.%+-]+@[\w.-]+\.[a-z]{1,}/gi, '[REDACTED_EMAIL]')
    if (enabled('ip')) out = out.replace(/[\da-f:.]+/gi, v => (v.includes('.') || v.includes(':')) && isIP(v) ? '[REDACTED_IP]' : v)
    if (enabled('nationalId')) out = out.replace(/\b(?:\d{3}-\d{2}-\d{4}|\d{5}-\d{7}-\d)\b/g, '[REDACTED_NATIONAL_ID]')
    if (enabled('card')) out = out.replace(/\b(?:\d[ -]?){12,18}\d\b/g, v => {
      const digits = v.replace(/\D/g, '')
      const sum = [...digits].reverse().reduce((n, d, i) => n + (i % 2 ? (+d * 2 > 9 ? +d * 2 - 9 : +d * 2) : +d), 0)
      return sum % 10 === 0 ? '[REDACTED_CARD]' : v
    })
    if (enabled('phone')) out = out.replace(/(?<![\w.])(?:\+\d{1,3}[ .-]?)?\(?\d{3}\)?[ .-]?\d{3}[ .-]?\d{4}(?![\w.])|\+(?:\d[ -]?){8,14}\d\b/g, '[REDACTED_PHONE]')
    return out
  }
  function visit(value: unknown, key = '', mask?: string, gmail = false): unknown {
    if (value == null) return value
    const k = normalize(key)
    if (mask === 'SECRET' || secret.test(k)) mask = 'SECRET'
    else if (k && custom.has(k)) mask = 'CUSTOM'
    else for (const c of categories) {
      if ((typeof value !== 'object' || Array.isArray(value)) && enabled(c) && fields[c]?.test(k)) mask = c === 'nationalId' ? 'NATIONAL_ID' : c.toUpperCase()
    }
    if (Array.isArray(value)) return value.map(v => visit(v, '', mask, gmail))
    if (typeof value === 'object') {
      const obj = value as Record<string, unknown>
      const mail = enabled('gmail') && (gmail || 'from' in obj && ('subject' in obj || 'messageId' in obj) || 'payload' in obj && ('snippet' in obj || 'threadId' in obj) || 'mimeType' in obj && 'headers' in obj)
      const slack = enabled('slack') && ('channel' in obj || 'event_id' in obj || 'response_url' in obj)
      return Object.fromEntries(Object.entries(obj).map(([field, v]) => {
        let m = mask
        if (mail && /^(from|to|cc|bcc|replyTo|raw|snippet)$/i.test(field)) m = 'GMAIL'
        if (slack && /^(user_name|username|user_profile|profile|response_url)$/i.test(field)) m = 'SLACK'
        if (mail && field === 'data' && typeof v === 'string') m = 'GMAIL'
        if (field === 'value' && typeof obj.name === 'string') {
          if (secret.test(normalize(obj.name))) m = 'SECRET'
          if (enabled('gmail') && /^(from|to|cc|bcc|reply-to)$/i.test(obj.name)) m = 'GMAIL'
        }
        return [field, visit(v, field, m, mail)]
      }))
    }
    if (mask) return '[REDACTED_' + mask + ']'
    return typeof value === 'string' ? clean(value) : value
  }
  return {
    text: clean,
    json: (v: unknown) => JSON.stringify(visit(JSON.parse(JSON.stringify(v)))),
  }
}

export async function recordingPolicy(db: Database, tenant: string): Promise<RecordingPolicy> {
  const [row] = await db.query('select policy from recording_policies where tenant_id = $1', [tenant])
  return row?.policy ?? {}
}

export async function recording(db: Database, tenant: string) {
  return redactor(await recordingPolicy(db, tenant))
}
