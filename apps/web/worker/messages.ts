export interface ToWorker {
  id: number
  url: string
  method: string
  headers: Record<string, string>
  body?: ArrayBuffer | string
}
export type FromWorker =
  | { kind: 'progress'; step: string }
  | { kind: 'ready' }
  | { kind: 'failed'; message: string }
  | { kind: 'trouble'; message: string }
  | { kind: 'answer'; id: number; status: number; headers: [string, string][]; body: ArrayBuffer }
