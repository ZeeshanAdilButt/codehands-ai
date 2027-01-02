import { useState, type FormEvent } from 'react'
import type { Key, Scope } from '../src/keys.ts'
import type { Project } from '../src/store.ts'
import { Problem } from './App.tsx'
import { call, useGet } from './api.ts'
import { Icon } from './icons.tsx'
import { ago } from './words.ts'

const RIGHTS: [Scope, string][] = [['write', 'Send runs'], ['read', 'Read runs'], ['erase', 'Erase the runs of a person']]
/** On observe.codehandsai.com other products use the address of the API, which has no sign-in in front of it. */
const API = location.hostname === 'observe.codehandsai.com' ? 'https://api.codehandsai.com' : location.origin

function Copy({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false)
  return <button onClick={() => navigator.clipboard.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500) }, () => {})}><Icon name="copy" size={16} />{done ? 'Copied' : label}</button>
}

export function Connect({ project, onNew }: { project: Project; onNew: () => void }) {
  const path = `/projects/${encodeURIComponent(project.id)}/keys`
  const list = useGet<{ keys: Key[] }>(project.sample ? null : path)
  const [name, setName] = useState('')
  const [scopes, setScopes] = useState<Scope[]>(['write'])
  const [made, setMade] = useState('')
  const [asking, setAsking] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const act = async (what: () => Promise<void>) => { setBusy(true); setError(''); try { await what(); list.again() } catch (e) { setError((e as Error).message) } setBusy(false) }
  const make = (e: FormEvent) => { e.preventDefault(); void act(async () => { setMade((await call<{ key: string }>('POST', path, { name, scopes })).key); setName('') }) }

  const now = new Date()
  const example = `curl -X POST ${API}/v1/traces \\
  -H "Authorization: Bearer $CODEHANDS_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{ "spans": [
    { "id": "run-1", "traceId": "run-1", "name": "Refund routing", "kind": "agent",
      "startedAt": "${new Date(now.getTime() - 2000).toISOString()}", "endedAt": "${now.toISOString()}",
      "input": "I was charged twice.", "output": "Sent to billing." },
    { "id": "call-1", "traceId": "run-1", "parentId": "run-1", "name": "Classify ticket", "kind": "model",
      "startedAt": "${new Date(now.getTime() - 1800).toISOString()}", "endedAt": "${new Date(now.getTime() - 400).toISOString()}",
      "model": "claude-haiku-5-5", "tokensIn": 820, "tokensOut": 40, "costUsd": 0.001 }
  ] }'`

  return (
    <div className="page">
      <header className="top"><p className="crumbs">{project.name}<span aria-hidden="true">/</span><b>Connect</b></p></header>
      <div className="head"><h1>Connect your product</h1></div>
      {project.sample ? <div className="empty small"><h2>This project holds sample data</h2><p>Make a project of your own to get a key for it.</p><button className="main" onClick={onNew}><Icon name="plus" />New project</button></div> : (
        <div className="connect">
          <section>
            <h2>1. Make a key</h2>
            <p className="quiet">Keep it on your server. Anyone who has it can do what it allows, in this project only.</p>
            <form onSubmit={make}>
              <label>Name<input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder="Introlee staging" /></label>
              <fieldset><legend>It can</legend>{RIGHTS.map(([id, words]) => <label key={id}><input type="checkbox" checked={scopes.includes(id)} onChange={(e) => setScopes(e.target.checked ? [...scopes, id] : scopes.filter((s) => s !== id))} />{words}</label>)}</fieldset>
              <button className="main" disabled={busy}>Make a key</button>
            </form>
            {error && <Problem text={error} />}
            {made && <div className="made" role="status"><p><b>Copy the key now.</b> It is not shown again.</p><code>{made}</code><div className="actions"><Copy text={made} label="Copy key" /><button onClick={() => setMade('')}>I have it</button></div></div>}
            {list.error && <Problem text={list.error} again={list.again} />}
            {!!list.data?.keys.length && (
              <table><thead><tr><th scope="col">Key</th><th scope="col">It can</th><th scope="col">Last used</th><th scope="col"><span className="sr">Actions</span></th></tr></thead>
                <tbody>{list.data.keys.map((k) => (
                  <tr key={k.id} className={k.revokedAt ? 'gone' : undefined}><td>{k.name}</td><td>{RIGHTS.filter(([id]) => k.scopes.includes(id)).map(([, w]) => w).join(', ')}</td><td>{k.revokedAt ? 'Revoked' : k.lastUsedAt ? ago(k.lastUsedAt, Date.now()) : 'Never'}</td>
                    <td className="num">{!k.revokedAt && (asking === k.id
                      ? <><button className="danger" disabled={busy} onClick={() => act(async () => { await call('DELETE', `${path}/${k.id}`); setAsking('') })}>Revoke for good</button> <button onClick={() => setAsking('')}>Keep it</button></>
                      : <button onClick={() => setAsking(k.id)}>Revoke</button>)}</td></tr>
                ))}</tbody></table>
            )}
          </section>
          <section>
            <h2>2. Send a run</h2>
            <p className="quiet">A run is a list of steps with the same <code>traceId</code>. The first step has no <code>parentId</code>. Sending a step again updates it.</p>
            <pre tabIndex={0} aria-label="Example request">{example}</pre>
            <div className="actions"><Copy text={example} label="Copy example" /></div>
          </section>
        </div>
      )}
    </div>
  )
}
