import { useEffect, useState } from 'react'
import { DEL, PATCH, POST, go, useGet } from '../api'
import { CONVERSATION, SHOW_ADMIN, SHOW_CUSTOMER, STAND_IN, assistantAt, cannotName, changedSettings, listOf, ownWorkflow, readsWords, textOf, toolItems, wrongIn, type Assistant, type AssistantSettings, type Conversation, type Handover, type SourceDetail, type ToolList } from '../assistants'
import { ModelSelect, useAskable } from '../KnowledgeModel'
import type { Base } from '../knowledge'
import { Async, EmptyState, Section, ago, exact, num, useAct } from '../operate-ui'
import { Button, Chip, DataTable, Dialog, Fact, Facts, Field, Icon, Input, Menu, Notice, PageHeader, Select, Tabs, Textarea, confirmDialog, toast } from '../ui'
import { useWorkflowNames } from '../workflow-names'
import { TestChat } from './AssistantChat'
import '../assistants.css'

const link = (name: string) => `#/assistants/${encodeURIComponent(name)}`

export function AssistantList() {
  const list = useGet<{ assistants: Assistant[] }>('/v1/assistants')
  const [adding, setAdding] = useState(false)
  return (
    <>
      <PageHeader title="Assistants" description="A chat that answers your customers from the collections of documents, the tables and the tools you give it, and passes the conversation to a person when your rules say so." actions={<Button variant="primary" onClick={() => setAdding(true)}>Add an assistant</Button>} />
      <Notice>{STAND_IN}</Notice>
      <Async state={list} what="the assistants" rows={4}>{() => (
        <Section flush>
          <DataTable<Assistant> caption="Assistants" rows={list.data!.assistants} rowKey={(a) => a.name} rowHref={(a) => link(a.name)}
            empty={<EmptyState title="No assistant yet">Add one, say which collections of documents it may read, and try it in its test chat.</EmptyState>}
            columns={[
              { key: 'title', header: 'Assistant', primary: true, sort: (a) => a.title, cell: (a) => <>{a.title}{a.settings.api && <> <Chip>open to other products</Chip></>}</> },
              { key: 'reads', header: 'May read', secondary: true, cell: (a) => readsWords(a.settings) },
              { key: 'shows', header: 'A customer sees', secondary: true, cell: (a) => SHOW_CUSTOMER[a.settings.show.customer][0] },
              { key: 'at', header: 'Changed', sort: (a) => a.updatedAt, cell: (a) => <span className="muted" title={exact(a.updatedAt)}>{ago(a.updatedAt)}</span> },
            ]} />
        </Section>
      )}</Async>
      {adding && <AddAssistant onClose={() => setAdding(false)} />}
    </>
  )
}

/** A list of things to tick, each with a sentence. One that cannot be chosen says why and can only be taken out. */
function Checks({ label, items, value, onChange, empty }: { label: string; items: { value: string; label: string; note?: string; blocked?: string }[]; value: string[]; onChange: (v: string[]) => void; empty: string }) {
  // a name that is saved and no longer listed is shown, so that it can be taken out
  const all = [...items, ...value.filter((v) => !items.some((i) => i.value === v)).map((v) => ({ value: v, label: v, note: 'Not found in this workspace any more.', blocked: undefined }))]
  if (!all.length) return <p className="small muted">{empty}</p>
  return (
    <div className="as-checks" role="group" aria-label={label}>
      {all.map((i) => (
        <label key={i.value} className="check-row">
          <input type="checkbox" checked={value.includes(i.value)} disabled={!!i.blocked && !value.includes(i.value)} onChange={(e) => onChange(e.target.checked ? [...value, i.value] : value.filter((x) => x !== i.value))} />
          <span>{i.label}{(i.blocked || i.note) && <><br /><span className="small muted">{i.blocked ?? i.note}</span></>}</span>
        </label>
      ))}
    </div>
  )
}

const collectionItems = (bases: Base[] | undefined, workflow?: string) => (bases ?? []).map((b) => ({ value: b.name, label: b.title, note: `${num(b.documents)} ${b.documents === 1 ? 'document' : 'documents'}`, blocked: cannotName(b, workflow) }))

