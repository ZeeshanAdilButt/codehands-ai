import { useState } from 'react'
import { DEL, POST, useGet } from '../api'
import { ModelSelect, useAskable } from '../KnowledgeModel'
import { modelLabel } from '../RunWith'
import { better, sorting, verdict, withoutLines, type Compared, type Question, type Scored } from '../compare-words'
import { CUTS, at, sortWork, wayNames, type Full } from '../knowledge'
import { Async, ScrollTable, Section, pct, plural, useAct, usd } from '../operate-ui'
import { Button, Chip, Field, IconButton, Input, Notice, Select, confirmDialog, toast } from '../ui'

export function Compare({ d }: { d: Full }) {
  const qs = useGet<Question[]>(at(d.name, '/questions'))
  const [question, setQuestion] = useState('')
  const [doc, setDoc] = useState('')
  const [quote, setQuote] = useState('')
  const [result, setResult] = useState<Compared>()
  const [running, setRunning] = useState(false)
  const { busy, act } = useAct(() => { setResult(undefined); qs.reload() })
  const title = (id: string) => d.documentList.find((x) => x.id === id)?.title ?? id
  const some = doc && doc !== '-'
  const add = async () => {
    if (!question.trim() || !doc) return
    const quotes = some && quote.trim() ? [{ document: doc, text: quote }] : undefined
    if (await act('add', () => POST(at(d.name, '/questions'), { question, documents: some ? [doc] : [], quotes }))) { setQuestion(''); setDoc(''); setQuote('') }
  }
  const run = async (rerank?: string) => {
    setRunning(true)
    try { setResult(await POST<Compared>(at(d.name, '/compare'), { rerank })) } catch (e) { toast((e as Error).message, true) } finally { setRunning(false) }
  }
  return (
    <>
      <Section title="Questions with a known answer" hint="Write what customers really ask, and choose the document that answers it. Add some that no document answers too. Then see which way of searching does best.">
        <Async state={qs} what="the questions" rows={3}>{() => (
          <div className="col">
            {qs.data!.length > 0 && <div className="cu-rows">{qs.data!.map((x) => (
              <div key={x.id}><span className="what"><b>{x.question}</b><span className="small muted">{x.documents.length ? x.documents.map(title).join(', ') : 'No document answers it'}{x.quotes.map((y) => `: "${y.text}"`).join('')}</span></span><IconButton icon="trash" size="sm" label={`Remove the question ${x.question}`} disabled={!!busy || running} onClick={() => act('drop', () => DEL(at(d.name, `/questions/${x.id}`)))} /></div>
            ))}</div>}
            <form className="cu-form" onSubmit={(e) => { e.preventDefault(); void add() }}>
              <Field label="Question"><Input value={question} onChange={(e) => setQuestion(e.target.value)} /></Field>
              <Field label="Answered by"><Select value={doc} onChange={(e) => setDoc(e.target.value)}><option value="">Choose</option>{d.documentList.map((x) => <option key={x.id} value={x.id}>{x.title}</option>)}<option value="-">No document answers it</option></Select></Field>
              {some && <Field className="kn-wide" label="The sentence that answers it" optional help="Copied from the document. Then only a passage with it counts as right."><Input value={quote} onChange={(e) => setQuote(e.target.value)} /></Field>}
              <Button type="submit" loading={busy === 'add'} disabled={!question.trim() || !doc || running}>Add</Button>
            </form>
            <div><Button variant="primary" loading={running} disabled={!qs.data!.length || !!busy} onClick={() => run()}>Compare</Button></div>
          </div>
        )}</Async>
      </Section>
      {result && <Result d={d} r={result} title={title} busy={running} run={run} />}
    </>
  )
}

