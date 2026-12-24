import { execFile } from 'node:child_process'
import { childEnv } from '@ap/ports'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDocx, isImage, isPdf, isXlsx, type DocumentReader, type ReadInput, type ReadResult } from './types.ts'

const SCRIPT = fileURLToPath(new URL('../python/docling_read.py', import.meta.url))

export interface DoclingOptions {
  /** Path to the Python that has `docling` installed (a venv). */
  python: string
  timeoutMs?: number
  /** Extra environment, for example HF_HOME to keep model files off a small disk. */
  env?: Record<string, string>
  /** Folder for the temporary copy of the input. Default: the system temp folder. */
  tempDir?: string
}

/** Docling reads files that people send in, so it gets where its models are and nothing of the server's secrets. */
export function doclingEnv(extra: Record<string, string> = {}, env: Record<string, string | undefined> = process.env): Record<string, string> {
  return { ...childEnv(env, ['HF_HOME', 'HF_HUB_OFFLINE', 'TRANSFORMERS_OFFLINE', 'TORCH_HOME', 'DOCLING_ARTIFACTS_PATH', 'OMP_NUM_THREADS', 'CUDA_VISIBLE_DEVICES', 'LD_LIBRARY_PATH', 'VIRTUAL_ENV']), ...extra, PYTHONIOENCODING: 'utf-8' }
}

/**
 * Docling (MIT, https://github.com/docling-project/docling) in a Python environment. It reads PDF, Word, Excel and
 * images into text with layout, tables and boxes, and OCRs scans and bitmap regions. It is run as a child process
 * on a temporary copy of the file: the script reads one path and writes one JSON file, and nothing else.
 */
export class DoclingReader implements DocumentReader {
  name = 'docling'
  constructor(private o: DoclingOptions) {}

  canRead(ct: string, fn: string) {
    return isPdf(ct, fn) || isDocx(ct, fn) || isXlsx(ct, fn) || isImage(ct, fn)
  }

  /** True when the python can import docling. Cached for the life of the reader. */
  private ready?: Promise<boolean>
  available(): Promise<boolean> {
    this.ready ??= new Promise<boolean>((resolve) => {
      execFile(this.o.python, ['-I', '-c', 'import docling'], { timeout: 60_000, env: doclingEnv(this.o.env) }, (e) => resolve(!e))
    })
    return this.ready
  }

  async read(input: ReadInput): Promise<ReadResult> {
    const dir = await mkdtemp(join(this.o.tempDir ?? tmpdir(), 'ap-docling-'))
    try {
      const ext = extname(input.filename) || (isPdf(input.contentType, input.filename) ? '.pdf' : '')
      const inFile = join(dir, `input${ext}`)
      const outFile = join(dir, 'out.json')
      await writeFile(inFile, input.data)
      await new Promise<void>((resolve, reject) => {
        execFile(this.o.python, ['-I', SCRIPT, inFile, outFile], { signal: input.signal, timeout: this.o.timeoutMs ?? 600_000, maxBuffer: 16 * 1024 * 1024, env: doclingEnv(this.o.env) }, (e, _out, err) => {
          if (e) reject(new Error(`docling failed: ${String(err || e.message).split('\n').slice(-5).join(' | ').slice(0, 600)}`))
          else resolve()
        })
      })
      const j = JSON.parse(await readFile(outFile, 'utf8')) as ReadResult
      return { ...j, reader: 'docling' }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
}
