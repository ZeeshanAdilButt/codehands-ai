import { useState } from 'react'
import { PATCH, POST, useGet } from '../api'
import { BETTER, asks, benchVerdict, numberRows, placeWords, sideBody, sideName, sideOf, sideWrong, type BenchRun, type SideForm } from '../bench-words'
import { ModelSelect, useAskable } from '../KnowledgeModel'
import { modelLabel } from '../RunWith'
import type { Question } from '../compare-words'
import { CUTS, WAY, WAYS, at, sortWork, type Base, type Cut, type Full, type Search } from '../knowledge'
import { Async, EmptyState, ScrollTable, Section, ago, exact, plural } from '../operate-ui'
import { Button, Field, Input, Notice, Select, confirmDialog, toast } from '../ui'
import '../customers.css'
import '../knowledge.css'

const LABEL = { a: 'Side A', b: 'Side B' } as const

/** The settings of one side. Everything a collection can set for cutting and searching, so two complete settings can be put against each other. */
function Side({ which, f, set, d, names, reset }: { which: 'a' | 'b'; f: SideForm; set: (x: Partial<SideForm>) => void; d: Full; names: string[]; reset: () => void }) {
  return (
    <fieldset className="kn-side">
      <legend>{LABEL[which]}</legend>
      <Field label="Cut" help={CUTS[f.by][1]}><Select value={f.by} onChange={(e) => set({ by: e.target.value as Cut })}>{Object.entries(CUTS).map(([k, [name]]) => <option key={k} value={k}>{name}</option>)}</Select></Field>
      {f.by !== 'document' && <div className="kn-two">
        <Field label="Longest passage" help="Characters"><Input type="number" min={100} max={8000} step={100} value={f.size} onChange={(e) => set({ size: Number(e.target.value) })} /></Field>
        <Field label="Repeat" help="Characters of the passage before"><Input type="number" min={0} max={2000} step={50} value={f.overlap} onChange={(e) => set({ overlap: Number(e.target.value) })} /></Field>
      </div>}
      <div className="kn-ways" role="group" aria-label={`${LABEL[which]}, search by`}>
        {WAYS.map((m) => <label key={m} className="check-row"><input type="checkbox" checked={f.methods.includes(m)} disabled={m === 'meaning' && !d.settings.embedding} onChange={(e) => set({ methods: e.target.checked ? WAYS.filter((x) => x === m || f.methods.includes(x)) : f.methods.filter((x) => x !== m) })} /><span>{WAY[m]}</span></label>)}
      </div>
      <div className="kn-two">
        <Field label="Passages at most"><Input type="number" min={1} max={20} value={f.take} onChange={(e) => set({ take: Number(e.target.value) })} /></Field>
        <Field label="From one document"><Input type="number" min={1} max={20} value={f.perDocument} onChange={(e) => set({ perDocument: Number(e.target.value) })} /></Field>
      </div>
      <div className="kn-two">
        <Field label="Lowest match, in %" optional help="Empty: the level decides."><Input inputMode="numeric" value={f.least} onChange={(e) => set({ least: e.target.value })} /></Field>
        <Field label="A passage has to fit"><Select value={f.strictness} disabled={!!f.least.trim()} onChange={(e) => set({ strictness: e.target.value as Search['strictness'] })}><option value="loose">A little</option><option value="normal">Well</option><option value="strict">Very well</option></Select></Field>
      </div>
      <Field label="Model that sorts" help={f.rerank ? 'It is asked once for each question that found something. That can cost money.' : 'None: the search alone decides the order, for free.'}><ModelSelect value={f.rerank} names={names} none="None" onChange={(rerank) => set({ rerank })} /></Field>
      {f.rerank && <Field label="What it does"><Select value={f.rerankMode} onChange={(e) => set({ rerankMode: e.target.value as 'sort' | 'pick' })}><option value="sort">Sorts: the best first, the others follow</option><option value="pick">Picks: only the passages it names are kept</option></Select></Field>}
      <div><button type="button" className="linklike small" onClick={reset}>Set it as the collection is now</button></div>
    </fieldset>
  )
}