function AddAssistant({ onClose }: { onClose: () => void }) {
  const bases = useGet<Base[]>('/v1/knowledge')
  const [title, setTitle] = useState('')
  const [knowledge, setKnowledge] = useState<string[]>([])
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const save = async () => {
    if (!title.trim() || busy) return
    setBusy(true)
    try { go(link((await POST<Assistant>('/v1/assistants', { title, settings: { knowledge } })).name).slice(1)) } catch (e) { setError((e as Error).message); setBusy(false) }
  }
  return (
    <Dialog as="form" title="Add an assistant" description="It gets a workflow of its own, which is deployed as live at once. Nobody outside can reach it until you open it to other products." onClose={onClose} onSubmit={save} busy={busy}
      footer={<><Button onClick={onClose} disabled={busy}>Cancel</Button><Button type="submit" variant="primary" loading={busy} disabled={!title.trim()}>Add it</Button></>}>
      <Field label="Name" help="For example Help desk, or Order questions." error={error}><Input autoFocus value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} /></Field>
      <div className="col" style={{ gap: 'var(--s2)' }}>
        <span className="field-label">Collections of documents it may read</span>
        <Checks label="Collections of documents it may read" items={collectionItems(bases.data)} value={knowledge} onChange={setKnowledge} empty="There is no collection yet. You can add one under Knowledge and choose it later." />
      </div>
    </Dialog>
  )
}

type Tab = 'chat' | 'settings' | 'conversations'

export function AssistantPage({ name }: { name: string }) {
  const a = useGet<Assistant>(assistantAt(name))
  const [tab, setTab] = useState<Tab>('chat')
  const [conversation, setConversation] = useState<string>()
  const { act } = useAct()
  const crumbs = [{ label: 'Assistants', href: '#/assistants' }]
  const d = a.data
  if (!d) return <><PageHeader title={a.error ? 'Assistant' : <span className="muted">Loading</span>} breadcrumbs={crumbs} /><Async state={a} what="the assistant" rows={8}>{() => null}</Async></>
  const remove = async () => {
    const ok = await confirmDialog({ title: `Delete ${d.title}?`, body: 'Its conversations and their turns are deleted, and this cannot be undone. The runs of those turns stay in Runs, and its workflow stays deployed.', confirmLabel: 'Delete', tone: 'danger' })
    if (ok && (await act('delete', () => DEL(assistantAt(name)), `${d.title} is deleted.`))) go('/assistants')
  }
  return (
    <>
      <PageHeader title={d.title} breadcrumbs={crumbs} description={<>May read: {readsWords(d.settings).toLowerCase()}. A customer sees: {SHOW_CUSTOMER[d.settings.show.customer][0].toLowerCase()}. {d.settings.api ? 'Open to other products.' : 'Not open to other products.'}</>}
        actions={<Menu label="More" align="end" triggerClass="btn" trigger={<Icon name="more" size={16} />} items={[{ id: 'delete', label: 'Delete this assistant', icon: 'trash', danger: true, onSelect: () => void remove() }]} />} />
      <Tabs<Tab> label="Assistant" value={tab} onChange={setTab} tabs={[['chat', 'Test chat'], ['settings', 'Settings'], ['conversations', 'Conversations']]} />
      <div role="tabpanel" className="col" style={{ gap: 'var(--s5)' }}>
        {tab === 'chat' && <TestChat a={d} conversation={conversation} onConversation={setConversation} />}
        {tab === 'settings' && <SettingsForm key={d.revision} d={d} saved={a.reload} />}
        {tab === 'conversations' && <Conversations name={name} open={(id) => { setConversation(id); setTab('chat') }} />}
      </div>
    </>
  )
}

