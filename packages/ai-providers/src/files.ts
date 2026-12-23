import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path'
import { tryParseJson } from './json.ts'
import { ProviderError, type AiProvider, type BuildRequest, type BuildResult } from './types.ts'

/** HTTP models propose files as JSON. Only Code Hands AI writes the proposed edits to the working copy. */
export async function buildFromChat(provider: AiProvider, req: BuildRequest): Promise<BuildResult> {
  const r = await provider.chat({
    system: req.system + '\n\nYou cannot run commands. Answer with one JSON object only: {"files":[{"path":"relative/path","content":"full file text"}],"notes":"what you did"}. Paths are relative to the working folder.',
    prompt: req.prompt, timeoutMs: req.timeoutMs, signal: req.signal,
  })
  let parsed
  try {
    parsed = parseFileEdits(r.text)
  } catch (e) {
    throw new ProviderError(provider.id, `The model's answer could not be used: ${(e as Error).message}`, r.usage)
  }
  let written
  try {
    written = applyFileEdits(req.cwd, parsed.files)
  } catch (e) {
    throw new ProviderError(provider.id, (e as Error).message, r.usage)
  }
  return { text: parsed.notes || r.text, provider: provider.id, ms: r.ms, written, ...(r.usage ? { usage: r.usage } : {}) }
}

export interface FileEdit {
  path: string
  content: string
}

/** True when `rel` stays inside `root` (no absolute path, no `..` escape). */
export function insideRoot(root: string, rel: string): boolean {
  if (isAbsolute(rel) || /^[a-zA-Z]:/.test(rel)) return false
  const full = resolve(root, normalize(rel))
  const r = relative(resolve(root), full)
  return !!r && !r.startsWith('..') && !isAbsolute(r)
}

/** Reads `{ "files": [{ "path", "content" }], "notes": "..." }` from a model answer. */
export function parseFileEdits(text: string): { files: FileEdit[]; notes: string } {
  const j = tryParseJson(text) as any
  if (!j || !Array.isArray(j.files)) throw new Error('the answer did not contain a "files" list')
  const files = j.files.filter((f: any) => f && typeof f.path === 'string' && typeof f.content === 'string') as FileEdit[]
  return { files, notes: typeof j.notes === 'string' ? j.notes : '' }
}

/** Writes edits into the working copy. Refuses any path outside it. Returns the relative paths written. */
export function applyFileEdits(root: string, files: FileEdit[]): string[] {
  const written: string[] = []
  for (const f of files) {
    const rel = f.path.replace(/\\/g, '/')
    if (!insideRoot(root, rel)) throw new Error(`refused to write outside the working copy: ${f.path}`)
    const full = join(root, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, f.content.endsWith('\n') ? f.content : f.content + '\n')
    written.push(rel)
  }
  return written
}
