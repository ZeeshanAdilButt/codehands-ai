import { useState } from 'react'
import { DEL, POST, useGet } from '../api'
import { COLLECTIONS_AND_CHAT, STATE, emptyForm, formWrong, keptTo, keyBody, keyState, scopeWords, turnsWords, viewWords, type ApiKey, type KeyForm, type KeyList, type NewKey } from '../api-keys'
import type { Assistant } from '../assistants'
import { browserShell } from '../browser-shell'
import { desktopShell } from '../desktop-shell'
import type { Base } from '../knowledge'
import { Async, CopyButton, EmptyState, Section, ago, exact } from '../operate-ui'
import { Button, Chip, DataTable, Dialog, Field, Input, Notice, PageHeader, Select, confirmDialog, toast } from '../ui'
import '../api-keys.css'

/**
 * Keys for other products: the list, making one and revoking one. The whole key comes back once, in the answer to making
 * it. It is held here only until the person hides it, and it is never written anywhere by this page.
 */
export function ApiKeys() {
  const list = useGet<KeyList>('/v1/api-keys')
  const [making, setMaking] = useState(false)
  const [made, setMade] = useState<NewKey>()
  const [busy, setBusy] = useState<string>()

  const revoke = async (k: ApiKey) => {
    if (!(await confirmDialog({ title: `Revoke ${k.name}?`, body: 'From the next call on, the product that uses this key is refused. A revoked key cannot be made good again: make a new one if the product should go on.', confirmLabel: 'Revoke it', tone: 'danger' }))) return
    setBusy(k.id)
    try { await DEL(`/v1/api-keys/${encodeURIComponent(k.id)}`); toast(`${k.name} is revoked.`); if (made?.id === k.id) setMade(undefined) } catch (e) { toast((e as Error).message, true) }
    setBusy(undefined)
    list.reload()
  }
  return (
    <>
      <PageHeader title="API keys" description="Keys that let your other products, such as a shop, a portal or the server of a help widget, read your collections of documents and talk to your assistants. A key reaches only the collections and assistants where Other products is switched on."
        actions={<Button variant="primary" disabled={!list.data} onClick={() => setMaking(true)}>Make a key</Button>} />
      {made && <ShowKey k={made} onHide={() => setMade(undefined)} />}
      <Notice>This is not the key of your AI provider. That one is saved under <a href="#/settings">AI settings</a>.</Notice>
      {browserShell() && <Notice tone="warn">In this browser version the routes for other products run inside this tab, so no other product can call them. You can make a key here to see how it works. To use one, run Code Hands AI as a server or as the desktop app.</Notice>}
      {desktopShell() && <Notice>In the desktop app the routes for other products answer on this computer only. A product on another computer needs Code Hands AI running as a server.</Notice>}
      <Async state={list} what="the keys" rows={3}>{() => (
        <Section flush>
          <DataTable<ApiKey> caption="API keys" rows={list.data!.keys} rowKey={(k) => k.id}
            empty={<EmptyState title="No keys yet">Make a key for each product that should read your documents or talk to an assistant. One key for each product, so that you can revoke one without stopping the others.</EmptyState>}
            actions={(k) => (k.revokedAt ? null : <Button size="sm" variant="quiet" loading={busy === k.id} disabled={!!busy} aria-label={`Revoke ${k.name}`} onClick={() => void revoke(k)}>Revoke</Button>)}
            columns={[
              { key: 'name', header: 'Key', primary: true, sort: (k) => k.name, cell: (k) => <>{k.name}<br /><span className="ak-start muted" title="The beginning of the key. The rest is not stored.">{k.start}...</span></> },
              { key: 'state', header: 'State', sort: (k) => keyState(k), cell: (k) => { const s = keyState(k); return <Chip tone={s === 'active' ? 'g' : s === 'expired' ? 'w' : undefined}>{STATE[s]}</Chip> } },
              { key: 'may', header: 'It may', cell: (k) => <>{k.scopes.map((s) => scopeWords(s)[0]).join(', ')}<br /><span className="small muted">{viewWords(k.view)[0]}</span></> },
              { key: 'kept', header: 'Kept to', secondary: true, cell: (k) => keptTo(k) },
              { key: 'turns', header: 'Chat turns', secondary: true, cell: (k) => (k.scopes.includes('chat') ? turnsWords(k) : <span className="muted">-</span>) },
              { key: 'used', header: 'Last used', sort: (k) => k.lastUsedAt ?? '', cell: (k) => (k.lastUsedAt ? <span title={exact(k.lastUsedAt)}>{ago(k.lastUsedAt)}</span> : <span className="muted">Never</span>) },
              { key: 'until', header: 'Stops working', secondary: true, sort: (k) => k.revokedAt ?? k.expiresAt ?? '', cell: (k) => (k.revokedAt ? <span className="muted" title={exact(k.revokedAt)}>Revoked {ago(k.revokedAt)}</span> : k.expiresAt ? <span title={exact(k.expiresAt)}>{exact(k.expiresAt)}</span> : <span className="muted">When you revoke it</span>) },
              { key: 'by', header: 'Made', secondary: true, sort: (k) => k.createdAt, cell: (k) => <span className="muted" title={exact(k.createdAt)}>{ago(k.createdAt)} by {k.createdBy}</span> },
            ]} />
        </Section>
      )}</Async>
      <p className="small muted">A key is a secret of the other product's server. A key that is safe to put in a web page is not built. A key cannot be changed after it is made: make a new one and revoke the old one. Making, listing and revoking keys involves no AI model. The chat turns that a key takes were tried only with stand-in models in our tests.</p>
      {making && list.data && <MakeKey scopes={list.data.scopes} views={list.data.views} onClose={() => setMaking(false)} done={(k) => { setMaking(false); setMade(k); list.reload() }} />}
    </>
  )
}

