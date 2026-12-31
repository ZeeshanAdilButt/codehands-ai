import { needsApp } from './errors.ts'

/**
 * Stands in for the libraries the browser version has no use for: database drivers, mail, the TypeScript compiler, tool
 * servers. Whatever is imported from them can be named and subclassed; using it says what is needed instead.
 */
const nothing: any = new Proxy(function LeftOut() {} as any, {
  get: (_, k) => (k === 'then' || typeof k === 'symbol' ? undefined : k === 'prototype' ? {} : nothing),
  apply: needsApp,
  construct: needsApp,
})
export default nothing
export const __moduleExports: any = nothing
