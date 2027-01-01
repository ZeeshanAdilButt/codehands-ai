import { PROVIDER_HOSTS } from './hosts.ts'

export const ingestion = 'https://us.i.posthog.com'
export const configured = (token?: string) => /^phc_[a-zA-Z0-9]+$/.test(token ?? '')

/** Only our own scripts. Optional analytics is never a destination for the AI worker. */
export const csp = (o: { meta?: boolean; analytics?: boolean } = {}) => [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  `connect-src 'self' ${PROVIDER_HOSTS.map((h) => `https://${h}`).join(' ')}${o.analytics ? ' ' + ingestion : ''}`,
  // the screens set widths and positions as inline styles; a style cannot run code
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  // an attached document is shown from memory
  o.analytics ? "frame-src blob: 'self'" : "frame-src blob:",
  "base-uri 'none'",
  "form-action 'none'",
  // a meta tag may not say this one
  ...(o.meta ? [] : ["frame-ancestors 'none'"]),
].join('; ')
