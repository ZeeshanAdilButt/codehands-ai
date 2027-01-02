import { useEffect, useRef, useState } from 'react'
import { DEL, PATCH, POST, go, useGet } from '../api'
import { leastOf, leastText } from '../bench-words'
import { browserShell } from '../browser-shell'
import { ModelSelect, useAskable } from '../KnowledgeModel'
import { Passages, type Answer } from '../Passages'
import { modelLabel } from '../RunWith'
import { CUTS, STATE, WAY, WAYS, at, changedOwnership, detailsFrom, detailsText, reindexLeft, reindexWords, sortWork, tidySettings, wayNames, type Base, type Chunking, type Cut, type Doc, type Full, type Ownership, type Reindexed, type Settings, type Way } from '../knowledge'
import { Async, EmptyState, Section, ago, exact, num, plural, useAct } from '../operate-ui'
import { Button, Chip, DataTable, Dialog, EnabledSwitch, Fact, Facts, Field, Icon, IconButton, Input, Menu, Notice, PageHeader, Select, Tabs, Textarea, confirmDialog, toast } from '../ui'
import { useWorkflowNames } from '../workflow-names'
import { Bench } from './KnowledgeBench'
import { Compare } from './KnowledgeCompare'

export { KnowledgeDocument } from './KnowledgeDocument'

const METHODS: Record<Way, string> = {
  keyword: 'Ranks by the words of the question, and rare words count more (BM25). Best for names, codes and exact terms.',
  fuzzy: 'The same, and a mistyped word counts as the closest word in your documents.',
  meaning: 'Finds passages that say the same in other words (embeddings). Needs a model below.',
  exact: 'The question, or the parts of it between quotation marks, must stand in the passage word for word. Best for clause numbers, product codes and fixed wording.',
  terms: 'The plain share of the words of the question that the passage has. Every word counts the same, so it is a number you can read and set a limit on.',
}
const link = (base: string, doc?: string) => `#/knowledge/${encodeURIComponent(base)}${doc ? `/${encodeURIComponent(doc)}` : ''}`
const ACCEPT = '.pdf,.docx,.xlsx,.md,.txt,.csv,.html,.htm'