function SettingsForm({ d, saved }: { d: Assistant; saved: () => void }) {
  const bases = useGet<Base[]>('/v1/knowledge')
  const data = useGet<{ systems: { name: string | null; tables: { name: string }[] }[] }>('/v1/data')
  const ask = useAskable()
  const { nameOf, hrefOf } = useWorkflowNames()
  const [s, setS] = useState<AssistantSettings>(d.settings)
  const [title, setTitle] = useState(d.title)
  // lists a person types are kept as typed until they are saved, so a comma does not jump away under the cursor
  const toolList = useGet<ToolList>('/v1/assistants/tools')
  const [toolName, setToolName] = useState('')
  const [topics, setTopics] = useState(textOf(d.settings.handover.topics))
  const [busy, setBusy] = useState<string>()
  const set = (x: Partial<AssistantSettings>) => setS((now) => ({ ...now, ...x }))
  const hand = (x: Partial<Handover>) => setS((now) => ({ ...now, handover: { ...now.handover, ...x } }))
  const addTool = () => { set({ tools: listOf([...s.tools, toolName].join(',')) }); setToolName('') }
  const next: AssistantSettings = { ...s, handover: { ...s.handover, topics: listOf(topics) } }
  const change = changedSettings(d.settings, next)
  const dirty = Object.keys(change).length > 0 || title.trim() !== d.title
  const wrong = !title.trim() ? 'Give the assistant a name.' : wrongIn(next)
  const own = d.workflow === ownWorkflow(d.name)
  const tables = (data.data?.systems.find((x) => x.name === null)?.tables ?? []).map((t) => ({ value: t.name, label: t.name }))
  useEffect(() => setBusy(undefined), [d])
  const save = async () => {
    setBusy('save')
    try {
      await PATCH(assistantAt(d.name), { ...(title.trim() !== d.title ? { title } : {}), ...(Object.keys(change).length ? { settings: change } : {}) })
      toast('Saved. The next message uses it.')
      saved()
    } catch (e) { toast((e as Error).message, true); setBusy(undefined) }
  }
  const deployAgain = async () => {
    if (!(await confirmDialog({ title: 'Deploy its own workflow again?', body: `The workflow ${ownWorkflow(d.name)} is deployed as live again. That is how it takes up a prompt text that was changed since.${own ? '' : ` The assistant then uses it in place of ${nameOf(d.workflow)}.`}`, confirmLabel: 'Deploy it' }))) return
    setBusy('deploy')
    try { await PATCH(assistantAt(d.name), { workflow: null }); toast('Deployed.'); saved() } catch (e) { toast((e as Error).message, true); setBusy(undefined) }
  }
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (dirty && !wrong) void save() }}>
      <Facts>
        <Fact title="Name"><div className="kn-set"><Input aria-label="Name" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} /></div></Fact>
        <Fact title="What it may read" hint="Checked in code on every call, whatever the model asks for">
          <div className="kn-set">
            <div className="col" style={{ gap: 'var(--s2)' }}>
              <span className="field-label">Collections of documents</span>
              <Checks label="Collections of documents" items={collectionItems(bases.data, d.workflow)} value={s.knowledge} onChange={(knowledge) => set({ knowledge })} empty="There is no collection yet. Add one under Knowledge." />
            </div>
            <label className="check-row"><input type="checkbox" checked={s.customerKnowledge} onChange={(e) => set({ customerKnowledge: e.target.checked })} /><span>The customer's own collections<br /><span className="small muted">Also reads the collections that belong to the customer of the conversation. Which customer that is comes from the platform, never from the message.</span></span></label>
            <div className="col" style={{ gap: 'var(--s2)' }}>
              <span className="field-label">Tables</span>
              <Checks label="Tables" items={tables} value={s.tables} onChange={(t) => set({ tables: t })} empty="This workspace has no tables of its own. They are made under Data." />
              <span className="field-help">It looks rows up in these. It writes to them only when a table tool that writes is ticked under Other tools.</span>
            </div>
            <div className="col" style={{ gap: 'var(--s2)' }}>
              <span className="field-label">Other tools</span>
              <Checks label="Other tools" items={toolItems(toolList.data, s.tools)} value={s.tools} onChange={(t) => set({ tools: t })} empty={toolList.error ? `The list of tools could not be read: ${toolList.error}` : 'Loading the list of tools.'} />
              <span className="field-help">It may call the ticked ones. A tool that writes is called only when it is ticked here.</span>
              {!!toolList.data?.unlisted.length && (
                <>
                  <div className="row"><Input aria-label="A tool of a connection, by name" value={toolName} onChange={(e) => setToolName(e.target.value)} /><Button onClick={addTool} disabled={!toolName.trim()}>Add</Button></div>
                  <span className="field-help">The tools of these connections are not listed here: {toolList.data.unlisted.join(', ')}. To give it one, write its name as mcp.connection.tool and add it.</span>
                </>
              )}
            </div>
          </div>
        </Fact>
        <Fact title="How it answers" hint="Its words, its model and how far it may go">
          <div className="kn-set">
            <Field label="Instructions" help="What it is for and how it speaks. Put into the prompt as you write it."><Textarea rows={5} value={s.instructions} onChange={(e) => set({ instructions: e.target.value })} /></Field>
            <Field label="Model" help={s.model ? 'This model answers every turn.' : 'The model this workspace runs with answers. Where none is set, the stand-in gives practice answers that say so.'}>
              <ModelSelect value={s.model} names={ask.names} none="The model of the workspace" onChange={(model) => set({ model })} />
            </Field>
            <label className="check-row"><input type="checkbox" checked={s.grounded} onChange={(e) => set({ grounded: e.target.checked })} /><span>Only from what it found<br /><span className="small muted">{s.grounded ? 'With nothing found it says the sentence below, and nothing of its own.' : 'Off: where the sources say nothing, the model may answer from what it knows. That can be wrong.'}</span></span></label>
            <Field label="What it says when nothing was found"><Textarea rows={2} value={s.nothingFound} onChange={(e) => set({ nothingFound: e.target.value })} /></Field>
            <Field label="A follow-up question" help={s.followUps === 'rewrite' ? 'A message such as "and for a loan?" is first made into a full question by one more model call, and that question is searched.' : 'The message is searched as it was typed. No extra model call, and a short follow-up finds less.'}>
              <Select value={s.followUps} onChange={(e) => set({ followUps: e.target.value as AssistantSettings['followUps'] })}><option value="rewrite">Make it a full question first</option><option value="as-is">Search it as typed</option></Select>
            </Field>
            <div className="kn-two">
              <Field label="Earlier turns it sees"><Input type="number" min={0} max={50} value={s.history} onChange={(e) => set({ history: Number(e.target.value) })} /></Field>
              <Field label="Model steps for one turn"><Input type="number" min={1} max={12} value={s.maxSteps} onChange={(e) => set({ maxSteps: Number(e.target.value) })} /></Field>
            </div>
          </div>
        </Fact>
        <Fact title="What a customer sees" hint="Decided on the server, where the answer leaves it">
          <div className="kn-set">
            <Field label="Of the sources" help={SHOW_CUSTOMER[s.show.customer][1]}>
              <Select value={s.show.customer} onChange={(e) => set({ show: { ...s.show, customer: e.target.value as SourceDetail } })}>{Object.entries(SHOW_CUSTOMER).map(([k, [label]]) => <option key={k} value={k}>{label}</option>)}</Select>
            </Field>
            <p className="small muted">A customer never gets the match of a passage, which search found it, the steps, the cost, the id of the run, the ids of documents, the question that was searched or why a person was asked. The test chat shows both sides of a turn.</p>
          </div>
        </Fact>
        <Fact title="What you see" hint="The client's own people, on this page">
          <div className="kn-set">
            <Field label="Of the sources and steps" help={SHOW_ADMIN[s.show.admin][1]}>
              <Select value={s.show.admin} onChange={(e) => set({ show: { ...s.show, admin: e.target.value as 'none' | 'full' } })}>{Object.entries(SHOW_ADMIN).map(([k, [label]]) => <option key={k} value={k}>{label}</option>)}</Select>
            </Field>
          </div>
        </Fact>
        <Fact title="When a person takes over" hint="Code applies these rules. It uses the message and what the model reports about its own answer">
          <div className="kn-set">
            <label className="check-row"><input type="checkbox" checked={s.handover.whenAsked} onChange={(e) => hand({ whenAsked: e.target.checked })} /><span>When the customer asks for a person<br /><span className="small muted">The phrases it knows are plain English only.</span></span></label>
            <Field label="After answers in a row that found nothing" help="0 means never."><Input type="number" min={0} value={s.handover.afterMisses} onChange={(e) => hand({ afterMisses: Number(e.target.value) })} /></Field>
            <Field label="Topics that go to a person" optional help="Plain words with commas between them, for example a complaint, a legal question."><Input value={topics} onChange={(e) => setTopics(e.target.value)} /></Field>
            <Field label="Who is asked" optional help="In words, for example the support lead. It is shown with the question in Review and gives nobody rights."><Input value={s.handover.to} onChange={(e) => hand({ to: e.target.value })} /></Field>
            <Field label="What the customer is told then"><Textarea rows={2} value={s.handover.message} onChange={(e) => hand({ message: e.target.value })} /></Field>
            <p className="small muted">The question goes to <a href="#/review">Review</a>. The person's answer becomes a turn of the conversation. Nothing tells the customer that it is there: it shows the next time the conversation is read.</p>
          </div>
        </Fact>
        <Fact title="Other products" hint="Your shop, portal or help widget">
          <div className="kn-set">
            <label className="check-row"><input type="checkbox" checked={s.api} onChange={(e) => set({ api: e.target.checked })} /><span>Other products may ask this assistant<br /><span className="small muted">{s.api ? 'A product with an API key that has the scope chat may ask it. What that product gets of a turn is decided by the key.' : 'Off: to another product this assistant does not exist. This page and the test chat work either way.'} Keys are made under <a href="#/api-keys">API keys</a>.</span></span></label>
          </div>
        </Fact>
        <Fact title="Workflow" hint="Every message is one recorded run of it">
          <div className="kn-set">
            <p><a href={hrefOf(d.workflow)}>{nameOf(d.workflow)}</a>{own ? ', its own workflow.' : ', a workflow you named in place of its own.'} A collection that limits who may search it lists this name.</p>
            <div><Button size="sm" loading={busy === 'deploy'} disabled={!!busy || dirty} onClick={() => void deployAgain()}>Deploy its own workflow again</Button></div>
          </div>
        </Fact>
      </Facts>
      <div className="row" style={{ marginTop: 'var(--s4)' }}><Button type="submit" variant="primary" loading={busy === 'save'} disabled={!dirty || !!wrong || !!busy}>Save</Button>{wrong && <span className="small" style={{ color: 'var(--bad)' }}>{wrong}</span>}</div>
    </form>
  )
}

