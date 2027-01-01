import { useEffect, useRef, useState } from 'react'
import { DEL, PATCH, POST, go, useGet } from '../api'
import { browserShell } from '../browser-shell'
import { PassageText, Passages, WAY, under, type Answer } from '../Passages'
import { Async, EmptyState, ScrollTable, Section, ago, exact, num, plural, useAct } from '../operate-ui'
import { Button, Chip, DataTable, Dialog, Fact, Facts, Field, Icon, IconButton, Input, Menu, Notice, PageHeader, Select, Tabs, Textarea, confirmDialog, toast } from '../ui'
import { useWorkflowNames } from '../workflow-names'

type Cut = 'headings' | 'paragraphs' | 'sentences' | 'size' | 'document'
type Way = 'keyword' | 'fuzzy' | 'meaning'
interface Chunking { by: Cut; size: number; overlap: number }
interface Settings {
  chunk: Chunking
  search: { methods: Way[]; take: number; candidates: number; perDocument: number; strictness: 'loose' | 'normal' | 'strict' }
  embedding: { provider: 'openai' | 'compatible'; model: string } | null
}
interface Base { name: string; title: string; settings: Settings; documents: number; passages: number; withoutVector: number; embeddedTokens: number; updatedAt: string }
interface Doc { id: string; title: string; filename: string | null; tags: string[]; enabled: boolean; characters: number; passages: number; withoutVector: number; warnings: string[]; updatedAt: string }
interface Full extends Base { documentList: Doc[]; usedBy: { workflow: string; label: string }[]; embeddings: { ready: { openai: boolean; compatible: boolean }; openai: { model: string; usdPerMTok: number }[] } }
interface Question { id: number; question: string; documents: string[] }
interface Compared { questions: Question[]; warnings: string[]; ways: { chunk: Chunking; methods: Way[]; current: boolean; passages: number; right: number; mrr: number; places: number[] }[] }

const CUTS: Record<Cut, [string, string]> = {
  headings: ['By heading', 'A passage never crosses a heading and keeps the headings above it. Best for policies, manuals and help articles.'],
  paragraphs: ['By paragraph', 'Whole paragraphs, put together up to the size. Best for text without headings.'],
  sentences: ['By sentence', 'Whole sentences, put together up to the size. Best for long running text.'],
  size: ['By size only', 'Cut at the size, between two words. For text without any structure.'],
  document: ['Not at all', 'One passage for each document. Best for short questions and answers.'],
}
const METHODS: Record<Way, string> = {
  keyword: 'Ranks by the words of the question, and rare words count more (BM25). Best for names, codes and exact terms.',
  fuzzy: 'The same, and a mistyped word counts as the closest word in your documents.',
  meaning: 'Finds passages that say the same in other words (embeddings). Needs a model below.',
}
const wayNames = (m: Way[]) => m.map((x, i) => (i ? WAY[x]!.toLowerCase() : WAY[x])).join(' + ')
const at = (base: string, rest = '') => `/v1/knowledge/${encodeURIComponent(base)}${rest}`
const link = (base: string, doc?: string) => `#/knowledge/${encodeURIComponent(base)}${doc ? `/${encodeURIComponent(doc)}` : ''}`
const ACCEPT = '.pdf,.docx,.xlsx,.md,.txt,.csv,.html,.htm'

export function KnowledgeList() {
  const list = useGet<Base[]>('/v1/knowledge')
  const [adding, setAdding] = useState(false)
  return (
    <>
      <PageHeader title="Knowledge" description="The documents your workflows answer from, such as help articles, policies and price lists." actions={<Button variant="primary" onClick={() => setAdding(true)}>Add a knowledge base</Button>} />
      <Async state={list} what="the knowledge bases" rows={4}>{() => (
        <Section flush>
          <DataTable<Base> caption="Knowledge bases" rows={list.data!} rowKey={(b) => b.name} rowHref={(b) => link(b.name)}
            empty={<EmptyState title="No documents yet">Add a knowledge base, put your documents in it, and a workflow step can search them.</EmptyState>}
            columns={[
              { key: 'title', header: 'Knowledge base', primary: true, sort: (b) => b.title, cell: (b) => b.title },
              { key: 'docs', header: 'Documents', align: 'right', sort: (b) => b.documents, cell: (b) => num(b.documents) },
              { key: 'passages', header: 'Passages', align: 'right', sort: (b) => b.passages, cell: (b) => num(b.passages) },
              { key: 'search', header: 'Searched by', secondary: true, cell: (b) => wayNames(b.settings.search.methods) },
              { key: 'at', header: 'Changed', sort: (b) => b.updatedAt, cell: (b) => <span className="muted" title={exact(b.updatedAt)}>{ago(b.updatedAt)}</span> },
            ]} />
        </Section>
      )}</Async>
      {adding && <AddBase onClose={() => setAdding(false)} />}
    </>
  )
}

