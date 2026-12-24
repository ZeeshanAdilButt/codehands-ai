import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'

/**
 * The one check for calls to an address a person typed (connections, sources, webhooks): a cloud machine hands out its
 * own credentials at a link-local "metadata" address, so those are never called, directly or through a redirect.
 * Private networks and localhost stay allowed: on-premise systems live there.
 * A name that resolves differently between this check and the connect is not covered; a firewall rule on the host is
 * the second layer.
 */
export class BlockedAddressError extends Error {}

const blocked = new BlockList()
blocked.addSubnet('169.254.0.0', 16)
blocked.addAddress('100.100.100.200')
blocked.addSubnet('fe80::', 10, 'ipv6')
blocked.addSubnet('fd00:ec2::', 32, 'ipv6')
// IPv4 link-local written inside IPv6 (the IPv4-mapped form is matched by the IPv4 rules)
blocked.addSubnet('64:ff9b::a9fe:0', 112, 'ipv6')
blocked.addSubnet('::a9fe:0', 112, 'ipv6')

const NAMES = new Set(['metadata.google.internal', 'metadata.goog'])

/** Addresses of a host name. `false` skips resolving, for calls that never leave the process (stand-ins). */
export type Resolve = ((host: string) => Promise<string[]>) | false

const dns: Resolve = async (host) => (await lookup(host, { all: true })).map((a) => a.address)

export async function checkOutboundAddress(url: string | URL, resolve: Resolve = dns): Promise<void> {
  const u = new URL(url)
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new BlockedAddressError(`only http and https addresses may be called, not ${u.protocol}`)
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  const refuse = () => {
    throw new BlockedAddressError(`${host} is a link-local or cloud metadata address and may not be called`)
  }
  if (NAMES.has(host)) refuse()
  // a name that does not resolve is left to the call itself, which fails on it
  const addresses = isIP(host) ? [host] : resolve ? await resolve(host).catch(() => []) : []
  for (const a of addresses) {
    const ip = a.split('%')[0]
    if (blocked.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4')) refuse()
  }
}

/** What stays when a redirect leads to another host: nothing that could carry a credential. */
const HARMLESS = new Set(['accept', 'accept-language', 'content-type', 'user-agent'])
const REDIRECT = new Set([301, 302, 303, 307, 308])

const headerOf = (headers: any, name: string): string | undefined => {
  let found: string | undefined
  headers?.forEach?.((v: string, k: string) => {
    if (k.toLowerCase() === name) found = v
  })
  return found
}

/**
 * A fetch that checks the address first and follows redirects itself (at most 3), checking every one. A redirect to
 * another host, or from https to http, keeps no authorization, cookie or other custom header.
 */
export function guardedFetch<R extends { status: number }>(inner: (url: string, init: any) => Promise<R>, o: { resolve?: Resolve } = {}) {
  return async (input: string | URL, init: any = {}): Promise<R> => {
    let url = String(input)
    let req: any = { ...init }
    for (let hop = 0; ; hop++) {
      await checkOutboundAddress(url, o.resolve)
      const res = await inner(url, { ...req, redirect: 'manual' })
      if (!REDIRECT.has(res.status) || init?.redirect === 'manual') return res
      const to = headerOf((res as any).headers, 'location')
      if (!to) return res
      if (init?.redirect === 'error' || hop >= 3) throw new BlockedAddressError(hop >= 3 ? 'too many redirects' : 'the address answered with a redirect')
      await (res as any).body?.cancel?.().catch(() => {})
      const from = new URL(url)
      const next = new URL(to, from)
      const method = String(req.method ?? 'GET').toUpperCase()
      const toGet = (res.status === 303 && method !== 'HEAD') || (res.status < 303 && method === 'POST')
      const otherHost = next.host !== from.host || (from.protocol === 'https:' && next.protocol !== 'https:')
      const headers: Record<string, string> = {}
      new Headers(req.headers ?? {}).forEach((v, k) => {
        if ((!otherHost || HARMLESS.has(k)) && !(toGet && k.startsWith('content-'))) headers[k] = v
      })
      req = { ...req, headers, ...(toGet ? { method: 'GET', body: undefined } : {}) }
      url = next.href
    }
  }
}
