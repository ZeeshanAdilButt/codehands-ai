import { useGet, when } from '../api'
import { cellText, dataLink, systemName } from '../data-view'
import { Async, EmptyState, ScrollTable, Tag, plural, useNarrow, useQuery } from '../operate-ui'
import { Readable } from '../Readable'
import { Icon, LinkButton, Notice, PageHeader } from '../ui'
import { useWorkflowNames } from '../workflow-names'

interface Step { workflow: string; id: string; label: string }
interface Use extends Step { op: 'read' | 'write'; calls: number; last: string | null }
interface Table { name: string; columns: { name: string; type: string }[] | null; uses: Use[] }
interface System { name: string | null; kind: string; practice: boolean; readOnly: boolean; note?: string; steps: Step[]; tables: Table[] }
interface Rows { from: 'own' | 'practice' | 'runs'; columns: string[]; rows: { values: Record<string, unknown>; run?: string; workflow?: string; at?: string; env?: string }[]; more: boolean }

const title = (s: System) => (s.name === null ? 'Your own tables' : s.name)

/** The systems on the left, each with its tables; on the right the rows of one table and the steps that read and write it. */
export function Data() {
  const { q: Q } = useQuery()
  const narrow = useNarrow()
  const d = useGet<{ systems: System[]; calls: number; limit: number }>('/v1/data')
  const asked = Q.get('table') !== null || Q.get('system') !== null
  return (
    <>
      <PageHeader title="Data" description="The tables your workflows read and write, and which step does it." breadcrumbs={narrow && asked ? [{ label: 'All tables', href: '#/data' }] : undefined} />
      <Async state={d} what="the tables" rows={6}>{() => {
        const systems = d.data!.systems
        const places = systems.flatMap((system) => system.tables.map((table) => ({ system, table })))
        if (!systems.length) return <EmptyState title="No system is connected" action={<LinkButton href="#/connections">Connections</LinkButton>}>The tables of a system show here once a workflow uses it.</EmptyState>
        const system = asked ? systems.find((s) => (s.name ?? null) === Q.get('system')) : undefined
        const at = asked ? places.find((p) => p.system === system && p.table.name === Q.get('table')) : narrow ? undefined : places.find((p) => p.table.uses.length) ?? places[0]
        return (
          <div className="pr-layout">
            {(!narrow || !asked) && (
              <nav className="pr-list" aria-label="Tables by system">
                {systems.map((s) => (
                  <section key={s.name ?? ''} aria-label={title(s)}>
                    <h2><Icon name={s.name === null ? 'database' : 'plug'} size={14} />{title(s)}{s.practice && <Tag>practice</Tag>}</h2>
                    {s.tables.map((t) => <a key={t.name} href={dataLink(s.name, t.name)} aria-current={at?.table === t ? 'page' : undefined}><b>{t.name}</b><span className="small muted">{useWords(t)}</span></a>)}
                    {!s.tables.length && <p className="small muted">{s.note ?? (s.steps.length ? 'Its tables show after the first run.' : 'No workflow uses it.')}</p>}
                  </section>
                ))}
              </nav>
            )}
            {at ? <OneTable key={`${at.system.name} ${at.table.name}`} system={at.system} table={at.table} /> : asked && <p className="muted">No run has used this table lately.</p>}
          </div>
        )
      }}</Async>
    </>
  )
}

function useWords(t: Table) {
  const n = (op: Use['op']) => new Set(t.uses.filter((u) => u.op === op).map((u) => `${u.workflow} ${u.id}`)).size
  return [n('write') && `${plural(n('write'), 'step')} ${n('write') === 1 ? 'writes' : 'write'}`, n('read') && `${plural(n('read'), 'step')} ${n('read') === 1 ? 'reads' : 'read'}`].filter(Boolean).join(', ') || 'not used yet'
}

const FROM = {
  own: 'A table of this workspace, kept in its own database.',
  practice: 'A practice table inside this app. No real system is read.',
}

function OneTable({ system, table }: { system: System; table: Table }) {
  const { nameOf, hrefOf } = useWorkflowNames()
  const rows = useGet<Rows>(`/v1/data/rows?${new URLSearchParams({ ...(system.name === null ? {} : { system: system.name }), table: table.name })}`)
  const r = rows.data
  const envs = new Set(r?.rows.map((x) => x.env))
  return (
    <section className="pr-work" aria-label={table.name}>
      <header className="pr-head">
        <div className="col" style={{ gap: 2 }}>
          <h2>{table.name}</h2>
          <span className="small muted">In {systemName(system.name)}. {r && (r.from === 'runs' ? `What your runs wrote to this ${system.practice ? 'practice system' : 'system'}, newest first. ${system.practice ? '' : 'The system itself is not asked.'}` : FROM[r.from])}</span>
        </div>
      </header>
      <div className="data-uses">
        <Uses words="Written by" uses={table.uses.filter((u) => u.op === 'write')} />
        <Uses words="Read by" uses={table.uses.filter((u) => u.op === 'read')} />
        {table.columns && <p><b>Columns</b> {table.columns.map((c, i) => <span key={c.name}>{i > 0 && ', '}{c.name} <span className="muted">{c.type}</span></span>)}</p>}
        {!table.uses.length && <p className="small muted">{system.steps.length ? <>No run has used it yet. Steps that use {systemName(system.name)}: {system.steps.map((s, i) => <span key={`${s.workflow} ${s.id}`}>{i > 0 && ', '}<a href={hrefOf(s.workflow)}>{s.label}</a> in {nameOf(s.workflow)}</span>)}.</> : 'No step has used it yet.'}</p>}
      </div>
      <Async state={rows} what="the rows" rows={5}>{() => !r!.rows.length ? (
        r!.from === 'runs' ? <Notice>Your latest runs wrote nothing here. Rows this table already has stay in {systemName(system.name)}.</Notice> : <p className="muted">The table is empty.</p>
      ) : (
        <>
          <ScrollTable label={`Rows of ${table.name}`}>
            <table className="op-table">
              <thead><tr>{r!.columns.map((c) => <th key={c}>{c}</th>)}{envs.size > 1 && <th>Environment</th>}{r!.from === 'runs' && <><th>Written</th><th>Run</th></>}</tr></thead>
              <tbody>
                {r!.rows.map((x, i) => (
                  <tr key={i}>
                    {r!.columns.map((c) => { const v = x.values[c]; return <td key={c}>{v !== null && typeof v === 'object' ? <details><summary>{cellText(v)}</summary><Readable value={v} plain /></details> : cellText(v)}</td> })}
                    {envs.size > 1 && <td>{x.env}</td>}
                    {r!.from === 'runs' && <><td>{when(x.at)}</td><td><a href={`#/runs/${x.run}`}>{x.workflow && nameOf(x.workflow)}</a></td></>}
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollTable>
          <p className="small muted">{r!.more ? `The first ${r!.rows.length} rows.` : plural(r!.rows.length, 'row')}</p>
        </>
      )}</Async>
    </section>
  )
}

function Uses({ words, uses }: { words: string; uses: Use[] }) {
  const { nameOf, hrefOf } = useWorkflowNames()
  return !uses.length ? null : (
  <p><b>{words}</b> {uses.map((u, i) => <span key={`${u.workflow} ${u.id}`}>{i > 0 && ', '}<a href={hrefOf(u.workflow)}>{u.label}</a> <span className="muted">in {nameOf(u.workflow)}</span></span>)}</p>
  )
}