function Conversations({ name, open }: { name: string; open: (id: string) => void }) {
  const list = useGet<{ conversations: Conversation[] }>(assistantAt(name, '/conversations'))
  return (
    <Async state={list} what="the conversations" rows={4}>{() => (
      <Section flush title="Conversations" hint="The newest first, the test chats too. A conversation that waits for a person shows so until it is opened after the person answered.">
        <DataTable<Conversation> caption="Conversations" rows={list.data!.conversations} rowKey={(c) => c.id} onRowClick={(c) => open(c.id)}
          empty={<EmptyState title="No conversation yet">Write a message in the test chat.</EmptyState>}
          actions={(c) => <Button size="sm" variant="quiet" aria-label={`Open the conversation ${c.id}`} onClick={() => open(c.id)}>Open</Button>}
          columns={[
            { key: 'who', header: 'Customer', primary: true, cell: (c) => c.customer ?? <span className="muted">No customer</span> },
            { key: 'status', header: 'State', cell: (c) => (c.status === 'waiting-person' ? <Chip tone="w">{CONVERSATION[c.status]}</Chip> : CONVERSATION[c.status]) },
            { key: 'turns', header: 'Turns', align: 'right', sort: (c) => c.turns, cell: (c) => num(c.turns) },
            { key: 'by', header: 'Started by', secondary: true, cell: (c) => c.startedBy ?? '' },
            { key: 'at', header: 'Last message', sort: (c) => c.updatedAt, cell: (c) => <span className="muted" title={exact(c.updatedAt)}>{ago(c.updatedAt)}</span> },
          ]} />
      </Section>
    )}</Async>
  )
}
