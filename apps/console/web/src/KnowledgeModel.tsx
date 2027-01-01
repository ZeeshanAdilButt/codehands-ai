import type { ComponentProps } from 'react'
import { useGet } from './api'
import { modelLabel, useLocalModels } from './RunWith'
import { costOf, type Work } from './knowledge'
import { usd } from './operate-ui'
import { Select } from './ui'

interface Priced { name: string; provider: string; enabled: boolean; inputPerMTok: number; outputPerMTok: number }

/** The models a knowledge base can ask. Practice answers are left out: they know nothing of the documents. */
export function useAskable() {
  const local = useLocalModels()
  const priced = (useGet<Priced[]>('/v1/models').data ?? []).filter((m) => m.enabled && m.provider !== 'fake')
  return {
    names: [...new Set([...local, ...priced.map((m) => m.name)])],
    /** "about $0.02", or why there is no price. */
    price: (model: string, w: Work) => { const c = costOf(w, priced.find((m) => m.name === model)); return c === undefined ? (local.includes(model) ? 'on your own plan' : 'at a price that is not known here') : c && c < 0.0001 ? 'less than $0.0001' : `about ${usd(c)}` },
  }
}

type Props = Omit<ComponentProps<typeof Select>, 'value' | 'onChange'> & { value: string; names: string[]; none: string; onChange: (v: string) => void }
/** The rest goes to the select: a `Field` gives it its name that way. */
export function ModelSelect({ value, names, none, onChange, ...rest }: Props) {
  return <Select {...rest} value={value} onChange={(e) => onChange(e.target.value)}><option value="">{none}</option>{[...new Set([...names, ...(value ? [value] : [])])].map((m) => <option key={m} value={m}>{modelLabel(m)}</option>)}</Select>
}
