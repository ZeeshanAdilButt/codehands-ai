import { useContext, useState } from 'react'
import { Hosted, useGet } from '../api'
import { CustomerTextEditor, CustomerTextHistory, ModelView, PromptHistory, PromptText, promptLink, type PromptData } from '../PromptEditor'
import { linesOfUse, stepsByWorkflow, versionInUse, type CustomerText, type PromptStep, type PromptUse } from '../prompt-view'
import { answerName } from '../RunWith'
import { playgroundLink } from './Playground'
import { DataTable, Icon, LinkButton, PageHeader, Tabs } from '../ui'
import { Async, EmptyState, ScrollTable, SearchBox, Section, Tag, WorkflowSelect, ago, exact, num, pct, plural, usd, useNarrow, useQuery } from '../operate-ui'
import { useWorkflowNames } from '../workflow-names'

export interface VersionMetrics {
  versionId: string; version: number; labels: string[]; note: string | null; createdBy: string | null; createdAt: string
  runs: number; passRate: number | null; retriesPerRun: number | null; reviewCorrectionRate: number | null; handedOff: number; failed: number
  avgTokens: number | null; avgCostUsd: number | null; totalCostUsd: number; testScore: number | null
  testDeployments: { bundleId: string; workflow: string; labels: string[]; score: number; cases: number; passedCases: number }[]
}
export interface KeyMetrics { key: string; versions: VersionMetrics[] }

/** Better or worse than the version before it, for one number. `higher` says which way is good. */
function delta(cur: number | null, prev: number | null | undefined, higher: boolean, fmt: (n: number) => string) {
  if (cur === null || prev === null || prev === undefined) return null
  const d = cur - prev
  if (Math.abs(d) < 1e-9) return null
  const good = higher ? d > 0 : d < 0
  return <span className="pr-delta" data-good={good}>{d > 0 ? '+' : '-'}{fmt(Math.abs(d))}</span>
}

/**
 * One row per version of a prompt, newest first, with what that version did: live runs that used it, how many passed
 * without a person changing the result, retries, review corrections, tokens and cost per run, and the test score of the
 * deployments that pin it. A small number shows the change against the version below it.
 */
export function VersionMetricsTable({ k, versions, compact }: { k: string; versions: VersionMetrics[]; /** For a narrow drawer: no notes and no token column. */ compact?: boolean }) {
  const { nameOf } = useWorkflowNames()
  if (!versions.length) return <p className="muted small">No version of <code>{k}</code> is saved yet.</p>
  return (
    <ScrollTable label={`Numbers per version of ${k}`}>
      <table className="op-table">
        <thead><tr><th>Version</th><th className="r">Runs</th><th className="r">Pass rate</th><th className="r">{compact ? 'Retries' : 'Retries per run'}</th><th className="r">{compact ? 'Corrected' : 'Corrected by a person'}</th><th className="r">Test score</th>{!compact && <th className="r">Tokens per run</th>}<th className="r">Cost per run</th></tr></thead>
        <tbody>
          {versions.map((v, i) => {
            const prev = versions[i + 1]
            const t = v.testDeployments.at(-1)
            return (
              <tr key={v.versionId}>
                <td><span className="col" style={{ gap: 2 }}><b>Version {v.version}</b><span className="row" style={{ gap: 4 }}>{v.labels.map((l) => <Tag key={l}>{l}</Tag>)}</span><span className="small muted" title={`${exact(v.createdAt)}${v.note ? `: ${v.note}` : ''}`}>{ago(v.createdAt)}</span>{v.note && !compact && <span className="small muted op-wrap" style={{ maxWidth: 220 }}>{v.note}</span>}</span></td>
                <td className="r op-num">{num(v.runs)}{v.handedOff ? <div className="small muted">{v.handedOff} to a person</div> : null}</td>
                <td className="r op-num">{pct(v.passRate)} {delta(v.passRate, prev?.passRate, true, (n) => pct(n))}</td>
                <td className="r op-num">{v.retriesPerRun === null ? '-' : v.retriesPerRun.toFixed(2)} {delta(v.retriesPerRun, prev?.retriesPerRun, false, (n) => n.toFixed(2))}</td>
                <td className="r op-num">{pct(v.reviewCorrectionRate)} {delta(v.reviewCorrectionRate, prev?.reviewCorrectionRate, false, (n) => pct(n))}</td>
                <td className="r op-num">{t ? <span title={`${t.passedCases} of ${t.cases} cases pass in ${nameOf(t.workflow)}, the first time this version was deployed${v.testDeployments.length > 1 ? `. Later deployments: ${v.testDeployments.slice(0, -1).map((x) => pct(x.score)).join(', ')}` : ''}`}>{pct(t.score)} <span className="small muted">({t.passedCases}/{t.cases})</span></span> : <span className="muted small">not scored</span>} {delta(v.testScore, prev?.testScore, true, (n) => pct(n))}</td>
                {!compact && <td className="r op-num">{num(v.avgTokens)}</td>}
                <td className="r op-num">{usd(v.avgCostUsd)}</td>

              </tr>
            )
          })}
        </tbody>
      </table>
    </ScrollTable>
  )
}