function AddBase({ onClose }: { onClose: () => void }) {
  const [title, setTitle] = useState('')
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const save = async () => {
    if (!title.trim() || busy) return
    setBusy(true)
    try { go(link((await POST<Base>('/v1/knowledge', { title })).name).slice(1)) } catch (e) { setError((e as Error).message); setBusy(false) }
  }
  return (
    <Dialog as="form" title="Add a knowledge base" size="sm" onClose={onClose} onSubmit={save} busy={busy}
      footer={<><Button onClick={onClose} disabled={busy}>Cancel</Button><Button type="submit" variant="primary" loading={busy} disabled={!title.trim()}>Add it</Button></>}>
      <Field label="Name" help="For example Help center, or Product manuals." error={error}><Input autoFocus value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} /></Field>
    </Dialog>
  )
}

type Tab = 'documents' | 'try' | 'compare' | 'settings'

export function KnowledgeBase({ name }: { name: string }) {
  const b = useGet<Full>(at(name))
  const { nameOf, hrefOf } = useWorkflowNames()
  const [tab, setTab] = useState<Tab>('documents')
  const { busy, act } = useAct(b.reload)
  const [writing, setWriting] = useState(false)
  const [sending, setSending] = useState<string>()
  const picker = useRef<HTMLInputElement>(null)
  const crumbs = [{ label: 'Knowledge', href: '#/knowledge' }]
  const d = b.data
  if (!d) return <><PageHeader title={b.error ? 'Knowledge base' : <span className="muted">Loading</span>} breadcrumbs={crumbs} /><Async state={b} what="the knowledge base" rows={8}>{() => null}</Async></>

  /** Makes the vectors a few dozen passages at a time, so that a stop half way loses nothing. */
  const vectors = async () => {
    for (let left = 1; left > 0;) {
      const r = await POST<{ left: number; done: number }>(at(name, '/vectors'))
      left = r.done ? r.left : 0
      if (left) setSending(`Preparing search by meaning, ${plural(left, 'passage')} to go`)
    }
  }
  const upload = async (files: FileList | null) => {
    const wrong: string[] = []
    let done = 0
    for (const [i, f] of [...(files ?? [])].entries()) {
      setSending(`Reading ${f.name}${files!.length > 1 ? `, ${i + 1} of ${files!.length}` : ''}`)
      try {
        if (f.size > 15_000_000) throw new Error('it is larger than 15 MB')
        const bytes = new Uint8Array(await f.arrayBuffer())
        let raw = ''
        for (let j = 0; j < bytes.length; j += 0x8000) raw += String.fromCharCode(...bytes.subarray(j, j + 0x8000))
        await POST(at(name, '/documents'), { filename: f.name, contentType: f.type || undefined, encoding: 'base64', data: btoa(raw) })
        done++
      } catch (e) { const why = (e as Error).message; wrong.push(why.startsWith(f.name) ? why : `${f.name}: ${why}`) }
    }
    try { if (done && d.settings.embedding) await vectors() } catch (e) { wrong.push((e as Error).message) }
    setSending(undefined)
    if (picker.current) picker.current.value = ''
    if (done) toast(`${plural(done, 'document')} added.`)
    if (wrong.length) toast(wrong.join(' '), true)
    b.reload()
  }
  const remove = async () => {
    const ok = await confirmDialog({ title: `Delete ${d.title}?`, body: `Its ${plural(d.documents, 'document')} and the original files are deleted, and this cannot be undone.${d.usedBy.length ? ` ${d.usedBy.map((u) => nameOf(u.workflow)).join(', ')} will stop at the step that searches it.` : ''}`, confirmLabel: 'Delete', tone: 'danger' })
    if (ok && (await act('delete', () => DEL(at(name)), `${d.title} is deleted.`))) go('/knowledge')
  }
  const uses = [...new Map(d.usedBy.map((u) => [u.workflow, u])).values()]
  return (
    <>
      <PageHeader title={d.title} breadcrumbs={crumbs}
        description={<>{plural(d.documents, 'document')} in {plural(d.passages, 'passage')}. {uses.length ? <>Used by {uses.map((u, i) => <span key={u.workflow}>{i > 0 && ', '}<a href={hrefOf(u.workflow)}>{nameOf(u.workflow)}</a></span>)}.</> : <>No workflow searches it yet. In a workflow, use the step <code>code/search-knowledge</code> with the base <code>{name}</code>.</>}</>}
        actions={<>
          <Button variant="primary" loading={!!sending} onClick={() => picker.current?.click()}>Add files</Button>
          <Button disabled={!!sending} onClick={() => setWriting(true)}>Write a text</Button>
          <Menu label="More" align="end" triggerClass="btn" trigger={<Icon name="more" size={16} />} items={[{ id: 'delete', label: 'Delete this knowledge base', icon: 'trash', danger: true, onSelect: () => void remove() }]} />
        </>} />
      <input ref={picker} type="file" multiple accept={ACCEPT} hidden aria-label="Files to add" onChange={(e) => void upload(e.target.files)} />
      {sending && <Notice><span role="status">{sending}</span></Notice>}
      {!sending && d.withoutVector > 0 && <Notice tone="warn" action={<Button size="sm" onClick={async () => { setSending('Preparing search by meaning'); try { await vectors() } catch (e) { toast((e as Error).message, true) } setSending(undefined); b.reload() }}>Prepare them</Button>}>{plural(d.withoutVector, 'passage')} cannot be found by meaning yet.</Notice>}
      <Tabs<Tab> label="Knowledge base" value={tab} onChange={setTab} tabs={[['documents', 'Documents', d.documents], ['try', 'Try a question'], ['compare', 'Compare ways to search'], ['settings', 'Settings']]} />
      <div role="tabpanel" className="col" style={{ gap: 'var(--s5)' }}>
        {tab === 'documents' && <Documents d={d} busy={busy} act={act} />}
        {tab === 'try' && <Try d={d} />}
        {tab === 'compare' && <Compare d={d} />}
        {tab === 'settings' && <SettingsForm key={JSON.stringify(d.settings)} d={d} saved={async (s) => { if (s.embedding && s.withoutVector) { setSending('Preparing search by meaning'); try { await vectors() } catch (e) { toast((e as Error).message, true) } setSending(undefined) } b.reload() }} />}
      </div>
      {writing && <WriteText base={name} onClose={() => setWriting(false)} done={async () => { setWriting(false); if (d.settings.embedding) await vectors().catch((e) => toast((e as Error).message, true)); b.reload() }} />}
    </>
  )
}

