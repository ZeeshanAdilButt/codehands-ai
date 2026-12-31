import { useGet } from './api'
import { browserShell } from './browser-shell'
import { practiceIn } from './practice'
import { Notice } from './ui'

/** Says plainly that a run goes to pretend systems, and how to connect the real ones. Shows nothing when none are used. */
export function PracticeNotice({ workflow, bundle, label, env }: { workflow: string; /** The deployment, by id or by label. */ bundle?: string; label?: string; env: 'live' | 'staging' }) {
  const g = useGet<{ ir: unknown }>(`/v1/workflows/${encodeURIComponent(workflow)}/graph?${bundle ? `bundle=${bundle}` : `label=${label ?? 'draft'}`}`)
  const conns = useGet<{ name: string; env: string; kind: string }[]>('/v1/connections')
  const names = practiceIn(conns.data, g.data?.ir, env)
  if (!names.length) return null
  return (
    <Notice tone="warn">
      <b>Pretend {names.length === 1 ? 'system' : 'systems'}: no real order is placed and nothing outside is changed.</b>{' '}
      {names.join(', ')} {names.length === 1 ? 'is a stand-in' : 'are stand-ins'} that came with the blueprint. {browserShell() ? 'Connecting your real systems needs the desktop app or your own server.' : <>To use your real {names.length === 1 ? 'system' : 'systems'}, open{' '}
      <a href="#/connections">Connections</a> and save {names.length === 1 ? 'it' : 'each one'} under the same name, for {env === 'live' ? 'live runs' : 'drafts and tests'}.</>}
    </Notice>
  )
}
