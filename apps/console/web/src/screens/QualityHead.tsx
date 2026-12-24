import type { ReactNode } from 'react'
import { go } from '../api'
import { PageHeader, Tabs } from '../ui'

/** Judges, prompt proposals and corrections are views of one thing, quality: the same title and tabs, and one line that says how it stands. */
export function QualityHead({ tab, says, actions }: { tab: 'judges' | 'proposals' | 'feedback'; says?: ReactNode; actions?: ReactNode }) {
  return (
    <>
      <PageHeader title="Quality" description={says ?? null} actions={actions} />
      <Tabs label="Quality" value={tab} onChange={(t) => go(`/${t}`)} tabs={[['judges', 'Judges'], ['proposals', 'Prompt proposals'], ['feedback', 'Corrections']]} />
    </>
  )
}