function Documents({ d, busy, act }: { d: Full; busy?: string; act: ReturnType<typeof useAct>['act'] }) {
  const drop = async (x: Doc) => {
    if (await confirmDialog({ title: `Remove ${x.title}?`, body: 'Its passages and the original file are deleted. To keep it and only stop finding it, switch it off.', confirmLabel: 'Remove', tone: 'danger' })) await act(x.id, () => DEL(at(d.name, `/documents/${encodeURIComponent(x.id)}`)), `${x.title} is removed.`)
  }
  return (
    <Section flush>
      <DataTable<Doc> caption="Documents" rows={d.documentList} rowKey={(x) => x.id} rowHref={(x) => link(d.name, x.id)}
        empty={<EmptyState title="No documents yet">Add PDF, Word, Excel, Markdown, text, CSV or web page files, or write a text.</EmptyState>}
        actions={(x) => <>
          <Button size="sm" variant="quiet" disabled={!!busy} aria-label={`Switch ${x.title} ${x.enabled ? 'off' : 'on'}`} onClick={() => act(x.id, () => PATCH(at(d.name, `/documents/${encodeURIComponent(x.id)}`), { enabled: !x.enabled }), x.enabled ? `${x.title} is not found any more.` : `${x.title} can be found again.`)}>{x.enabled ? 'Switch off' : 'Switch on'}</Button>
          <IconButton icon="trash" size="sm" label={`Remove ${x.title}`} disabled={!!busy} onClick={() => drop(x)} />
        </>}
        columns={[
          { key: 'title', header: 'Document', primary: true, sort: (x) => x.title, cell: (x) => <>{x.title}{!x.enabled && <> <Chip>off</Chip></>}{x.warnings.length > 0 && <> <Chip tone="w">look at it</Chip></>}</> },
          { key: 'id', header: 'Cited as', secondary: true, sort: (x) => x.id, cell: (x) => <span className="muted">{x.id}</span> },
          { key: 'tags', header: 'Tags', secondary: true, cell: (x) => x.tags.join(', ') },
          { key: 'n', header: 'Passages', align: 'right', sort: (x) => x.passages, cell: (x) => num(x.passages) },
          { key: 'at', header: 'Changed', sort: (x) => x.updatedAt, cell: (x) => <span className="muted" title={exact(x.updatedAt)}>{ago(x.updatedAt)}</span> },
        ]} />
    </Section>
  )
}