type Item = { key: string; description: string | null; latest: number; live: number | null; draft: number | null; customers: number }
type Who = { id: string; name: string; active: boolean }

const stepLink = (workflow: string, s: PromptStep) => `${promptLink(s.key)}?${new URLSearchParams({ in: workflow, step: s.id })}`
const modelsOf = (s: PromptStep) => [...new Set(s.models.map(answerName))].join(', ')

/** The workflows on the left, each with its steps that ask a model; on the right the prompt of one step, beside what the model sees. */
export function Prompts({ k }: { k?: string }) {
  const { nameOf, hrefOf } = useWorkflowNames()
  const hosted = useContext(Hosted)
  const Q = useQuery()
  const list = useGet<Item[]>('/v1/prompts')
  const uses = useGet<Record<string, PromptUse[]>>('/v1/prompt-use')
  // folders are only on the computer where workflows are built
  const folders = useGet<{ name: string; workflow: string | null }[]>(hosted ? null : '/api/clients')
  const narrow = useNarrow(860)
  const [find, setFind] = useState('')
  const has = (...words: string[]) => words.join(' ').toLowerCase().includes(find.trim().toLowerCase())
  const all = stepsByWorkflow(uses.data ?? {})
  const places = all.flatMap((w) => w.steps.map((step) => ({ workflow: w.workflow, step })))
  const wanted = k ?? (narrow ? undefined : places[0]?.step.key ?? list.data?.[0]?.key)
  // one prompt can serve several steps: the address says which one was opened
  const at = places.find((p) => p.step.key === wanted && p.workflow === Q.get('in') && p.step.id === Q.get('step')) ?? places.find((p) => p.step.key === wanted)
  const used = new Set(places.map((p) => p.step.key))
  const loose = (list.data ?? []).filter((p) => !used.has(p.key) && has(p.key))
  const waiting = (folders.data ?? []).filter((f) => f.workflow && !all.some((w) => w.workflow === f.workflow) && has(f.workflow, f.name))
  const shown = all.map((w) => ({ ...w, steps: w.steps.filter((s) => has(w.workflow, s.label, s.key)) })).filter((w) => w.steps.length)
  const state = (key: string) => {
    const p = list.data?.find((x) => x.key === key)
    const live = versionInUse(uses.data?.[key] ?? []) ?? p?.live ?? null
    return p ? [live !== null && `version ${live} live`, p.draft !== null && p.draft !== live && `version ${p.draft} draft`, p.customers > 0 && plural(p.customers, 'customer text')].filter(Boolean).join(', ') : ''
  }
  return (
    <>
      <PageHeader title="Prompts" description="What each step of your workflows tells the model. A saved change is a new version, and runs use it once the workflow is deployed." breadcrumbs={narrow && k ? [{ label: 'All prompts', href: '#/prompts' }] : undefined} />
      <Async state={list} what="the prompts" rows={6}>{() => <Async state={uses} what="the steps" rows={6}>{() => !list.data!.length && !waiting.length ? (
        <Section><EmptyState title="No prompts yet" action={<LinkButton href="#/workflows">Go to Workflows</LinkButton>}>A prompt appears here when a workflow that uses it is deployed.</EmptyState></Section>
      ) : (
        <div className="pr-layout">
          {!(narrow && k) && (
            <nav className="pr-list" aria-label="Prompts by workflow">
              {(places.length > 8 || find) && <SearchBox label="Search prompts" placeholder="Workflow, step or prompt" value={find} onChange={setFind} />}
              {shown.map((w) => (
                <section key={w.workflow} aria-label={nameOf(w.workflow)}>
                  <h2><Icon name="workflow" size={14} /><a href={hrefOf(w.workflow)}>{nameOf(w.workflow)}</a>{!w.live && <Tag>not live</Tag>}</h2>
                  {w.steps.map((s) => (
                    <a key={`${s.id} ${s.key}`} href={stepLink(w.workflow, s)} aria-current={at?.workflow === w.workflow && at.step.id === s.id && at.step.key === s.key ? 'page' : undefined}>
                      <b>{s.label}</b>
                      {s.models.length > 0 && <span className="small muted">{modelsOf(s)}</span>}
                      <span className="small muted">{state(s.key)}</span>
                    </a>
                  ))}
                </section>
              ))}
              {waiting.map((f) => (
                <section key={f.name} aria-label={f.workflow!}>
                  <h2><Icon name="workflow" size={14} /><a href={`#/clients/${encodeURIComponent(f.name)}`}>{f.name}</a><Tag>not deployed</Tag></h2>
                  <a href={`#/clients/${encodeURIComponent(f.name)}?tab=prompts`}><span className="small">See the prompts of its steps</span></a>
                </section>
              ))}
              {loose.length > 0 && (
                <section aria-label="Not used by a workflow">
                  <h2>Not used by a workflow</h2>
                  {loose.map((p) => <a key={p.key} href={promptLink(p.key)} aria-current={!at && p.key === wanted ? 'page' : undefined}><b>{p.key}</b><span className="small muted">{state(p.key)}</span></a>)}
                </section>
              )}
              {!shown.length && !waiting.length && !loose.length && <p className="small muted">Nothing has that in its name.</p>}
            </nav>
          )}
          {wanted && <OnePrompt key={`${wanted} ${at?.workflow} ${at?.step.id}`} k={wanted} uses={uses.data?.[wanted] ?? []} at={at} />}
        </div>
      )}</Async>}</Async>
    </>
  )
}

