import { useState } from 'react'
import { PATCH, POST, useGet } from '../api'
import { PassageText, under } from '../Passages'
import { STATE, at, detailsFrom, detailsText, reindexWords, type Base, type Doc, type DocVersion, type Reindexed } from '../knowledge'
import { Async, Section, ago, exact, num, plural, useAct } from '../operate-ui'
import { Button, Chip, Dialog, Field, Input, Notice, PageHeader, Textarea, confirmDialog, toast } from '../ui'
import '../customers.css'

const link = (base: string) => `#/knowledge/${encodeURIComponent(base)}`
const docAt = (base: string, id: string, rest = '') => at(base, `/documents/${encodeURIComponent(id)}${rest}`)

export function KnowledgeDocument({ base, id }: { base: string; id: string }) {
  const b = useGet<Base>(at(base))
  const x = useGet<Doc & { text: string; chunks: { text: string; heading: string; lead: string; page: number; context?: string }[] }>(docAt(base, id))
  const versions = useGet<DocVersion[]>(docAt(base, id, '/versions'))
  const [editing, setEditing] = useState(false)
  const [reading, setReading] = useState<DocVersion>()
  const [busy, setBusy] = useState<string>()
  const crumbs = [{ label: 'Knowledge', href: '#/knowledge' }, { label: b.data?.title ?? base, href: link(base) }]
  const d = x.data
  if (!d) return <><PageHeader title={x.error ? 'Document' : <span className="muted">Loading</span>} breadcrumbs={crumbs} /><Async state={x} what="the document" rows={8}>{() => null}</Async></>
  const reload = () => { x.reload(); versions.reload() }
  const models = b.data ? [b.data.settings.context && 'the model that writes the lines of context', b.data.settings.embedding && 'the embedding model'].filter(Boolean) : []

  const again = async () => {
    if (!(await confirmDialog({ title: `Index ${d.title} again?`, body: `It is cut again from its stored text. A passage that comes out the same keeps what it has. ${models.length ? `For the others ${models.join(' and ')} ${models.length === 1 ? 'is' : 'are'} asked, which can cost money.` : 'No model is asked.'}`, confirmLabel: 'Index it again' }))) return
    setBusy('Indexing it again')
    try {
      // one call cuts it again and has its lines and vectors made for a limited time. What still waits is said, and the button stays
      const r = await POST<Reindexed>(at(base, '/reindex'), { document: id })
      toast(r.warnings.length ? `${reindexWords(r)} ${r.warnings.join(' ')}` : reindexWords(r), r.warnings.length > 0)
    } catch (e) { toast((e as Error).message, true) }
    setBusy(undefined)
    reload()
  }
  const restore = async (v: DocVersion) => {
    if (!(await confirmDialog({ title: `Bring back version ${v.version}?`, body: `Its text becomes the content that is searched, as version ${d.version + 1}. The content in use now is kept as version ${d.version}. Only the text of an earlier version is kept, not the file that was sent.${models.length ? ' Its passages are cut anew, so they wait for a line of context or a vector until you index it again.' : ''}`, confirmLabel: 'Bring it back' }))) return
    setBusy(`Bringing back version ${v.version}`)
    try {
      const now = await POST<Doc>(docAt(base, id, `/versions/${v.version}/restore`))
      toast(now.version === d.version ? `Version ${v.version} has the same content as the one in use, so nothing was changed.` : `Version ${v.version} is in use again, as version ${now.version}.`)
    } catch (e) { toast((e as Error).message, true) }
    setBusy(undefined)
    reload()
  }
  const details = Object.entries(d.details)
  const waits = d.status === 'needs-context' || d.status === 'needs-vectors'
  return (
    <>
      <PageHeader title={d.title} breadcrumbs={crumbs}
        description={<>{d.filename ? `${d.filename}. ` : ''}{num(d.characters)} characters in {plural(d.chunks.length, 'passage')}. Version {d.version}.{d.tags.length > 0 && ` Tags: ${d.tags.join(', ')}.`} {STATE[d.status][1]}</>}
        actions={<><Button loading={!!busy} onClick={() => void again()}>Index again</Button><Button disabled={!!busy} onClick={() => setEditing(true)}>Edit title, tags and details</Button></>} />
      {busy && <Notice><span role="status">{busy}</span></Notice>}
      {!busy && waits && <Notice tone="warn" action={<Button size="sm" onClick={() => void again()}>Index again</Button>}>{STATE[d.status][1]}</Notice>}
      {d.warnings.map((w) => <Notice key={w} tone="warn">{w}</Notice>)}
      <Section title="Details" hint="Short facts you give it, such as its owner or the date it is valid from. They are kept and given back, and not searched. One is shown to customers: a detail called url that holds a web address becomes the link of a source in an answer. Put no internal address there.">
        {details.length ? <dl className="kn-details">{details.map(([k, v]) => <div key={k} style={{ display: 'contents' }}><dt>{k}</dt><dd>{v}</dd></div>)}</dl> : <p className="muted small">No details yet.</p>}
      </Section>
      <Section title="Versions" hint="Each time other content is sent under the same id, the content before it is kept, the last 20 of them. Bringing one back makes a new version, so nothing is lost by it.">
        <Async state={versions} what="the versions" rows={2}>{() => (
          <div className="cu-rows kn-versions">{versions.data!.map((v) => (
            <div key={v.version}>
              <span className="what"><b>Version {v.version}{v.current && <> <Chip tone="g">in use</Chip></>}</b><span className="small muted" title={exact(v.addedAt)}>{v.title}{v.filename ? `, ${v.filename}` : ''}, {num(v.characters)} characters, {v.addedBy ? `added by ${v.addedBy} ` : 'added '}{ago(v.addedAt)}</span></span>
              <span className="row"><Button size="sm" variant="quiet" aria-label={`Read version ${v.version}`} onClick={() => setReading(v)}>Read</Button>{!v.current && <Button size="sm" disabled={!!busy} aria-label={`Bring back version ${v.version}`} onClick={() => void restore(v)}>Bring back</Button>}</span>
            </div>
          ))}</div>
        )}</Async>
      </Section>
      <Section title="How it is cut" hint="Each of these is found by itself. The way of cutting is in the settings of the collection.">
        <ol className="kn-list">{d.chunks.map((c, i) => (
          <li key={i}><div className="kn-head"><b>{under(d.title, c.heading) || (c.heading ? d.title : `Passage ${i + 1}`)}</b><span className="small muted">{num(c.text.length)} characters{c.page > 1 ? `, page ${c.page}` : ''}</span></div><PassageText text={[c.lead, c.text].filter(Boolean).join('\n')} />{c.context && <span className="small muted">Added by a model, only to find it: {c.context}</span>}</li>
        ))}</ol>
      </Section>
      {editing && <EditDocument base={base} d={d} onClose={() => setEditing(false)} done={() => { setEditing(false); reload() }} />}
      {reading && <ReadVersion base={base} id={id} v={reading} onClose={() => setReading(undefined)} />}
    </>
  )
}

