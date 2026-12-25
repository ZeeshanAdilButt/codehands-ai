import { dataLink, systemName, touchLines, touchWords, type Touch } from './data-view'
import { Icon } from './ui'

/** Where the data of a step came from and went to, each table a link to its rows. Nothing when the step reached no system. */
export function Touches({ all, step, visit }: { all: Touch[] | undefined; step: string; visit?: number }) {
  const lines = touchLines(all ?? [], step, visit)
  if (!lines.length) return null
  return (
    <ul className="touches" aria-label="Tables this step used">
      {lines.map((t, i) => (
        <li key={i} data-op={t.op} data-outcome={t.outcome}>
          <Icon name="database" size={14} />
          <span>{touchWords(t)} {t.table ? <a href={dataLink(t.system, t.table)}>{t.table}</a> : 'a table'} <span className="muted">in {systemName(t.system)}{t.practice ? ', a practice system' : ''}</span></span>
        </li>
      ))}
    </ul>
  )
}
