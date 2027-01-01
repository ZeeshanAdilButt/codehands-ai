import { createHash } from 'node:crypto'
import type { Database, DatabaseRoot, Documents } from '@ap/ports'
import { applyExtraMigrations, type ExtraMigration } from '@ap/connectors'
import { CHECKED_FOR_HIDDEN } from './readers.ts'
import type { Block, DocumentReader, ReadResult } from './types.ts'

export const DOCUMENT_MIGRATIONS: ExtraMigration[] = [
  {
    id: 310,
    name: 'document reads, pages and field links',
    tables: ['document_reads', 'document_pages', 'document_fields'],
    sql: `
create table document_reads (
  tenant_id text not null, id text not null, key text not null, filename text, content_type text, size int, sha256 text not null,
  reader text not null, reader_version text, ocr boolean not null default false, page_count int not null,
  warnings jsonb not null default '[]', created_at timestamptz not null default now(),
  primary key (tenant_id, id)
);
create unique index document_reads_key on document_reads (tenant_id, key, sha256);
create table document_pages (
  tenant_id text not null, document_id text not null, page int not null, label text, text text not null,
  width double precision, height double precision, blocks jsonb not null default '[]',
  primary key (tenant_id, document_id, page)
);
create table document_fields (
  tenant_id text not null, document_id text not null, field text not null, value text, page int, bbox jsonb, cell text,
  match text not null, run_id text, created_at timestamptz not null default now(),
  primary key (tenant_id, document_id, field)
);
`,
  },
  {
    id: 311,
    name: 'knowledge bases, their documents, passages and test questions',
    tables: ['knowledge_bases', 'knowledge_documents', 'knowledge_chunks', 'knowledge_questions'],
    sql: `
create table knowledge_bases (
  tenant_id text not null, name text not null, title text not null, settings jsonb not null,
  revision int not null default 1, embedded_tokens bigint not null default 0, strangers jsonb,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  primary key (tenant_id, name)
);
create table knowledge_documents (
  tenant_id text not null, base text not null, id text not null, title text not null, filename text, content_type text, key text,
  tags jsonb not null default '[]', enabled boolean not null default true, text text not null, pages jsonb not null, headings jsonb not null default '[]',
  warnings jsonb not null default '[]', added_by text, created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  primary key (tenant_id, base, id)
);
create table knowledge_chunks (
  tenant_id text not null, base text not null, document_id text not null, n int not null, start_at int not null, end_at int not null,
  page int not null, heading text not null default '', lead text not null default '', text text not null,
  embedding real[], embedding_model text,
  primary key (tenant_id, base, document_id, n)
);
create table knowledge_questions (
  tenant_id text not null, base text not null, n int not null, question text not null, documents jsonb not null default '[]',
  created_at timestamptz not null default now(),
  primary key (tenant_id, base, n)
);
`,
  },
  {
    id: 312,
    name: 'the sentences that answer a test question of a knowledge base',
    tables: [],
    sql: `alter table knowledge_questions add column quotes jsonb not null default '[]';`,
  },
  {
    id: 313,
    name: 'a line of context for each passage of a knowledge base',
    tables: [],
    sql: `
alter table knowledge_chunks add column context text, add column context_model text;
alter table knowledge_bases add column context_tokens bigint not null default 0, add column context_usd double precision not null default 0;
`,
  },
  {
    id: 314,
    name: 'whose a knowledge base is, who may search it, and free details',
    tables: [],
    // access null: every workflow may search it and everyone who sees knowledge may open it, as before
    sql: `alter table knowledge_bases add column customer text, add column access jsonb, add column details jsonb not null default '{}', add column api boolean not null default false;`,
  },
  {
    id: 315,
    name: 'the version, the details and the hash of a document of a knowledge base',
    tables: [],
    // sha256 null: a document kept before this. It is worked out from the text the first time it is needed
    sql: `alter table knowledge_documents add column version int not null default 1, add column details jsonb not null default '{}', add column sha256 text;`,
  },
  {
    id: 316,
    name: 'earlier versions of a document of a knowledge base',
    tables: ['knowledge_document_versions'],
    sql: `
create table knowledge_document_versions (
  tenant_id text not null, base text not null, document_id text not null, version int not null, title text not null, filename text,
  text text not null, pages jsonb not null, headings jsonb not null default '[]', warnings jsonb not null default '[]', sha256 text not null,
  added_by text, added_at timestamptz not null, created_at timestamptz not null default now(),
  primary key (tenant_id, base, document_id, version)
);
`,
  },
  {
    id: 317,
    name: 'saved runs of the test bench of a knowledge base',
    tables: ['knowledge_bench_runs'],
    sql: `
create table knowledge_bench_runs (
  tenant_id text not null, base text not null, n int not null, by text, result jsonb not null, created_at timestamptz not null default now(),
  primary key (tenant_id, base, n)
);
`,
  },
  {
    id: 318,
    name: 'who added the content of a document of a knowledge base, and when',
    tables: [],
    // null: a document kept before this. Its updated_at and added_by are read in their place, and are copied here before
    // anything changes them, because a migration of this list only adds and never updates rows
    sql: `alter table knowledge_documents add column content_at timestamptz, add column content_by text;`,
  },
]
export const applyDocumentMigrations = (root: DatabaseRoot) => applyExtraMigrations(root, DOCUMENT_MIGRATIONS)