/** The text of one version, as it was read from the file that was sent then. */
function ReadVersion({ base, id, v, onClose }: { base: string; id: string; v: DocVersion; onClose: () => void }) {
  const t = useGet<DocVersion & { text: string }>(docAt(base, id, `/versions/${v.version}`))
  return (
    <Dialog title={`Version ${v.version} of ${v.title}`} description={v.current ? 'The content in use.' : 'An earlier content. No search finds it.'} size="lg" onClose={onClose} footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
      <Async state={t} what="this version" rows={6}>{() => <pre className="kn-old" tabIndex={0} aria-label={`Text of version ${v.version}`}>{t.data!.text}</pre>}</Async>
    </Dialog>
  )
}

function EditDocument({ base, d, onClose, done }: { base: string; d: Doc; onClose: () => void; done: () => void }) {
  const [title, setTitle] = useState(d.title)
  const [tags, setTags] = useState(d.tags.join(', '))
  const [details, setDetails] = useState(detailsText(d.details))
  const { busy, act } = useAct(done)
  // details that nobody touched are not read back and not sent: one that was set another way can have a colon in its name
  const untouched = details === detailsText(d.details)
  const read: ReturnType<typeof detailsFrom> = untouched ? { details: d.details } : detailsFrom(details)
  const save = () => {
    if (!title.trim() || read.wrong) return
    // the details are sent whole when they were changed, because the server takes them as they come
    void act('save', () => PATCH(docAt(base, d.id), { ...(title.trim() !== d.title ? { title } : {}), tags: tags.split(',').map((t) => t.trim()).filter(Boolean), ...(!untouched && JSON.stringify(read.details) !== JSON.stringify(d.details) ? { details: read.details } : {}) }), 'Saved.')
  }
  return (
    <Dialog as="form" title={`Edit ${d.title}`} onClose={onClose} busy={!!busy} onSubmit={save}
      footer={<><Button onClick={onClose} disabled={!!busy}>Cancel</Button><Button type="submit" variant="primary" loading={!!busy} disabled={!title.trim() || !!read.wrong}>Save</Button></>}>
      <Field label="Title" help="Its words count twice in a search."><Input autoFocus value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} /></Field>
      <Field label="Tags" optional help="With commas between them."><Input value={tags} onChange={(e) => setTags(e.target.value)} /></Field>
      <Field label="Details" optional error={read.wrong} help="One on each line, a name, a colon and a text. For example owner: the support team, or valid from: 2027-01-01."><Textarea rows={4} value={details} onChange={(e) => setDetails(e.target.value)} /></Field>
    </Dialog>
  )
}
