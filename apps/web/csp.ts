import { PROVIDER_HOSTS } from './hosts.ts'

/** The rules the browser holds the page to: no code but our own, and no address but our own and the model providers'. */
export const csp = (o: { meta?: boolean } = {}) => [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  `connect-src 'self' ${PROVIDER_HOSTS.map((h) => `https://${h}`).join(' ')}`,
  // the screens set widths and positions as inline styles; a style cannot run code
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  // an attached document is shown from memory
  "frame-src blob:",
  "base-uri 'none'",
  "form-action 'none'",
  // a meta tag may not say this one
  ...(o.meta ? [] : ["frame-ancestors 'none'"]),
].join('; ')