export interface StoredDocument {
  documentId: string
  key: string
  reader: string
  ocr: boolean
  pages: { number: number; text: string }[]
  /** All pages in one text, with a form feed between pages. */
  text: string
  warnings: string[]
  /** True when the answer came from an earlier read of the same bytes. */
  cached: boolean
}

export interface LinkedField {
  field: string
  value: string
  page?: number
  bbox?: [number, number, number, number]
  cell?: string
  /** `span`: one text item holds exactly the value. `line`: the value is inside a line of text. `none`: not found. */
  match: 'span' | 'line' | 'none'
}

/** Tenant is the first part of a storage key (`tenant/mail/...`), as ingress writes them. */
export const tenantOfKey = (key: string) => key.split('/')[0]

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim()
const stripNum = (s: string) => s.replace(/[,\s]/g, '')

export function flatten(v: unknown, path = ''): { path: string; value: string }[] {
  if (v === null || v === undefined) return []
  if (Array.isArray(v)) return v.flatMap((x, i) => flatten(x, path ? `${path}.${i}` : String(i)))
  if (typeof v === 'object') return Object.entries(v as Record<string, unknown>).flatMap(([k, x]) => flatten(x, path ? `${path}.${k}` : k))
  return [{ path, value: String(v) }]
}

/** Spellings of a value that a document may use: numbers with thousands separators and trailing zeros. */
function variants(value: string): string[] {
  const out = new Set([value])
  const n = Number(value)
  if (value.trim() !== '' && Number.isFinite(n)) {
    out.add(n.toFixed(2))
    out.add(n.toLocaleString('en-US'))
    out.add(n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }))
    out.add(String(n))
  }
  return [...out]
}

/**
 * Finds where each extracted value sits in the pages. Matching is on text, in reading order, and a block is used once,
 * so two lines with the same quantity map to their own places. Values that are in no page (the model made them up,
 * or computed them) come back as `none`, which is itself useful: a reviewer sees the field has no source.
 */
export function locateFields(pages: { number: number; text: string; blocks: Block[] }[], fields: { path: string; value: string }[]): LinkedField[] {
  const used = new Set<string>()
  const out: LinkedField[] = []
  // within `lines.2.*` prefer places at or after the last place found for `lines.2.*`
  const cursor = new Map<string, number>()
  const order = pages.flatMap((p) => p.blocks.map((b, i) => ({ p: p.number, i, b, id: `${p.number}:${i}` })))
  for (const f of fields) {
    const group = f.path.split('.').slice(0, 2).join('.')
    const want = variants(f.value).map(norm)
    const wantNum = variants(f.value).map(stripNum)
    const from = cursor.get(group) ?? 0
    const pick = (pred: (o: (typeof order)[number]) => boolean) => {
      const ordered = [...order.slice(from), ...order.slice(0, from)]
      return ordered.find((o) => !used.has(o.id) && pred(o)) ?? ordered.find(pred)
    }
    const span = pick((o) => want.includes(norm(o.b.text)) || wantNum.includes(stripNum(o.b.text)))
    if (span) {
      used.add(span.id)
      cursor.set(group, order.indexOf(span))
      out.push({ field: f.path, value: f.value, page: span.p, bbox: span.b.bbox, cell: span.b.cell, match: 'span' })
      continue
    }
    // inside a longer block, or across the spans of one line
    const inBlock = pick((o) => want.some((w) => w.length >= 2 && norm(o.b.text).includes(w)))
    if (inBlock) {
      used.add(inBlock.id)
      cursor.set(group, order.indexOf(inBlock))
      out.push({ field: f.path, value: f.value, page: inBlock.p, bbox: inBlock.b.bbox, cell: inBlock.b.cell, match: 'line' })
      continue
    }
    out.push({ field: f.path, value: f.value, match: 'none' })
  }
  return out
}

export interface DocumentStoreOptions {
  root: DatabaseRoot
  documents: Documents
  reader: DocumentReader
}

/** Keeps the original, the text of each page, which reader produced it, and the links from fields to pages. */
export class DocumentStore {
  constructor(private o: DocumentStoreOptions) {}

  private db(tenantId: string): Database {
    return this.o.root.forTenant(tenantId)
  }