function WriteText({ base, onClose, done }: { base: string; onClose: () => void; done: () => void }) {
  const [title, setTitle] = useState('')
  const [text, setText] = useState('')
  const [tags, setTags] = useState('')
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const save = async () => {
    if (!title.trim() || !text.trim() || busy) return
    setBusy(true)
    try { await POST(at(base, '/documents'), { title, data: text, tags: tags.split(',').map((t) => t.trim()).filter(Boolean) }); done() } catch (e) { setError((e as Error).message); setBusy(false) }
  }
  return (
    <Dialog as="form" title="Write a text" onClose={onClose} onSubmit={save} busy={busy}
      footer={<><Button onClick={onClose} disabled={busy}>Cancel</Button><Button type="submit" variant="primary" loading={busy} disabled={!title.trim() || !text.trim()}>Add the text</Button></>}>
      <Field label="Title"><Input autoFocus value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} /></Field>
      <Field label="Text" help="A line that begins with # is a heading." error={error}><Textarea rows={10} value={text} onChange={(e) => setText(e.target.value)} /></Field>
      <Field label="Tags" optional help="With commas between them. A step can search only the documents with a tag."><Input value={tags} onChange={(e) => setTags(e.target.value)} /></Field>
    </Dialog>
  )
}

function Try({ d }: { d: Full }) {
  const [question, setQuestion] = useState('')
  const [methods, setMethods] = useState<Way[]>(d.settings.search.methods)
  const [answer, setAnswer] = useState<Answer>()
  const [busy, setBusy] = useState(false)
  const ask = async () => {
    if (!question.trim() || !methods.length || busy) return
    setBusy(true)
    try { setAnswer(await POST<Answer>(at(d.name, '/search'), { question, settings: { methods } })) } catch (e) { toast((e as Error).message, true) } finally { setBusy(false) }
  }
  return (
    <>
      <form className="kn-ask" onSubmit={(e) => { e.preventDefault(); void ask() }}>
        <Field label="A question, or a message a customer could send"><Textarea rows={3} value={question} onChange={(e) => setQuestion(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void ask() } }} /></Field>
        <div className="kn-ways" role="group" aria-label="Search by">{(['keyword', 'fuzzy', 'meaning'] as const).map((m) => <label key={m} className="check-row"><input type="checkbox" checked={methods.includes(m)} disabled={m === 'meaning' && !d.settings.embedding} onChange={(e) => setMethods(e.target.checked ? [...methods, m] : methods.filter((x) => x !== m))} /><span>{WAY[m]}</span></label>)}</div>
        <div><Button type="submit" variant="primary" loading={busy} disabled={!question.trim() || !methods.length}>Search</Button></div>
        {!d.settings.embedding && <p className="small muted">Search by meaning is off. Choose a model for it in Settings.</p>}
      </form>
      {answer && <Section title={answer.passages.length ? `${plural(answer.passages.length, 'passage')} a workflow would get` : 'A workflow would get nothing'} hint={answer.passages.length ? undefined : 'Then the step says found: false, and a person can take over.'}><Passages answer={answer} base={d.name} /></Section>}
    </>
  )
}

