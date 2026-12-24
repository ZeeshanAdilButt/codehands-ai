import { openState, sealState } from './state.ts'
import { isIP } from 'node:net'
import type { Database } from './index.ts'

export const categories = ['email', 'phone', 'name', 'ip', 'card', 'nationalId', 'gmail', 'slack'] as const
type Category = typeof categories[number]
export interface RecordingPolicy {
  disabled?: Category[]
  fields?: string[]
}

const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
const secret = /^(?!max(?:input|output)?token$).*(?:password|passwd|passphrase|secret|token|apikey|authorization|cookie|privatekey|credentials?|signature|sessionid|accesskey|authkey|signingkey|secretkey|passwordhash|pwd)$|^(?:auth|bearer|cvv|cvc|pin)$/
const fields: Partial<Record<Category, RegExp>> = {
  email: /^(?:work|personal|contact|primary|customer|user)?email(address)?s?$/,
  phone: /^(?:work|home|contact|primary|customer|user)?(?:phone|mobile|telephone|fax)(number)?$/,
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
    if (enabled('ip')) out = out.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:[\da-f]{0,4}:){2,7}[\da-f]{0,4}/gi, v => (v.includes('.') || v.includes(':')) && isIP(v) ? '[REDACTED_IP]' : v)
    if (enabled('nationalId')) out = out.replace(/\b(?:\d{3}-\d{2}-\d{4}|\d{5}-\d{7}-\d)\b/g, '[REDACTED_NATIONAL_ID]')
    if (enabled('card')) out = out.replace(/\b(?:\d[ -]?){12,18}\d\b/g, v => {
      const digits = v.replace(/\D/g, '')
      const sum = [...digits].reverse().reduce((n, d, i) => n + (i % 2 ? (+d * 2 > 9 ? +d * 2 - 9 : +d * 2) : +d), 0)
      return sum % 10 === 0 ? '[REDACTED_CARD]' : v
    })
    if (enabled('phone')) out = out.replace(/(?<![\w.])(?:(?:\+\d{1,3}[ .-]?)?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}|03\d{9}|\+(?:\d[ -]?){8,14}\d)(?!\w|\.\d)/g, '[REDACTED_PHONE]')
    return out
  }
  function visit(value: unknown, key = '', mask?: string, gmail = false): unknown {
    if (value == null) return value
    const k = normalize(key)
    if (mask === 'SECRET' || secret.test(k)) mask = 'SECRET'
    else if (k && custom.has(k)) mask = 'CUSTOM'
    else for (const c of categories) {
      if ((typeof value === 'string' || typeof value === 'number') && enabled(c) && fields[c]?.test(k)) mask = c === 'nationalId' ? 'NATIONAL_ID' : c.toUpperCase()
    }
    if (Array.isArray(value)) return value.map(v => visit(v, typeof v === 'object' ? '' : key, mask, gmail))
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

// A replay may use PII, never credentials or tenant-defined secrets. Keep only changed
// leaves, sealed separately from public JSON. Paths survive jsonb key reordering.
export const operational = redactor({ disabled: [...categories] })

export function privateValues(scope: string[], original: unknown, displayed: string, key?: Buffer): string | null {
  if (JSON.stringify(original) === displayed) return null
  const changes: [string[], unknown][] = []
  function diff(value: any, view: any, path: string[]) {
    if (value === view) return
    if (value !== null && typeof value === 'object') {
      for (const k of Object.keys(value)) diff(value[k], view[k], [...path, k])
    } else if (!hasRedaction(value) && !/\[REDACTED_(?:SECRET|CUSTOM)\]/.test(String(view))) {
      changes.push([path, value])
    }
  }
  diff(JSON.parse(operational.json(original)), JSON.parse(displayed), [])
  return changes.length ? sealState(scope, JSON.stringify(changes), key) : null
}

export function workingValue(scope: string[], displayed: any, sealed?: string | null, key?: Buffer) {
  if (!sealed) return displayed
  if (!sealed.startsWith('sealed1:')) throw new Error('Invalid encrypted recording')
  const result = structuredClone(displayed)
  const changes: [string[], unknown][] = JSON.parse(openState(scope, sealed, key))
  for (const [path, value] of changes) {
    if (!path.length) return value
    let target = result
    for (const part of path.slice(0, -1)) {
      if (!Object.hasOwn(target, part)) throw new Error('Recording shape changed')
      target = target[part]
    }
    const last = path[path.length - 1]
    if (!Object.hasOwn(target, last)) throw new Error('Recording field missing')
    target[last] = value
  }
  return result
}

/**
 * What a person sent back after editing `displayed`: a marker they left where it was stands for the value it hides.
 * In a list whose length changed, places no longer match, so markers there stay markers (the caller refuses them).
 */
export function keepHidden(edited: any, displayed: any, original: any): unknown {
  if (typeof edited === 'string') return edited === displayed && hasRedaction(edited) ? original : edited
  if (edited === null || typeof edited !== 'object' || displayed === null || typeof displayed !== 'object') return edited
  if (Array.isArray(edited)) {
    if (!Array.isArray(displayed) || edited.length !== displayed.length) return edited
    return edited.map((v, i) => keepHidden(v, displayed[i], original?.[i]))
  }
  return Object.fromEntries(Object.entries(edited).map(([k, v]) => [k, Object.hasOwn(displayed, k) ? keepHidden(v, displayed[k], original?.[k]) : v]))
}

export function errorMessage(error: unknown) {
  return redactor().text(error instanceof Error ? error.message : String(error))
}
