/// <reference types="vite/client" />
declare module 'virtual:repo-files' {
  export const text: Record<string, string>
  export const bytes: Record<string, string>
}
declare module 'buffer/index.js' {
  export { Buffer } from 'node:buffer'
}