function Compare({ d }: { d: Full }) {
  const qs = useGet<Question[]>(at(d.name, '/questions'))
  const [question, setQuestion] = useState('')
  const [doc, setDoc] = useState('')
  const [result, setResult] = useState<Compared>()
  const { busy, act } = useAct(() => { setResult(undefined); qs.reload() })
  const title = (id: string) => d.documentList.find((x) => x.id === id)?.title ?? id
  const add = async () => { if (question.trim() && doc && (await act('add', () => POST(at(d.name, '/questions'), { question, documents: doc === '-' ? [] : [doc] })))) { setQuestion(''); setDoc('') } }
  const run = async () => { try { setResult(await POST<Compared>(at(d.name, '/compare'))) } catch (e) { toast((e as Error).message, true) } }
  const best = Math.max(0, ...(result?.ways ?? []).map((w) => w.right))
  const now = result?.ways.find((w) => w.current)
  const missed = now ? result!.questions.filter((_, i) => !now.places[i]) : []
  return (
    <>
      <Section title="Questions with a known answer" hint="Write what customers really ask, and choose the document that answers it. Then see which way of cutting and searching finds the right one most often.">
        <Async state={qs} what="the questions" rows={3}>{() => (
          <div className="col">
            {qs.data!.length > 0 && <div className="cu-rows">{qs.data!.map((x) => (
              <div key={x.id}><span className="what"><b>{x.question}</b><span className="small muted">{x.documents.length ? x.documents.map(title).join(', ') : 'No document answers it'}</span></span><IconButton icon="trash" size="sm" label={`Remove the question ${x.question}`} disabled={!!busy} onClick={() => act('drop', () => DEL(at(d.name, `/questions/${x.id}`)))} /></div>
            ))}</div>}
            <form className="cu-form" onSubmit={(e) => { e.preventDefault(); void add() }}>
              <Field label="Question"><Input value={question} onChange={(e) => setQuestion(e.target.value)} /></Field>
              <Field label="Answered by"><Select value={doc} onChange={(e) => setDoc(e.target.value)}><option value="">Choose</option>{d.documentList.map((x) => <option key={x.id} value={x.id}>{x.title}</option>)}<option value="-">No document answers it</option></Select></Field>
              <Button type="submit" loading={busy === 'add'} disabled={!question.trim() || !doc}>Add</Button>
            </form>
            <div><Button variant="primary" disabled={!qs.data!.length} onClick={run}>Compare</Button></div>
          </div>
        )}</Async>
      </Section>
      {result && (
        <Section flush title="How each way did" hint="Nothing was changed. To use another way, choose it in Settings.">
          {result.warnings.map((w) => <Notice key={w} tone="warn">{w}</Notice>)}
          <ScrollTable label="How each way did">
            <table className="op-table">
              <thead><tr><th>Cut</th><th>Searched by</th><th>Passages</th><th>Right</th><th>Average place</th></tr></thead>
              <tbody>{result.ways.map((w, i) => {
                const placed = w.places.filter((p, j) => p && result.questions[j]!.documents.length)
                return <tr key={i}><td>{CUTS[w.chunk.by][0]}{w.current && <> <Chip>in use</Chip></>}{w.right === best && now && best > now.right && <> <Chip tone="g">better</Chip></>}</td><td>{wayNames(w.methods)}</td><td>{num(w.passages)}</td><td>{w.right} of {w.places.length}</td><td>{placed.length ? (placed.reduce((a, b) => a + b, 0) / placed.length).toFixed(1) : '-'}</td></tr>
              })}</tbody>
            </table>
          </ScrollTable>
          {missed.length > 0 && <div className="kn-missed"><p>What is in use now got {missed.length === 1 ? 'this one' : 'these'} wrong:</p><ul>{missed.map((q) => <li key={q.id}>{q.question} <span className="muted">{q.documents.length ? `did not find ${q.documents.map(title).join(', ')}` : 'found something, and no document answers it'}</span></li>)}</ul></div>}
        </Section>
      )}
    </>
  )
}