function Result({ d, r, title, busy, run }: { d: Full; r: Compared; title: (id: string) => string; busy: boolean; run: (model: string) => Promise<void> }) {
  const now = r.ways.find((w) => w.current)
  const best = better(r)
  const missed = now ? r.questions.filter((_, i) => !now.places[i]) : []
  return (
    <>
      <Section title="What this says" hint="Nothing was changed. To use another way, choose it in Settings.">
        <div className="kn-say">{verdict(r).map((x, i) => <p key={x} className={i ? 'muted' : undefined}>{i ? x : <b>{x}</b>}</p>)}</div>
        {r.warnings.map((w) => <Notice key={w} tone="warn">{w}</Notice>)}
        {missed.length > 0 && <div className="kn-say"><p>What is in use now got {missed.length === 1 ? 'this one' : 'these'} wrong:</p><ul>{missed.map((q) => <li key={q.id}>{q.question} <span className="muted">{q.documents.length ? `did not find ${q.quotes.length ? 'the sentence in ' : ''}${q.documents.map(title).join(', ')}` : 'found something, and no document answers it'}</span></li>)}</ul></div>}
      </Section>
      <Section title="Would sorting again help?" hint="A model reads the best passages and puts the most helpful first, or says that none of them answers.">
        <div className="kn-say">{sorting(r).map((x) => <p key={x}>{x}</p>)}</div>
        <TrySorting d={d} r={r} busy={busy} run={run} />
      </Section>
      <Section flush title="How each way did">
        <ScrollTable label="How each way did"><Ways ways={r.ways} best={best} n={r.questions.length} /></ScrollTable>
        <p className="kn-legend small muted">Found: how much of what answers a question was handed over. Near the top: 100% when the best passages come first. Silent: how often nothing was given where no document answers.</p>
      </Section>
    </>
  )
}

function Ways({ ways, best, n }: { ways: Scored[]; best?: Scored; n: number }) {
  const first = ways[0]!
  const of = (k: number) => <><br /><span className="muted">{plural(k, 'question')}</span></>
  return (
    <table className="op-table kn-ways-table">
      <thead><tr><th>Way</th><th>Right{of(n)}</th><th>Found{of(first.answerable)}</th><th>Near the top{of(first.answerable)}</th><th>Silent{of(first.unanswerable)}</th></tr></thead>
      <tbody>{ways.map((w, i) => (
        <tr key={i}>
          <td>{CUTS[w.chunk.by][0]}{w.current && <> <Chip>in use</Chip></>}{w === best && <> <Chip tone="g">better</Chip></>}<br /><span className="small muted">{wayNames(w.methods)}{w.rerank && `, sorted again by ${modelLabel(w.rerank)}`}{withoutLines(w, ways) && ', without the lines of context'}</span></td>
          <td>{w.right} of {n}</td><td>{pct(w.recall)}</td><td>{pct(w.ndcg)}</td><td>{pct(w.silent)}</td>
        </tr>
      ))}</tbody>
    </table>
  )
}

function TrySorting({ d, r, busy, run }: { d: Full; r: Compared; busy: boolean; run: (model: string) => Promise<void> }) {
  const { names, price } = useAskable()
  const [model, setModel] = useState(r.asked?.model ?? d.settings.search.rerank ?? '')
  const ask = async () => {
    const w = sortWork(d.documentList, r.questions.length)
    if (await confirmDialog({ title: `Ask ${modelLabel(model)}?`, body: `It is asked once for each question, at most ${plural(w.calls, 'time')}, ${price(model, w)}. The questions and the passages are sent to it.`, confirmLabel: 'Ask it' })) await run(model)
  }
  return (
    <>
      {r.asked && <p className="small muted">{modelLabel(r.asked.model)} was asked {plural(r.asked.calls, 'time')}, for {usd(r.asked.costUsd)}.</p>}
      {names.length ? <div className="row kn-try"><ModelSelect aria-label="Model to try" value={model} names={names} none="Choose a model" onChange={setModel} /><Button loading={busy} disabled={!model} onClick={ask}>Try it on these questions</Button></div>
        : <p className="small muted">To try one, connect a model in <a href="#/settings">AI settings</a>.</p>}
    </>
  )
}