export function KnowledgeList() {
  const list = useGet<Base[]>('/v1/knowledge')
  const [adding, setAdding] = useState(false)
  return (
    <>
      <PageHeader title="Knowledge" description="Collections of the documents your workflows and assistants answer from, such as help articles, policies and price lists." actions={<Button variant="primary" onClick={() => setAdding(true)}>Add a collection</Button>} />
      <Async state={list} what="the collections of documents" rows={4}>{() => (
        <Section flush>
          <DataTable<Base> caption="Collections of documents" rows={list.data!} rowKey={(b) => b.name} rowHref={(b) => link(b.name)}
            empty={<EmptyState title="No documents yet">Add a collection, put your documents in it, and a workflow step or an assistant can search them.</EmptyState>}
            columns={[
              { key: 'title', header: 'Collection', primary: true, sort: (b) => b.title, cell: (b) => <>{b.title}{b.api && <> <Chip>open to other products</Chip></>}</> },
              { key: 'whose', header: 'Belongs to', sort: (b) => b.customer ?? '', cell: (b) => (b.customer ? <>The customer {b.customer}</> : <span className="muted">Your own</span>) },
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
    <Dialog as="form" title="Add a collection of documents" size="sm" onClose={onClose} onSubmit={save} busy={busy}
      footer={<><Button onClick={onClose} disabled={busy}>Cancel</Button><Button type="submit" variant="primary" loading={busy} disabled={!title.trim()}>Add it</Button></>}>
      <Field label="Name" help="For example Help center, or Product manuals." error={error}><Input autoFocus value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} /></Field>
    </Dialog>
  )
}

type Tab = 'documents' | 'try' | 'compare' | 'bench' | 'settings' | 'access'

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
  if (!d) return <><PageHeader title={b.error ? 'Collection of documents' : <span className="muted">Loading</span>} breadcrumbs={crumbs} /><Async state={b} what="the collection of documents" rows={8}>{() => null}</Async></>

  /** Some passages at a time, so that a stop half way loses nothing. The lines come first, because they are embedded too. */
  const prepare = async (s: Settings) => {
    for (const [on, path, what] of [[s.context, '/context', 'Writing the lines of context'], [s.embedding, '/vectors', 'Preparing search by meaning']] as const) {
      if (!on) continue
      setSending(what)
      for (let left = 1; left > 0;) {
        const r = await POST<{ left: number; done: number }>(at(name, path))
        left = r.done ? r.left : 0
        if (left) setSending(`${what}, ${plural(left, 'passage')} to go`)
      }
    }
  }
  const prepared = async (s: Settings) => {
    try { await prepare(s) } catch (e) { toast((e as Error).message, true) }
    setSending(undefined)
    b.reload()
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
    try { if (done) await prepare(d.settings) } catch (e) { wrong.push((e as Error).message) }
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
  /** Every document is cut again from its stored text, and the lines and vectors that are missing are made. */
  const again = async () => {
    const models = [d.settings.context && `${modelLabel(d.settings.context)} writes the lines of context`, d.settings.embedding && 'the embedding model makes the vectors'].filter(Boolean)
    if (!(await confirmDialog({ title: 'Index everything again?', body: `All ${plural(d.documents, 'document')} are cut again from their stored text. A passage that comes out the same keeps its line of context and its vector. ${models.length ? `For the others ${models.join(' and ')}, which can cost money.` : 'No model is asked.'}`, confirmLabel: 'Index again' }))) return
    setSending('Indexing again')
    try {
      // one call cuts everything again and has lines and vectors made for a limited time
      const r = await POST<Reindexed>(at(name, '/reindex'))
      if (r.warnings.length) toast(`${reindexWords(r)} ${r.warnings.join(' ')}`, true)
      else {
        // what is left is prepared some passages at a time, without cutting again. The notice above says what still waits after it
        if (reindexLeft(r).left) await prepare(d.settings)
        toast(reindexWords(r, 0))
      }
    } catch (e) { toast((e as Error).message, true) }
    setSending(undefined)
    b.reload()
  }
  const uses = [...new Map(d.usedBy.map((u) => [u.workflow, u])).values()]
  const afterSave = async (x: Base) => { if (x.withoutVector + x.withoutContext > 0) await prepared(x.settings); else b.reload() }
  return (
    <>
      <PageHeader title={d.title} breadcrumbs={crumbs}
        description={<>{plural(d.documents, 'document')} in {plural(d.passages, 'passage')}. {d.customer ? `Belongs to the customer ${d.customer}. ` : ''}{uses.length ? <>Used by {uses.map((u, i) => <span key={u.workflow}>{i > 0 && ', '}<a href={hrefOf(u.workflow)}>{nameOf(u.workflow)}</a></span>)}.</> : <>No workflow step searches it yet. In a workflow, use the step <code>code/search-knowledge</code> with the base <code>{name}</code>, or give it to an <a href="#/assistants">assistant</a>.</>}</>}
        actions={<>
          <Button variant="primary" loading={!!sending} onClick={() => picker.current?.click()}>Add files</Button>
          <Button disabled={!!sending} onClick={() => setWriting(true)}>Write a text</Button>
          <Menu label="More" align="end" triggerClass="btn" trigger={<Icon name="more" size={16} />} items={[{ id: 'again', label: 'Index everything again', icon: 'refresh', onSelect: () => void again() }, { id: 'delete', label: 'Delete this collection', icon: 'trash', danger: true, onSelect: () => void remove() }]} />
        </>} />
      <input ref={picker} type="file" multiple accept={ACCEPT} hidden aria-label="Files to add" onChange={(e) => void upload(e.target.files)} />
      {sending && <Notice><span role="status">{sending}</span></Notice>}
      {!sending && d.withoutVector + d.withoutContext > 0 && <Notice tone="warn" action={<Button size="sm" onClick={() => void prepared(d.settings)}>Prepare them</Button>}>{[d.withoutContext && `${plural(d.withoutContext, 'passage')} without a line of context yet.`, d.withoutVector && `${plural(d.withoutVector, 'passage')} cannot be found by meaning yet.`].filter(Boolean).join(' ')}</Notice>}
      <Tabs<Tab> label="Collection of documents" value={tab} onChange={setTab} tabs={[['documents', 'Documents', d.documents], ['try', 'Try a question'], ['compare', 'Compare ways to search'], ['bench', 'Test bench'], ['settings', 'Settings'], ['access', 'Who may search it']]} />
      <div role="tabpanel" className="col" style={{ gap: 'var(--s5)' }}>
        {tab === 'documents' && <Documents d={d} busy={busy} act={act} />}
        {tab === 'try' && <Try d={d} />}
        {tab === 'compare' && <Compare d={d} />}
        {tab === 'bench' && <Bench d={d} saved={afterSave} />}
        {tab === 'settings' && <SettingsForm key={JSON.stringify(d.settings)} d={d} saved={afterSave} />}
        {tab === 'access' && <AccessForm key={JSON.stringify([d.customer, d.access, d.details, d.api])} d={d} saved={b.reload} />}
      </div>
      {writing && <WriteText base={name} onClose={() => setWriting(false)} done={async () => { setWriting(false); await prepared(d.settings) }} />}
    </>
  )
}

function Documents({ d, busy, act }: { d: Full; busy?: string; act: ReturnType<typeof useAct>['act'] }) {
  const drop = async (x: Doc) => {
    if (await confirmDialog({ title: `Remove ${x.title}?`, body: 'Its passages, its earlier versions and the original file are deleted. To keep it and only stop finding it, switch it off.', confirmLabel: 'Remove', tone: 'danger' })) await act(x.id, () => DEL(at(d.name, `/documents/${encodeURIComponent(x.id)}`)), `${x.title} is removed.`)
  }
  return (
    <Section flush>
      <DataTable<Doc> caption="Documents" rows={d.documentList} rowKey={(x) => x.id} rowHref={(x) => link(d.name, x.id)}
        empty={<EmptyState title="No documents yet">Add PDF, Word, Excel, Markdown, text, CSV or web page files, or write a text.</EmptyState>}
        actions={(x) => <IconButton data-document-delete="" icon="trash" size="sm" label={`Remove ${x.title}`} disabled={!!busy} onClick={() => drop(x)} />}
        columns={[
          { key: 'title', header: 'Document', primary: true, sort: (x) => x.title, cell: (x) => <>{x.title}{x.warnings.length > 0 && <> <Chip tone="w">look at it</Chip></>}</> },
          { key: 'state', header: 'State', sort: (x) => x.status, cell: (x) => (x.status === 'ready' ? <span className="muted" title={STATE.ready[1]}>{STATE.ready[0]}</span> : <span title={STATE[x.status][1]}><Chip tone={x.status === 'off' ? undefined : 'w'}>{STATE[x.status][0]}</Chip></span>) },
          { key: 'id', header: 'Cited as', secondary: true, sort: (x) => x.id, cell: (x) => <span className="muted">{x.id}</span> },
          { key: 'tags', header: 'Tags', secondary: true, cell: (x) => x.tags.join(', ') },
          { key: 'version', header: 'Version', align: 'right', secondary: true, sort: (x) => x.version, cell: (x) => num(x.version) },
          { key: 'n', header: 'Passages', align: 'right', sort: (x) => x.passages, cell: (x) => num(x.passages) },
          { key: 'at', header: 'Changed', sort: (x) => x.updatedAt, cell: (x) => <span className="muted" title={exact(x.updatedAt)}>{ago(x.updatedAt)}</span> },
          { key: 'enabled', header: 'Searchable', cell: (x) => (
            <EnabledSwitch enabled={x.enabled} label={`Include ${x.title} in search`} title={x.enabled ? 'Exclude from search' : 'Include in search'} disabled={!!busy}
              onClick={() => act(x.id, () => PATCH(at(d.name, `/documents/${encodeURIComponent(x.id)}`), { enabled: !x.enabled }), x.enabled ? `${x.title} is not found any more.` : `${x.title} can be found again.`)} />
          ) },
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
  const model = d.settings.search.rerank
  const [sort, setSort] = useState(true)
  const [answer, setAnswer] = useState<Answer>()
  const [busy, setBusy] = useState(false)
  const ask = async () => {
    if (!question.trim() || !methods.length || busy) return
    setBusy(true)
    try { setAnswer(await POST<Answer>(at(d.name, '/search'), { question, settings: { methods, ...(model && !sort ? { rerank: null } : {}) } })) } catch (e) { toast((e as Error).message, true) } finally { setBusy(false) }
  }
  return (
    <>
      <form className="kn-ask" onSubmit={(e) => { e.preventDefault(); void ask() }}>
        <Field label="A question, or a message a customer could send"><Textarea rows={3} value={question} onChange={(e) => setQuestion(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void ask() } }} /></Field>
        <div className="kn-ways" role="group" aria-label="Search by">{WAYS.map((m) => <label key={m} className="check-row"><input type="checkbox" checked={methods.includes(m)} disabled={m === 'meaning' && !d.settings.embedding} onChange={(e) => setMethods(e.target.checked ? [...methods, m] : methods.filter((x) => x !== m))} /><span>{WAY[m]}</span></label>)}{model && <label className="check-row"><input type="checkbox" checked={sort} onChange={(e) => setSort(e.target.checked)} /><span>{d.settings.search.rerankMode === 'pick' ? 'Picked' : 'Sorted again'} by {modelLabel(model)}</span></label>}</div>
        <div><Button type="submit" variant="primary" loading={busy} disabled={!question.trim() || !methods.length}>Search</Button></div>
        {!d.settings.embedding && <p className="small muted">Search by meaning is off. Choose a model for it in Settings.</p>}
        {methods.includes('exact') && <p className="small muted">Exact wording looks for the parts of the question between quotation marks, or for the whole question when nothing is quoted.</p>}
      </form>
      {answer && <Section title={answer.passages.length ? `${plural(answer.passages.length, 'passage')} a workflow would get` : 'A workflow would get nothing'} hint={answer.passages.length ? undefined : 'Then the step says found: false, and a person can take over.'}><Passages answer={answer} base={d.name} /></Section>}
    </>
  )
}

function SettingsForm({ d, saved }: { d: Full; saved: (b: Base) => Promise<void> }) {
  const [s, setS] = useState(d.settings)
  const ask = useAskable()
  const [title, setTitle] = useState(d.title)
  // the lowest match is typed as a percentage. What was saved is kept to the digit until somebody types another
  const savedLeast = leastText(d.settings.search.least)
  const [least, setLeast] = useState(savedLeast)
  const [busy, setBusy] = useState(false)
  const chunk = (c: Partial<Chunking>) => setS({ ...s, chunk: { ...s.chunk, ...c } })
  const search = (x: Partial<Settings['search']>) => setS({ ...s, search: { ...s.search, ...x } })
  const own = s.embedding?.provider === 'compatible'
  const model = !s.embedding ? '' : own ? 'own' : s.embedding.model
  const pick = (v: string) => setS({ ...s, embedding: !v ? null : v === 'own' ? { provider: 'compatible', model: '' } : { provider: 'openai', model: v }, search: { ...s.search, methods: v ? [...new Set([...s.search.methods, 'meaning' as const])] : s.search.methods.filter((m) => m !== 'meaning') } })
  const price = d.embeddings.openai.find((m) => m.model === s.embedding?.model)?.usdPerMTok
  const tokens = d.documentList.reduce((n, x) => n + x.characters, 0) / 4
  const typed = least === savedLeast ? d.settings.search.least ?? null : leastOf(least)
  const next = tidySettings({ ...s, search: { ...s.search, least: typed ?? null } })
  const dirty = JSON.stringify(next) !== JSON.stringify(tidySettings(d.settings)) || title !== d.title
  const wrong = !s.search.methods.length ? 'Choose at least one way to search.' : own && !s.embedding!.model.trim() ? 'Write the name of the embedding model.' : s.chunk.overlap > s.chunk.size / 2 ? 'A passage can repeat at most half of its size.' : typed === undefined ? 'The lowest match is a percentage from 0 to 100, or empty.' : undefined
  const save = async () => {
    setBusy(true)
    try { const b = await PATCH<Base>(at(d.name), { title, settings: next }); toast('Saved. The next search uses it.'); await saved(b) } catch (e) { toast((e as Error).message, true); setBusy(false) }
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
            {WAYS.map((m) => <label key={m} className="check-row"><input type="checkbox" checked={s.search.methods.includes(m)} disabled={m === 'meaning' && !s.embedding} onChange={(e) => search({ methods: e.target.checked ? [...s.search.methods, m] : s.search.methods.filter((x) => x !== m) })} /><span>{WAY[m]}<br /><span className="small muted">{METHODS[m]}</span></span></label>)}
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
            <Field label="A passage has to fit" help={least.trim() ? 'Not used while a lowest match is set below.' : 'When nothing fits, the step says so and a person can take over.'}><Select value={s.search.strictness} disabled={!!least.trim()} onChange={(e) => search({ strictness: e.target.value as Settings['search']['strictness'] })}><option value="loose">A little</option><option value="normal">Well</option><option value="strict">Very well</option></Select></Field>
            <Field label="Lowest match that counts, in %" optional help={least.trim() ? 'It takes the place of the level above for every way of searching: for words the share of the question that is covered, for exact wording the share of the quoted parts that were found, for meaning how close the passage is.' : 'Empty: the level above decides. A number from 0 to 100 takes its place, so you can set the limit yourself.'}><Input inputMode="decimal" value={least} onChange={(e) => setLeast(e.target.value)} /></Field>
            <div className="kn-two">
              <Field label="Passages at most"><Input type="number" min={1} max={20} value={s.search.take} onChange={(e) => search({ take: Number(e.target.value) })} /></Field>
              <Field label="From one document"><Input type="number" min={1} max={20} value={s.search.perDocument} onChange={(e) => search({ perDocument: Number(e.target.value) })} /></Field>
            </div>
          </div>
        </Fact>
        <Fact title="Sort again with a model" hint="Off unless you choose one">
          <div className="kn-set">
            <Field label="Model that sorts" help={s.search.rerank ? `It reads the question and the best passages at every search, puts the most helpful first, and can say that none of them answers. One more call each time, ${ask.price(s.search.rerank, sortWork(d.documentList))} at most.` : 'The search alone decides the order. Compare ways to search tells if a model could help.'}>
              <ModelSelect value={s.search.rerank ?? ''} names={ask.names} none="None" onChange={(v) => search({ rerank: v || null })} />
            </Field>
            {s.search.rerank && <Field label="What the model does" help={(s.search.rerankMode ?? 'sort') === 'pick' ? 'Only the passages the model names are handed over, in its order, and the ones it left out are dropped. Fewer passages, and more trust in the model.' : 'The passages the model names come first, and the ones it left out follow in the order of the search.'}>
              <Select value={s.search.rerankMode ?? 'sort'} onChange={(e) => search({ rerankMode: e.target.value as 'sort' | 'pick' })}><option value="sort">Sort: the best first, the others follow</option><option value="pick">Pick: keep only the passages it names</option></Select>
            </Field>}
          </div>
        </Fact>
        <Fact title="A line of context" hint="Off unless you choose a model">
          <div className="kn-set">
            <Field label="Model that writes it" help={s.context ? `For each passage it writes a sentence that says where it belongs. Only the search reads it: no answer shows or cites it. Your documents are sent to it, now and when one is added or changed. All of them: ${plural(d.contextWork.calls, 'call')}, ${ask.price(s.context, d.contextWork)}.` : 'Helps when a passage leaves out what it is about, such as "the fee is 5" without saying which fee.'}>
              <ModelSelect value={s.context ?? ''} names={ask.names} none="None" onChange={(v) => setS({ ...s, context: v || null })} />
            </Field>
          </div>
        </Fact>
      </Facts>
      <div className="row" style={{ marginTop: 'var(--s4)' }}><Button type="submit" variant="primary" loading={busy} disabled={!dirty || !!wrong}>Save</Button>{wrong && <span className="small" style={{ color: 'var(--bad)' }}>{wrong}</span>}</div>
      <p className="small muted" style={{ marginTop: 'var(--s3)' }}>Exact wording, share of words, the lowest match and a model that picks are checked by our tests. A model that sorts or picks was tried only with stand-in models: try yours on the test bench with your own questions.</p>
    </form>
  )
}

/** Whose a collection is, which workflows and people may reach it, whether other products may, and its details. */
function AccessForm({ d, saved }: { d: Full; saved: () => void }) {
  const customers = useGet<{ customers: { id: string; name: string; active: boolean }[] }>('/v1/customers')
  const workflows = useGet<{ name: string }[]>('/v1/workflows')
  const { nameOf } = useWorkflowNames()
  const [customer, setCustomer] = useState(d.customer ?? '')
  const [limited, setLimited] = useState(d.access.workflows !== null)
  const [list, setList] = useState<string[]>(d.access.workflows ?? [])
  const [readers, setReaders] = useState(d.access.readers)
  const [api, setApi] = useState(d.api)
  const [details, setDetails] = useState(detailsText(d.details))
  const [busy, setBusy] = useState(false)
  // details that nobody touched are not read back and not sent: one that was set another way can have a colon in its name
  const untouched = details === detailsText(d.details)
  const read: ReturnType<typeof detailsFrom> = untouched ? { details: d.details } : detailsFrom(details)
  const was: Ownership = { customer: d.customer, access: d.access, details: d.details, api: d.api }
  const now: Ownership = { customer: customer || null, access: { workflows: limited ? list : null, readers }, details: read.details, api }
  const change = changedOwnership(was, now)
  const dirty = Object.keys(change).length > 0
  const known = customers.data?.customers ?? []
  const names = [...new Set([...(workflows.data ?? []).map((w) => w.name), ...list])].sort()
  const searching = [...new Set(d.usedBy.map((u) => u.workflow))]
  const shutOut = limited ? searching.filter((w) => !list.includes(w)) : []
  const save = async () => {
    setBusy(true)
    try { await PATCH(at(d.name), change); toast('Saved. The next run is checked against it.'); saved() } catch (e) { toast((e as Error).message, true) } finally { setBusy(false) }
  }
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (dirty && !read.wrong) void save() }}>
      <Facts>
        <Fact title="Whose it is" hint="Yours, or one customer's">
          <div className="kn-set">
            <Field label="Belongs to" help={customer ? 'Only a run for this customer may search it. Which customer a run is for is what the platform recognised when the run started, never something the message says. An assistant reads it through "the customer\'s own collections".' : 'It is your own: runs for every customer, and runs for none, may search it.'}>
              <Select value={customer} onChange={(e) => setCustomer(e.target.value)}>
                <option value="">You, for every customer</option>
                {known.filter((c) => c.active || c.id === customer).map((c) => <option key={c.id} value={c.id}>The customer {c.name}</option>)}
                {customer && !known.some((c) => c.id === customer) && <option value={customer}>The customer {customer} (not on the Customers page)</option>}
              </Select>
            </Field>
            {customer && searching.length > 0 && <Notice tone="warn">{searching.map(nameOf).join(', ')} {searching.length === 1 ? 'searches' : 'search'} it today. A run of {searching.length === 1 ? 'it' : 'them'} for another customer, or for none, will fail at that step.</Notice>}
          </div>
        </Fact>
        <Fact title="Which workflows may search it" hint="Checked where a run reads, in code">
          <div className="kn-set">
            <div className="kn-checks" role="radiogroup" aria-label="Which workflows may search it">
              <label className="check-row"><input type="radio" name="kn-workflows" checked={!limited} onChange={() => setLimited(false)} /><span>Every workflow of this workspace</span></label>
              <label className="check-row"><input type="radio" name="kn-workflows" checked={limited} onChange={() => setLimited(true)} /><span>Only the ones chosen here<br /><span className="small muted">A run of another workflow fails at the step that searches, with a message that says why, and gets no passage. The workflow of an assistant is called assistant- and its name.</span></span></label>
            </div>
            {limited && (names.length ? (
              <div className="kn-checks" role="group" aria-label="Workflows that may search it" style={{ paddingLeft: 'var(--s5)' }}>
                {names.map((w) => <label key={w} className="check-row"><input type="checkbox" checked={list.includes(w)} onChange={(e) => setList(e.target.checked ? [...list, w] : list.filter((x) => x !== w))} /><span>{nameOf(w)}{nameOf(w) !== w && <span className="small muted"> {w}</span>}</span></label>)}
              </div>
            ) : <p className="small muted">No workflow is deployed yet.</p>)}
            {limited && !list.length && <p className="small" style={{ color: 'var(--warn)' }}>None is chosen, so no workflow may search it.</p>}
            {shutOut.length > 0 && <Notice tone="warn">{shutOut.map(nameOf).join(', ')} {shutOut.length === 1 ? 'searches' : 'search'} it today and {shutOut.length === 1 ? 'is' : 'are'} not chosen: {shutOut.length === 1 ? 'its' : 'their'} runs will fail at that step.</Notice>}
          </div>
        </Fact>
        <Fact title="Who may open it here" hint="On these pages of the console">
          <div className="kn-set">
            <Field label="People" help="With the roles of today everybody who may open this page may also build, so this setting refuses nobody yet. It is kept for a role that reads and does not build.">
              <Select value={readers} onChange={(e) => setReaders(e.target.value as 'everyone' | 'builders')}><option value="everyone">Everyone who may open the console of this workspace</option><option value="builders">Only people who may build</option></Select>
            </Field>
          </div>
        </Fact>
        <Fact title="Other products" hint="Your shop, portal or help widget">
          <div className="kn-set">
            <label className="check-row"><input type="checkbox" checked={api} onChange={(e) => setApi(e.target.checked)} /><span>Other products may reach this collection<br /><span className="small muted">{api ? 'A product with an API key may read, search and, with a scope to write, change it, as far as its key allows.' : 'Off: to another product this collection does not exist.'} Only the routes for other products look at this switch. Keys are made under <a href="#/api-keys">API keys</a>.</span></span></label>
          </div>
        </Fact>
        <Fact title="Details" hint="Short facts, kept and given back">
          <div className="kn-set">
            <Field label="Details of the collection" optional error={read.wrong} help="One on each line, a name, a colon and a text. For example owner: the support team. They are not searched and not handed to a workflow.">
              <Textarea rows={4} value={details} onChange={(e) => setDetails(e.target.value)} />
            </Field>
          </div>
        </Fact>
      </Facts>
      <div className="row" style={{ marginTop: 'var(--s4)' }}><Button type="submit" variant="primary" loading={busy} disabled={!dirty || !!read.wrong}>Save</Button></div>
      <p className="small muted" style={{ marginTop: 'var(--s3)' }}>The customer you choose is kept as it is and not checked against the list of customers. The list of collections still shows the title of this one to everybody who may open Knowledge.</p>
    </form>
  )
}