/** The one time the whole key is on the screen. It stays until the person hides it or leaves the page. */
function ShowKey({ k, onHide }: { k: NewKey; onHide: () => void }) {
  return (
    <Section title={`The key ${k.name}: copy it now`}>
      <div className="ak-key" role="region" aria-label="The new key">
        <Notice tone="warn">This is the only time the whole key is shown. Only a hash of it is stored, so nobody can read it again. If it gets lost, revoke this key and make a new one.</Notice>
        <code tabIndex={0} aria-label="The whole key">{k.key}</code>
        <div className="row"><CopyButton text={k.key} label="Copy the key" /><Button size="sm" onClick={onHide}>I have copied it, hide it</Button></div>
        <p className="small muted">Keep it on the server of the other product, which sends it in the header <code>Authorization</code>, after the word Bearer. Do not put it in a web page or in an app a customer can open: everybody who has the key can do what the key may do.</p>
      </div>
    </Section>
  )
}

function MakeKey({ scopes, views, onClose, done }: { scopes: string[]; views: string[]; onClose: () => void; done: (k: NewKey) => void }) {
  const bases = useGet<Base[]>('/v1/knowledge')
  const assistants = useGet<{ assistants: Assistant[] }>('/v1/assistants')
  const customers = useGet<{ customers: { id: string; name: string; active: boolean }[] }>('/v1/customers')
  const [f, setF] = useState<KeyForm>(emptyForm)
  const [tried, setTried] = useState(false)
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const set = (x: Partial<KeyForm>) => setF({ ...f, ...x })
  const flip = (list: string[], name: string, on: boolean) => (on ? [...list.filter((x) => x !== name), name] : list.filter((x) => x !== name))
  const wrong = formWrong(f)
  const save = async () => {
    setTried(true)
    if (wrong || busy) return
    setBusy(true)
    setError(undefined)
    try { done(await POST<NewKey>('/v1/api-keys', keyBody(f))) } catch (e) { setError((e as Error).message); setBusy(false) }
  }
  return (
    <Dialog as="form" title="Make a key" description="One key for each product. What you set here cannot be changed later: to change it, make a new key and revoke this one." size="lg" onClose={onClose} onSubmit={save} busy={busy}
      footer={<><Button onClick={onClose} disabled={busy}>Cancel</Button><Button type="submit" variant="primary" loading={busy}>Make the key</Button></>}>
      <div className="ak-form">
        <Field label="Name" help="The product that will use it, such as Shop or Customer portal."><Input autoFocus value={f.name} maxLength={100} onChange={(e) => set({ name: e.target.value })} /></Field>
        <fieldset className="ak-group">
          <legend>What the key may do</legend>
          {scopes.map((s) => <label key={s} className="check-row"><input type="checkbox" checked={f.scopes.includes(s)} onChange={(e) => set({ scopes: scopes.filter((x) => (x === s ? e.target.checked : f.scopes.includes(x))) })} /><span>{scopeWords(s)[0]}<br /><span className="small muted">{scopeWords(s)[1]}</span></span></label>)}
        </fieldset>
        <fieldset className="ak-group">
          <legend>How much of an assistant's answer it gets</legend>
          {views.map((v) => <label key={v} className="check-row"><input type="radio" name="ak-view" checked={f.view === v} onChange={() => set({ view: v })} /><span>{viewWords(v)[0]}<br /><span className="small muted">{viewWords(v)[1]}</span></span></label>)}
          <span className="small muted">This is decided by the key, never by what the other product asks for.</span>
        </fieldset>
        <Field label="Customer" help={f.customer ? 'The key sees and changes only what belongs to this customer.' : 'The other product says for each call which customer it is for. Choose a customer to keep the key to that one.'}>
          <Select value={f.customer} onChange={(e) => set({ customer: e.target.value })}>
            <option value="">Not kept to one customer</option>
            {(customers.data?.customers ?? []).filter((c) => c.active).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        </Field>
        <fieldset className="ak-group">
          <legend>Collections of documents</legend>
          <span className="small muted">{COLLECTIONS_AND_CHAT}</span>
          <label className="check-row"><input type="radio" name="ak-bases" checked={!f.someBases} onChange={() => set({ someBases: false })} /><span>Every collection that is open to other products, also ones made later</span></label>
          <label className="check-row"><input type="radio" name="ak-bases" checked={f.someBases} onChange={() => set({ someBases: true })} /><span>Only the ones chosen here</span></label>
          {f.someBases && <div className="ak-checks in" role="group" aria-label="Collections this key reaches">
            {(bases.data ?? []).map((b) => <label key={b.name} className="check-row"><input type="checkbox" checked={f.bases.includes(b.name)} onChange={(e) => set({ bases: flip(f.bases, b.name, e.target.checked) })} /><span>{b.title}{!b.api && <span className="small muted"> Not open to other products yet. Switch that on in the collection, under Who may search it.</span>}</span></label>)}
            {bases.data?.length === 0 && <span className="small muted">There is no collection yet.</span>}
            {bases.error && <span className="small muted">The collections could not be read: {bases.error}</span>}
          </div>}
        </fieldset>
        <fieldset className="ak-group">
          <legend>Assistants</legend>
          <span className="small muted">An assistant that reads a collection this key cannot reach stays hidden from it, also when it is chosen here.</span>
          <label className="check-row"><input type="radio" name="ak-assistants" checked={!f.someAssistants} onChange={() => set({ someAssistants: false })} /><span>Every assistant that is open to other products, also ones made later</span></label>
          <label className="check-row"><input type="radio" name="ak-assistants" checked={f.someAssistants} onChange={() => set({ someAssistants: true })} /><span>Only the ones chosen here</span></label>
          {f.someAssistants && <div className="ak-checks in" role="group" aria-label="Assistants this key reaches">
            {(assistants.data?.assistants ?? []).map((a) => <label key={a.name} className="check-row"><input type="checkbox" checked={f.assistants.includes(a.name)} onChange={(e) => set({ assistants: flip(f.assistants, a.name, e.target.checked) })} /><span>{a.title}{!a.settings.api && <span className="small muted"> Not open to other products yet. Switch that on in its settings, under Other products.</span>}</span></label>)}
            {assistants.data?.assistants.length === 0 && <span className="small muted">There is no assistant yet.</span>}
            {assistants.error && <span className="small muted">The assistants could not be read: {assistants.error}</span>}
          </div>}
        </fieldset>
        <div className="ak-two">
          <Field label="Chat turns a day" optional help="The most messages this key may send to assistants in one day. The day is the date in UTC. Empty: no limit."><Input inputMode="numeric" value={f.turns} onChange={(e) => set({ turns: e.target.value })} /></Field>
          <Field label="Stops working on" optional help="In the time of this computer. Empty: it works until you revoke it."><Input type="datetime-local" value={f.expires} onChange={(e) => set({ expires: e.target.value })} /></Field>
        </div>
        {(error || (tried && wrong)) && <Notice tone="bad"><span role="alert">{error ?? wrong}</span></Notice>}
      </div>
    </Dialog>
  )
}
