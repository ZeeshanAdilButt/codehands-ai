import { useState } from 'react'
import { useGet } from '../api'
import { PromptEditor } from '../PromptEditor'
import { PageHead } from '../ui'
import { Async, EmptyState, ScrollTable, Section, Tag, TextDiff, WorkflowSelect, ago, exact, num, pct, short, usd, useQuery } from '../operate-ui'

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
  return <Tag tone={good ? 'g' : 'b'}>{d > 0 ? '+' : '-'}{fmt(Math.abs(d))}</Tag>
}

/**
 * One row per version of a prompt, newest first, with what that version did: live runs that used it, how many passed
 * without a person changing the result, retries, review corrections, tokens and cost per run, and the test score of the
 * deployments that pin it. A small tag shows the change against the version below it.
 */
export function VersionMetricsTable({ k, versions, compact }: { k: string; versions: VersionMetrics[]; /** For a narrow drawer: no notes and no token column. */ compact?: boolean }) {
  if (!versions.length) return <p className="muted small">No version of <code>{k}</code> is saved yet.</p>
  return (
    <ScrollTable label={`Numbers per version of ${k}`}>
      <table className="op-table">
        <thead><tr><th>Version</th><th className="r">Runs</th><th className="r">Pass rate</th><th className="r">{compact ? 'Retries' : 'Retries per run'}</th><th className="r">{compact ? 'Corrected' : 'Corrected by a person'}</th><th className="r">Test score</th>{!compact && <th className="r">Avg tokens</th>}<th className="r">Avg cost</th></tr></thead>
        <tbody>
          {versions.map((v, i) => {
            const prev = versions[i + 1]
            const t = v.testDeployments.at(-1)
            return (
              <tr key={v.versionId}>
                <td><span className="col" style={{ gap: 2 }}><b>v{v.version}</b><span className="row" style={{ gap: 4 }}>{v.labels.map((l) => <Tag key={l} tone={l === 'live' ? 'g' : undefined}>{l}</Tag>)}</span><span className="small muted" title={`${exact(v.createdAt)}${v.note ? `: ${v.note}` : ''}`}>{ago(v.createdAt)}</span>{v.note && !compact && <span className="small muted op-wrap" style={{ maxWidth: 220 }}>{v.note}</span>}</span></td>
                <td className="r op-num">{num(v.runs)}{v.handedOff ? <div className="small muted">{v.handedOff} to a person</div> : null}</td>
                <td className="r op-num">{pct(v.passRate)} {delta(v.passRate, prev?.passRate, true, (n) => pct(n))}</td>
                <td className="r op-num">{v.retriesPerRun === null ? '-' : v.retriesPerRun.toFixed(2)} {delta(v.retriesPerRun, prev?.retriesPerRun, false, (n) => n.toFixed(2))}</td>
                <td className="r op-num">{pct(v.reviewCorrectionRate)} {delta(v.reviewCorrectionRate, prev?.reviewCorrectionRate, false, (n) => pct(n))}</td>
                <td className="r op-num">{t ? <span title={`deployment ${short(t.bundleId)}, the first that used this version: ${t.passedCases} of ${t.cases} cases pass${v.testDeployments.length > 1 ? `. Also in ${v.testDeployments.slice(0, -1).map((x) => `${short(x.bundleId)} (${pct(x.score)})`).join(', ')}` : ''}`}>{pct(t.score)} <span className="small muted">({t.passedCases}/{t.cases})</span></span> : <span className="muted small">not scored</span>} {delta(v.testScore, prev?.testScore, true, (n) => pct(n))}</td>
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

/** Quality > Prompts: every prompt key of a workflow with its versions and their numbers, and what changed in the wording. */
export function Prompts() {
  const Q = useQuery()
  const wf = Q.get('workflow') ?? ''
  const m = useGet<KeyMetrics[]>(`/v1/prompt-metrics${wf ? `?workflow=${encodeURIComponent(wf)}` : ''}`)
  const [open, setOpen] = useState<string>()
  const [editing, setEditing] = useState<string>()
  return (
    <>
      <PageHead title="Prompts" sub="Every version of every prompt and what it did: live runs of the last 90 days, how many passed without a person changing the result, retries, review corrections, tokens, cost and the test score of the deployments that use it.">
        <WorkflowSelect value={wf} onChange={(v) => Q.set({ workflow: v || undefined })} anyLabel="All workflows" />
      </PageHead>
      <Async state={m} what="the prompt numbers" rows={6}>{() => m.data!.length === 0 ? (
        <Section><EmptyState title="No prompts yet">Prompts appear when a workflow is deployed. Their numbers fill in as runs use them and as deployments are scored on the tests.</EmptyState></Section>
      ) : (
        <>
          {m.data!.map((k) => (
            <Section key={k.key} flush id={`p-${k.key}`} title={<code>{k.key}</code>} hint={`${k.versions.length} version${k.versions.length === 1 ? '' : 's'}. Pass rate: the box finished, did not hand the work to a person, and no review changed a field it produced. Live runs of the last 90 days only. Test score: the golden set on the first deployment that used the version.`}
              actions={<>
                <button className="sm" aria-expanded={editing === k.key} onClick={() => setEditing(editing === k.key ? undefined : k.key)}>{editing === k.key ? 'Close the text' : 'Edit, history, customers'}</button>
                {k.versions.length > 1 && <button className="sm" aria-expanded={open === k.key} onClick={() => setOpen(open === k.key ? undefined : k.key)}>{open === k.key ? 'Hide the wording' : 'What changed in the wording'}</button>}
              </>}>
              <VersionMetricsTable k={k.key} versions={k.versions} />
              {editing === k.key && <div style={{ padding: 'var(--s3)' }}><PromptEditor k={k.key} onSaved={m.reload} /></div>}
              {open === k.key && <Wording k={k.key} />}
            </Section>
          ))}
        </>
      )}</Async>
    </>
  )
}

function Wording({ k }: { k: string }) {
  const p = useGet<{ versions: { id: string; version: number; text: string }[] }>(`/v1/prompts/${encodeURIComponent(k)}`)
  return (
    <Async state={p} what="the wording" rows={3}>{() => (
      <div className="col" style={{ padding: 'var(--s3)' }}>
        {p.data!.versions.slice(0, -1).map((v, i) => (
          <div key={v.id} className="col" style={{ gap: 'var(--s1)' }}><b>Version {p.data!.versions[i + 1].version} to version {v.version}</b><TextDiff a={p.data!.versions[i + 1].text} b={v.text} /></div>
        ))}
      </div>
    )}</Async>
  )
}