function OnePrompt({ k, uses, at: open }: { k: string; uses: PromptUse[]; at?: { workflow: string; step: PromptStep } }) {
  const { nameOf, hrefOf } = useWorkflowNames()
  const hosted = useContext(Hosted)
  const Q = useQuery()
  const who = Q.get('for')
  const p = useGet<PromptData>(`/v1/prompts/${encodeURIComponent(k)}`)
  const texts = useGet<CustomerText[]>(`/v1/prompts/${encodeURIComponent(k)}/customers`)
  const customers = useGet<{ customers: Who[]; unlisted: { id: string }[] }>('/v1/customers')
  const [seenBy, setSeenBy] = useState('')
  const tab = (Q.get('tab') || 'text') as 'text' | 'versions' | 'numbers'
  const own = texts.data?.find((t) => t.customer === who)
  const name = customers.data?.customers.find((c) => c.id === who)?.name ?? own?.name ?? who
  const versions = p.data?.versions ?? []
  const inUse = versionInUse(uses)
  const at = { workflow: open?.workflow, nodeId: open?.step.id }
  const here = uses.filter((u) => u.workflow === open?.workflow && u.version !== null)
  // one version on every label is said once
  const versionsHere = new Set(here.map((u) => u.version)).size === 1 ? `version ${here[0]!.version}` : linesOfUse(here)[0]?.versions
  // the same text in more than one step: a change reaches them all
  const others = stepsByWorkflow({ [k]: uses }).flatMap((w) => w.steps.filter((s) => w.workflow !== open?.workflow || s.id !== open.step.id).map((s) => ({ workflow: w.workflow, step: s })))
  const people = [
    ...(customers.data?.customers ?? []).filter((c) => c.active || c.id === who || texts.data?.some((t) => t.customer === c.id)),
    ...(texts.data ?? []).filter((t) => t.name === null).map((t) => ({ id: t.customer, name: t.customer })),
  ]
  const reload = () => { p.reload(); texts.reload() }
  return (
    <section className="pr-work" aria-label={k}>
      <header className="pr-head">
        <div className="col" style={{ gap: 2 }}>
          {open && <span className="small"><a href={hrefOf(open.workflow)}>{nameOf(open.workflow)}</a></span>}
          <h2>{open?.step.label ?? k}</h2>
          {open ? <span className="small muted">Prompt <code>{k}</code>{versionsHere && `, ${versionsHere}`}{open.step.models.length > 0 && `. Model: ${modelsOf(open.step)}`}</span> : <span className="small muted">No deployed workflow uses it.</span>}
          {others.length > 0 && <span className="small">A change here also changes {others.map((o, i) => <span key={`${o.workflow} ${o.step.id}`}>{i > 0 && ', '}<a href={stepLink(o.workflow, o.step)}>{o.step.label}</a> in {nameOf(o.workflow)}</span>)}.</span>}
        </div>
        {!hosted && open && <LinkButton icon="play" href={playgroundLink(open.workflow, { step: open.step.id })}>Test a change</LinkButton>}
        <label className="field">Text for
          <select value={who} onChange={(e) => Q.set({ for: e.target.value || undefined, tab: undefined })}>
            <option value="">Everyone</option>
            {who && !people.some((c) => c.id === who) && <option value={who}>{name}</option>}
            {people.map((c) => <option key={c.id} value={c.id}>{c.name}{texts.data?.some((t) => t.customer === c.id && (t.live !== null || t.draft !== null)) ? ' (own text)' : ''}</option>)}
          </select>
        </label>
      </header>
      <Tabs label={k} value={tab} onChange={(t) => Q.set({ tab: t === 'text' ? undefined : t })} tabs={[['text', 'Text'], ['versions', 'Versions', who ? own?.versions.length ?? 0 : versions.length], ['numbers', 'Numbers']]} />
      <Async state={p} what="the prompt" rows={8}>{() => !versions.length ? <EmptyState title="This prompt has no text">Deploy the workflow again to add its first version.</EmptyState> : (
        <Async state={texts} what="the customer texts" rows={8}>{() => (
          tab === 'numbers' ? <Numbers k={k} />
          : tab === 'versions' ? (!who ? <PromptHistory k={k} versions={versions} reload={reload} /> : own ? <CustomerTextHistory k={k} customer={who} name={name} own={own} reload={reload} /> : <EmptyState title={`${name} has no text of their own yet`}>The versions show here once you save one.</EmptyState>)
          : who ? <CustomerTextEditor key={who} k={k} customer={who} name={name} own={own} reload={reload} beside={(ask) => <ModelView k={k} ask={{ ...at, customer: who, version: inUse, ...ask }} />} />
          : <PromptText k={k} versions={versions} reload={reload} beside={(ask) => (
            <ModelView k={k} everyone ask={{ ...at, ...ask, customer: seenBy || undefined }} head={people.length > 0 && (
              <select aria-label="Seen for" value={seenBy} onChange={(e) => setSeenBy(e.target.value)}><option value="">without a customer</option>{people.map((c) => <option key={c.id} value={c.id}>for {c.name}</option>)}</select>
            )} />
          )} />
        )}</Async>
      )}</Async>
    </section>
  )
}