/**
 * The test bench: the saved questions under two settings that a person writes, side by side. Every number on it is the
 * one the server measured in the run. Nothing of the collection is changed until a side is saved as its settings.
 */
export function Bench({ d, saved }: { d: Full; saved: (b: Base) => Promise<void> }) {
  const qs = useGet<Question[]>(at(d.name, '/questions'))
  const runs = useGet<BenchRun[]>(at(d.name, '/bench'))
  const ask = useAskable()
  const [a, setA] = useState<SideForm>(() => sideOf(d.settings))
  const [b, setB] = useState<SideForm>(() => sideOf(d.settings))
  const [keep, setKeep] = useState(true)
  const [result, setResult] = useState<BenchRun>()
  const [busy, setBusy] = useState<string>()
  const embedding = !!d.settings.embedding
  const wrong = sideWrong(a, 'A', { embedding }) ?? sideWrong(b, 'B', { embedding })
  const same = JSON.stringify(a) === JSON.stringify(b)
  const n = qs.data?.length ?? 0

  const run = async () => {
    const { sorting, meaning } = asks([a, b])
    if (sorting.length || meaning) {
      const w = sortWork(d.documentList, n)
      const costs = [
        ...sorting.map((m) => `${modelLabel(m)} is asked once for each question of a side that names it, at most ${plural(w.calls, 'time')} a side, ${ask.price(m, w)} a side. The questions and the passages are sent to it.`),
        ...(meaning ? ['The embedding model makes a vector of each question, and of each passage that has none, for this run only.'] : []),
      ]
      if (!(await confirmDialog({ title: 'Run both sides?', body: <>{costs.map((c) => <p key={c}>{c}</p>)}</>, confirmLabel: 'Run them' }))) return
    }
    setBusy('run')
    try {
      setResult(await POST<BenchRun>(at(d.name, '/bench'), { a: sideBody(a, d.settings), b: sideBody(b, d.settings), save: keep }))
      if (keep) runs.reload()
    } catch (e) { toast((e as Error).message, true) } finally { setBusy(undefined) }
  }
  /** Makes one side of the shown run the settings of the collection, as the server ran it. */
  const use = async (which: 'a' | 'b') => {
    const s = result![which]
    const recut = JSON.stringify(s.chunk) !== JSON.stringify(d.settings.chunk)
    if (!(await confirmDialog({ title: `Save ${LABEL[which].toLowerCase()} as the settings?`, body: <><p>{sideName(s)}</p><p>{recut ? 'Every document is cut again. Lines of context and vectors of passages that change are made again, which can cost money.' : 'The documents stay cut as they are.'} The next search of every workflow uses it.</p></>, confirmLabel: 'Save it' }))) return
    setBusy(which)
    try { const base = await PATCH<Base>(at(d.name), { settings: { chunk: s.chunk, search: { ...s.search, least: s.search.least ?? null, rerankMode: s.search.rerankMode ?? 'sort' } } }); toast('Saved. The next search uses it.'); await saved(base) } catch (e) { toast((e as Error).message, true) } finally { setBusy(undefined) }
  }

  return (
    <>
      <Notice>The numbers are measured in one run on this computer. Everything here that asks a model (a model that sorts or picks, search by meaning) was tried only with stand-in models in our tests: they show that the counting is right, not that a real model sorts well.</Notice>
      <Async state={qs} what="the questions" rows={3}>{() => !n ? <EmptyState title="No questions yet">The test bench asks your saved questions under both sides. Write a few with the document that answers each, on the tab Compare ways to search.</EmptyState> : (
        <Section title="Two settings, side by side" hint={`${plural(n, 'saved question')} ${n === 1 ? 'is' : 'are'} asked under each side. A side that cuts another way is cut in memory for the run, without lines of context. Nothing of the collection is changed.`}>
          <form className="col" onSubmit={(e) => { e.preventDefault(); if (!wrong && !busy) void run() }}>
            <div className="kn-bench">
              <Side which="a" f={a} set={(x) => setA({ ...a, ...x })} d={d} names={ask.names} reset={() => setA(sideOf(d.settings))} />
              <Side which="b" f={b} set={(x) => setB({ ...b, ...x })} d={d} names={ask.names} reset={() => setB(sideOf(d.settings))} />
            </div>
            <label className="check-row"><input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} /><span>Keep this run, with who ran it. The last 50 runs of a collection are kept.</span></label>
            <div className="row"><Button type="submit" variant="primary" loading={busy === 'run'} disabled={!!wrong || !!busy}>Run both sides</Button>{wrong ? <span className="small" style={{ color: 'var(--bad)' }}>{wrong}</span> : same && <span className="small muted">Both sides are set the same. Change one to see a difference.</span>}</div>
          </form>
        </Section>
      )}</Async>
      {result && <Result r={result} busy={busy} use={use} />}
      {(runs.data?.length ?? 0) > 0 && (
        <Section flush title="Runs that were kept" hint="The newest first. Open one to see its numbers again.">
          <div className="cu-rows" style={{ padding: '0 var(--s4)' }}>{runs.data!.map((r) => (
            <div key={r.id}><span className="what"><b>Run {r.id}{result?.id === r.id ? ', shown above' : ''}</b><span className="small muted" title={exact(r.at)}>{ago(r.at)}{r.by ? ` by ${r.by}` : ''}. {benchVerdict(r)[0]}</span></span><Button size="sm" variant="quiet" aria-label={`Show run ${r.id}`} onClick={() => setResult(r)}>Show</Button></div>
          ))}</div>
        </Section>
      )}
    </>
  )
}

