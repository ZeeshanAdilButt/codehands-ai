import { useContext, useState } from 'react'
import { Hosted, useGet } from '../api'
import { CustomerTextEditor, CustomerTextHistory, ModelView, PromptHistory, PromptText, promptLink, type PromptData } from '../PromptEditor'
import { linesOfUse, versionInUse, type CustomerText, type PromptUse } from '../prompt-view'
import { playgroundLink } from './Playground'
import { DataTable, LinkButton, PageHeader, Tabs } from '../ui'
import { Async, EmptyState, ScrollTable, SearchBox, Section, Tag, WorkflowSelect, ago, exact, num, pct, plural, usd, useNarrow, useQuery } from '../operate-ui'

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
                <td className="r op-num">{t ? <span title={`${t.passedCases} of ${t.cases} cases pass in ${t.workflow}, the first time this version was deployed${v.testDeployments.length > 1 ? `. Later deployments: ${v.testDeployments.slice(0, -1).map((x) => pct(x.score)).join(', ')}` : ''}`}>{pct(t.score)} <span className="small muted">({t.passedCases}/{t.cases})</span></span> : <span className="muted small">not scored</span>} {delta(v.testScore, prev?.testScore, true, (n) => pct(n))}</td>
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

/** Every prompt on the left; on the right its text for everyone or for one customer, beside what the model sees. */
export function Prompts({ k }: { k?: string }) {
  const list = useGet<Item[]>('/v1/prompts')
  const uses = useGet<Record<string, PromptUse[]>>('/v1/prompt-use')
  const narrow = useNarrow(860)
  const [find, setFind] = useState('')
  const items = (list.data ?? []).filter((p) => `${p.key} ${boxesOf(uses.data?.[p.key])}`.toLowerCase().includes(find.trim().toLowerCase()))
  const open = k ?? (narrow ? undefined : list.data?.[0]?.key)
  return (
    <>
      <PageHeader title="Prompts" description={list.data?.length ? `${plural(list.data.length, 'prompt')}. A saved change is a new version, and runs use it once the workflow is deployed.` : 'What the AI is told at each step.'} breadcrumbs={narrow && k ? [{ label: 'All prompts', href: '#/prompts' }] : undefined} />
      <Async state={list} what="the prompts" rows={6}>{() => !list.data!.length ? (
        <Section><EmptyState title="No prompts yet" action={<LinkButton href="#/workflows">Go to Workflows</LinkButton>}>A prompt appears here when a workflow that uses it is deployed.</EmptyState></Section>
      ) : (
        <div className="pr-layout">
          {!(narrow && k) && (
            <nav className="pr-list" aria-label="Prompts">
              {list.data!.length > 8 && <SearchBox label="Search prompts" placeholder="Search" value={find} onChange={setFind} />}
              {items.map((p) => {
                const live = versionInUse(uses.data?.[p.key] ?? []) ?? p.live
                return (
                  <a key={p.key} href={promptLink(p.key)} aria-current={p.key === open ? 'page' : undefined}>
                    <b>{p.key}</b>
                    <span className="small muted">{boxesOf(uses.data?.[p.key]) || 'Not in a deployed workflow'}</span>
                    <span className="small muted">{[live !== null && `version ${live} live`, p.draft !== null && p.draft !== live && `version ${p.draft} draft`, p.customers > 0 && plural(p.customers, 'customer text')].filter(Boolean).join(', ')}</span>
                  </a>
                )
              })}
              {!items.length && <p className="small muted">No prompt has that in its name.</p>}
            </nav>
          )}
          {open && <OnePrompt key={open} k={open} uses={uses.data?.[open] ?? []} />}
        </div>
      )}</Async>
    </>
  )
}
const boxesOf = (uses?: PromptUse[]) => {
  const lines = linesOfUse(uses ?? [])
  const steps = [...new Set(lines.map((u) => u.boxes))]
  // the same step in two workflows is named once
  return steps.map((s) => `${s}, in ${lines.filter((u) => u.boxes === s).map((u) => u.workflow).join(' and ')}`).join('. ')
}

function OnePrompt({ k, uses }: { k: string; uses: PromptUse[] }) {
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
  const place = uses.find((u) => u.label === 'live') ?? uses[0]
  const at = { workflow: place?.workflow, nodeId: place?.boxes[0]?.id }
  const people = [
    ...(customers.data?.customers ?? []).filter((c) => c.active || c.id === who || texts.data?.some((t) => t.customer === c.id)),
    ...(texts.data ?? []).filter((t) => t.name === null).map((t) => ({ id: t.customer, name: t.customer })),
  ]
  const reload = () => { p.reload(); texts.reload() }
  return (
    <section className="pr-work" aria-label={k}>
      <header className="pr-head">
        <div className="col" style={{ gap: 2 }}>
          <h2>{k}</h2>
          {linesOfUse(uses).map((u) => <span key={u.workflow} className="small muted">{u.boxes} in <a href={`#/workflow/${encodeURIComponent(u.workflow)}`}>{u.workflow}</a>: {u.versions}</span>)}
        </div>
        {!hosted && place && <LinkButton icon="play" href={playgroundLink(place.workflow, { step: place.boxes[0]?.id })}>Try a change</LinkButton>}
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