interface CustomerRow { customer: string | null; name: string | null; textVersion: number | null; mode: string | null; runs: number; passRate: number; reviewCorrectionRate: number; failed: number; avgCostUsd: number }

/** What each version did in live runs, and the same by customer. */
function Numbers({ k }: { k: string }) {
  const Q = useQuery()
  const wf = Q.get('workflow')
  const q = wf ? `?workflow=${encodeURIComponent(wf)}` : ''
  const m = useGet<KeyMetrics>(`/v1/prompts/${encodeURIComponent(k)}/metrics${q}`)
  const c = useGet<CustomerRow[]>(`/v1/prompts/${encodeURIComponent(k)}/customer-metrics${q}`)
  return (
    <div className="col" style={{ gap: 'var(--s4)' }}>
      <div className="pr-numbers">
        <p className="small muted">Live runs of the last 90 days. A run passes when no person had to take over or correct it.</p>
        <WorkflowSelect value={wf} onChange={(v) => Q.set({ workflow: v || undefined })} anyLabel="All workflows" />
      </div>
      <Async state={m} what="the numbers" rows={4}>{() => <VersionMetricsTable k={k} versions={m.data!.versions} />}</Async>
      <h3>The same, by customer</h3>
      <Async state={c} what="the numbers by customer" rows={3}>{() => (
        <DataTable<CustomerRow> caption="Numbers by customer" rows={c.data!} rowKey={(r) => JSON.stringify([r.customer, r.textVersion, r.mode])} empty={<p className="small muted">No live run has used this prompt yet.</p>} columns={[
          { key: 'who', header: 'Customer', primary: true, cell: (r) => r.name ?? r.customer ?? 'No customer' },
          { key: 'text', header: 'Their text', cell: (r) => (r.textVersion === null ? <span className="muted">none</span> : `version ${r.textVersion}`) },
          { key: 'runs', header: 'Runs', align: 'right', sort: (r) => r.runs, cell: (r) => num(r.runs) },
          { key: 'pass', header: 'Pass rate', align: 'right', sort: (r) => r.passRate, cell: (r) => pct(r.passRate) },
          { key: 'fixed', header: 'Corrected by a person', align: 'right', sort: (r) => r.reviewCorrectionRate, cell: (r) => pct(r.reviewCorrectionRate) },
          { key: 'cost', header: 'Cost per run', align: 'right', sort: (r) => r.avgCostUsd, cell: (r) => usd(r.avgCostUsd) },
        ]} />
      )}</Async>
    </div>
  )
}