function Result({ r, busy, use }: { r: BenchRun; busy?: string; use: (which: 'a' | 'b') => Promise<void> }) {
  return (
    <>
      <Section title={r.id ? `What run ${r.id} says` : 'What this run says'} hint="Nothing was changed. A side becomes the settings only when you save it as that.">
        <div className="kn-say">{benchVerdict(r).map((x, i) => <p key={x} className={i ? 'muted' : undefined}>{i ? x : <b>{x}</b>}</p>)}</div>
        <div className="kn-say"><p><b>Side A.</b> {sideName(r.a)}</p><p><b>Side B.</b> {sideName(r.b)}</p></div>
        {(['a', 'b'] as const).flatMap((k) => r[k].warnings.map((w) => <Notice key={k + w} tone="warn">{LABEL[k]}: {w}</Notice>))}
        <div className="row">{(['a', 'b'] as const).map((k) => <Button key={k} size="sm" loading={busy === k} disabled={!!busy} onClick={() => void use(k)}>Save {LABEL[k].toLowerCase()} as the settings</Button>)}</div>
      </Section>
      <Section flush title="The numbers, as measured">
        <ScrollTable label="The numbers of each side">
          <table className="op-table kn-bench-table">
            <thead><tr><th scope="col">Measured</th><th scope="col">Side A</th><th scope="col">Side B</th></tr></thead>
            <tbody>{numberRows(r).map((x) => <tr key={x.label}><th scope="row">{x.label}<br /><span className="small muted">{x.says}</span></th><td>{x.a}</td><td>{x.b}</td></tr>)}</tbody>
          </table>
        </ScrollTable>
      </Section>
      <Section flush title="Question by question" hint="The place of the first right passage among the ones handed over, and which side did better, as the server judged it.">
        <ScrollTable label="Each question on both sides">
          <table className="op-table kn-bench-table">
            <thead><tr><th scope="col">Question</th><th scope="col">Side A</th><th scope="col">Side B</th><th scope="col">Did better</th></tr></thead>
            <tbody>{r.questions.map((q) => <tr key={q.id}><th scope="row">{q.question}{!q.answerable && <><br /><span className="small muted">No document answers it</span></>}</th><td>{placeWords(q.a, q.answerable)}</td><td>{placeWords(q.b, q.answerable)}</td><td>{q.better === 'same' ? <span className="muted">{BETTER.same}</span> : <b>{BETTER[q.better]}</b>}</td></tr>)}</tbody>
          </table>
        </ScrollTable>
      </Section>
    </>
  )
}