function SettingsForm({ d, saved }: { d: Full; saved: (s: { embedding: boolean; withoutVector: number }) => Promise<void> }) {
  const [s, setS] = useState(d.settings)
  const [title, setTitle] = useState(d.title)
  const [busy, setBusy] = useState(false)
  const chunk = (c: Partial<Chunking>) => setS({ ...s, chunk: { ...s.chunk, ...c } })
  const search = (x: Partial<Settings['search']>) => setS({ ...s, search: { ...s.search, ...x } })
  const own = s.embedding?.provider === 'compatible'
  const model = !s.embedding ? '' : own ? 'own' : s.embedding.model
  const pick = (v: string) => setS({ ...s, embedding: !v ? null : v === 'own' ? { provider: 'compatible', model: '' } : { provider: 'openai', model: v }, search: { ...s.search, methods: v ? [...new Set([...s.search.methods, 'meaning' as const])] : s.search.methods.filter((m) => m !== 'meaning') } })
  const price = d.embeddings.openai.find((m) => m.model === s.embedding?.model)?.usdPerMTok
  const tokens = d.documentList.reduce((n, x) => n + x.characters, 0) / 4
  const dirty = JSON.stringify(s) !== JSON.stringify(d.settings) || title !== d.title
  const wrong = !s.search.methods.length ? 'Choose at least one way to search.' : own && !s.embedding!.model.trim() ? 'Write the name of the embedding model.' : s.chunk.overlap > s.chunk.size / 2 ? 'A passage can repeat at most half of its size.' : undefined
  const save = async () => {
    setBusy(true)
    try { const b = await PATCH<Base>(at(d.name), { title, settings: s }); toast('Saved. The next search uses it.'); await saved({ embedding: !!b.settings.embedding, withoutVector: b.withoutVector }) } catch (e) { toast((e as Error).message, true); setBusy(false) }
  }
  useEffect(() => setBusy(false), [d])
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (dirty && !wrong) void save() }}>
      <Facts>
        <Fact title="Name"><div className="kn-set"><Input aria-label="Name" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} /></div></Fact>
        <Fact title="How documents are cut" hint="A search finds passages, not whole files">
          <div className="kn-set">
            <Field label="Cut" help={CUTS[s.chunk.by][1]}><Select value={s.chunk.by} onChange={(e) => chunk({ by: e.target.value as Cut })}>{Object.entries(CUTS).map(([k, [name]]) => <option key={k} value={k}>{name}</option>)}</Select></Field>
            {s.chunk.by !== 'document' && <div className="kn-two">
              <Field label="Longest passage" help={`Characters, about ${Math.round(s.chunk.size / 6)} words`}><Input type="number" min={100} max={8000} step={100} value={s.chunk.size} onChange={(e) => chunk({ size: Number(e.target.value) })} /></Field>
              <Field label="Repeat" help="Characters of the passage before"><Input type="number" min={0} max={2000} step={50} value={s.chunk.overlap} onChange={(e) => chunk({ overlap: Number(e.target.value) })} /></Field>
            </div>}
          </div>
        </Fact>
        <Fact title="How it is searched" hint="Several ways are put together by rank">
          <div className="kn-set">
            {(['keyword', 'fuzzy', 'meaning'] as const).map((m) => <label key={m} className="check-row"><input type="checkbox" checked={s.search.methods.includes(m)} disabled={m === 'meaning' && !s.embedding} onChange={(e) => search({ methods: e.target.checked ? [...s.search.methods, m] : s.search.methods.filter((x) => x !== m) })} /><span>{WAY[m]}<br /><span className="small muted">{METHODS[m]}</span></span></label>)}
          </div>
        </Fact>
        <Fact title="Model for meaning" hint="Claude does not offer one">
          <div className="kn-set">
            <Field label="Embedding model" help={s.embedding && !own ? `Your documents and every question are sent to OpenAI. About $${((tokens * (price ?? 0)) / 1e6).toFixed(4)} to prepare these documents once.` : own ? 'Any server that speaks the OpenAI language, such as Ollama on this computer. Its address is in AI settings.' : 'Off. Nothing is sent anywhere, and search by words is free.'}>
              <Select value={model} onChange={(e) => pick(e.target.value)}><option value="">None</option>{d.embeddings.openai.map((m) => <option key={m.model} value={m.model}>OpenAI {m.model}</option>)}{!browserShell() && <option value="own">Your own server</option>}</Select>
            </Field>
            {own && <Field label="Name of the model" help="For example nomic-embed-text"><Input value={s.embedding!.model} onChange={(e) => setS({ ...s, embedding: { provider: 'compatible', model: e.target.value } })} /></Field>}
            {s.embedding && !d.embeddings.ready[s.embedding.provider] && <Notice tone="warn">{own ? 'No address is saved for your own server.' : 'No OpenAI key is saved.'} <a href="#/settings">Open AI settings</a></Notice>}
          </div>
        </Fact>
        <Fact title="What counts as found" hint="Too little is better than a wrong answer">
          <div className="kn-set">
            <Field label="A passage has to fit" help="When nothing fits, the step says so and a person can take over."><Select value={s.search.strictness} onChange={(e) => search({ strictness: e.target.value as Settings['search']['strictness'] })}><option value="loose">A little</option><option value="normal">Well</option><option value="strict">Very well</option></Select></Field>
            <div className="kn-two">
              <Field label="Passages at most"><Input type="number" min={1} max={20} value={s.search.take} onChange={(e) => search({ take: Number(e.target.value) })} /></Field>
              <Field label="From one document"><Input type="number" min={1} max={20} value={s.search.perDocument} onChange={(e) => search({ perDocument: Number(e.target.value) })} /></Field>
            </div>
          </div>
        </Fact>
      </Facts>
      <div className="row" style={{ marginTop: 'var(--s4)' }}><Button type="submit" variant="primary" loading={busy} disabled={!dirty || !!wrong}>Save</Button>{wrong && <span className="small" style={{ color: 'var(--bad)' }}>{wrong}</span>}</div>
    </form>
  )
}