  /** Reads a stored file (once per distinct content) and saves pages. The original stays where ingress put it. */
  async read(a: { tenantId: string; key: string; filename?: string; contentType?: string; runId?: string; signal?: AbortSignal }): Promise<StoredDocument> {
    const file = await this.o.documents.get(a.key)
    if (!file) throw new Error(`file ${a.key} not found`)
    const sha = createHash('sha256').update(file.data).digest('hex')
    const id = `doc_${sha.slice(0, 24)}`
    const db = this.db(a.tenantId)
    const have = (await db.query('select * from document_reads where id = $1', [id]))[0]
    const kept = async (warnings: string[]) => {
      const pages = await db.query('select page, text from document_pages where document_id = $1 order by page', [id])
      return toStored(id, a.key, have.reader, have.ocr, pages.map((p) => ({ number: p.page, text: p.text })), warnings, true)
    }
    const unchecked = have?.reader === 'pdfjs' && !have.reader_version?.endsWith(CHECKED_FOR_HIDDEN)
    if (have && !unchecked) return kept(have.warnings ?? [])
    const filename = a.filename ?? a.key.split('/').pop() ?? 'file'
    const contentType = a.contentType ?? file.contentType ?? ''
    const res: ReadResult = await this.o.reader.read({ data: file.data, filename, contentType, signal: a.signal })
    // nobody is waiting for this any more: keep nothing of it
    a.signal?.throwIfAborted()
    if (have) {
      // the text and its positions stay, because links point at them; only what the reader noticed is new
      if (res.reader === have.reader) await db.query('update document_reads set warnings = $2::jsonb, reader_version = $3 where id = $1', [id, JSON.stringify(res.warnings), res.readerVersion ?? null])
      return kept(res.warnings)
    }
    await db.query(
      `insert into document_reads (tenant_id, id, key, filename, content_type, size, sha256, reader, reader_version, ocr, page_count, warnings) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb) on conflict do nothing`,
      [a.tenantId, id, a.key, filename, contentType, file.data.byteLength, sha, res.reader, res.readerVersion ?? null, res.ocr, res.pages.length, JSON.stringify(res.warnings)],
    )
    for (const p of res.pages) {
      await db.query(
        `insert into document_pages (tenant_id, document_id, page, label, text, width, height, blocks) values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb) on conflict do nothing`,
        [a.tenantId, id, p.number, p.label ?? null, p.text, p.width ?? null, p.height ?? null, JSON.stringify(p.blocks)],
      )
    }
    return toStored(id, a.key, res.reader, res.ocr, res.pages.map((p) => ({ number: p.number, text: p.text })), res.warnings, false)
  }

  async get(tenantId: string, documentId: string): Promise<(Record<string, any> & { pages: { number: number; label: string | null; text: string; width: number | null; height: number | null; blocks: Block[] }[] }) | undefined> {
    const db = this.db(tenantId)
    const d = (await db.query('select * from document_reads where id = $1', [documentId]))[0]
    if (!d) return undefined
    const pages = await db.query('select page, label, text, width, height, blocks from document_pages where document_id = $1 order by page', [documentId])
    return { ...d, pages: pages.map((p) => ({ number: p.page, label: p.label, text: p.text, width: p.width, height: p.height, blocks: p.blocks as Block[] })) }
  }

  /** Saves where each field of an extraction came from. Run again with the same fields and it replaces the rows. */
  async linkFields(a: { tenantId: string; documentId: string; fields: unknown; runId?: string }): Promise<LinkedField[]> {
    const doc = await this.get(a.tenantId, a.documentId)
    if (!doc) throw new Error(`document ${a.documentId} not found`)
    const links = locateFields(doc.pages, flatten(a.fields))
    const db = this.db(a.tenantId)
    for (const l of links) {
      await db.query(
        `insert into document_fields (tenant_id, document_id, field, value, page, bbox, cell, match, run_id) values ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9)
         on conflict (tenant_id, document_id, field) do update set value = excluded.value, page = excluded.page, bbox = excluded.bbox, cell = excluded.cell, match = excluded.match, run_id = excluded.run_id`,
        [a.tenantId, a.documentId, l.field, l.value, l.page ?? null, l.bbox ? JSON.stringify(l.bbox) : null, l.cell ?? null, l.match, a.runId ?? null],
      )
    }
    return links
  }

  async fields(tenantId: string, documentId: string): Promise<LinkedField[]> {
    const rows = await this.db(tenantId).query('select field, value, page, bbox, cell, match from document_fields where document_id = $1 order by field', [documentId])
    return rows.map((r) => ({ field: r.field, value: r.value, page: r.page ?? undefined, bbox: r.bbox ?? undefined, cell: r.cell ?? undefined, match: r.match }))
  }
}

function toStored(documentId: string, key: string, reader: string, ocr: boolean, pages: { number: number; text: string }[], warnings: string[], cached: boolean): StoredDocument {
  return { documentId, key, reader, ocr, pages, text: pages.map((p) => p.text).join('\n\f\n'), warnings, cached }
}