export function KnowledgeDocument({ base, id }: { base: string; id: string }) {
  const b = useGet<Base>(at(base))
  const x = useGet<Doc & { text: string; chunks: { text: string; heading: string; lead: string; page: number }[] }>(at(base, `/documents/${encodeURIComponent(id)}`))
  const [editing, setEditing] = useState(false)
  const crumbs = [{ label: 'Knowledge', href: '#/knowledge' }, { label: b.data?.title ?? base, href: link(base) }]
  const d = x.data
  if (!d) return <><PageHeader title={x.error ? 'Document' : <span className="muted">Loading</span>} breadcrumbs={crumbs} /><Async state={x} what="the document" rows={8}>{() => null}</Async></>
  return (
    <>
      <PageHeader title={d.title} breadcrumbs={crumbs} description={<>{d.filename ? `${d.filename}. ` : ''}{num(d.characters)} characters in {plural(d.chunks.length, 'passage')}.{d.tags.length > 0 && ` Tags: ${d.tags.join(', ')}.`}{!d.enabled && ' Switched off, so no search finds it.'}</>} actions={<Button onClick={() => setEditing(true)}>Edit title and tags</Button>} />
      {d.warnings.map((w) => <Notice key={w} tone="warn">{w}</Notice>)}
      <Section title="How it is cut" hint="Each of these is found by itself. The way of cutting is in the settings of the knowledge base.">
        <ol className="kn-list">{d.chunks.map((c, i) => (
          <li key={i}><div className="kn-head"><b>{under(d.title, c.heading) || (c.heading ? d.title : `Passage ${i + 1}`)}</b><span className="small muted">{num(c.text.length)} characters{c.page > 1 ? `, page ${c.page}` : ''}</span></div><PassageText text={[c.lead, c.text].filter(Boolean).join('\n')} /></li>
        ))}</ol>
      </Section>
      {editing && <EditDocument base={base} d={d} onClose={() => setEditing(false)} done={() => { setEditing(false); x.reload() }} />}
    </>
  )
}

function EditDocument({ base, d, onClose, done }: { base: string; d: Doc; onClose: () => void; done: () => void }) {
  const [title, setTitle] = useState(d.title)
  const [tags, setTags] = useState(d.tags.join(', '))
  const { busy, act } = useAct(done)
  return (
    <Dialog as="form" title={`Edit ${d.title}`} size="sm" onClose={onClose} busy={!!busy} onSubmit={() => { if (title.trim()) void act('save', () => PATCH(at(base, `/documents/${encodeURIComponent(d.id)}`), { ...(title.trim() !== d.title ? { title } : {}), tags: tags.split(',').map((t) => t.trim()).filter(Boolean) }), 'Saved.') }}
      footer={<><Button onClick={onClose} disabled={!!busy}>Cancel</Button><Button type="submit" variant="primary" loading={!!busy} disabled={!title.trim()}>Save</Button></>}>
      <Field label="Title" help="Its words count twice in a search."><Input autoFocus value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} /></Field>
      <Field label="Tags" optional help="With commas between them."><Input value={tags} onChange={(e) => setTags(e.target.value)} /></Field>
    </Dialog>
  )
}
