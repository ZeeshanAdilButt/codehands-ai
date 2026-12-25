import { modelLabel } from '../RunWith'
import { Button, Field, Input, Select } from '../ui'

export type ModelPolicyUI =
  | { strategy: 'fallback'; models: string[] }
  | { strategy: 'cascade'; tiers: { model: string; maxTries: number }[] }
  | { strategy: 'route'; rules: { when: { promptCharsGt?: number; customer?: string }; model: string }[]; default: string; fallback?: string[] }
  | { strategy: 'consensus'; models: string[]; judge?: string; mode: 'majority' | 'unanimous' }

export type ModelSpecUI = string | ModelPolicyUI

export function specStrategy(spec: ModelSpecUI | undefined): 'single' | ModelPolicyUI['strategy'] {
  if (!spec || typeof spec === 'string') return 'single'
  return spec.strategy
}

export function modelsUsedInSpec(spec: ModelSpecUI | undefined): string[] {
  if (!spec) return []
  if (typeof spec === 'string') return spec ? [spec] : []
  if (spec.strategy === 'fallback') return spec.models
  if (spec.strategy === 'cascade') return spec.tiers.map((t) => t.model)
  if (spec.strategy === 'route') return [...spec.rules.map((r) => r.model), spec.default, ...(spec.fallback ?? [])]
  return [...spec.models, ...(spec.judge ? [spec.judge] : [])]
}

export function defaultPolicyFor(strategy: 'single' | ModelPolicyUI['strategy'], models: string[]): ModelSpecUI {
  const first = models[0] ?? ''
  const second = models[1] ?? first
  if (strategy === 'single') return first
  if (strategy === 'fallback') return { strategy: 'fallback', models: [first, ...(second ? [second] : [])] }
  if (strategy === 'cascade') return { strategy: 'cascade', tiers: [{ model: first, maxTries: 1 }, ...(second ? [{ model: second, maxTries: 1 }] : [])] }
  if (strategy === 'route') return { strategy: 'route', rules: [{ when: { promptCharsGt: 4000 }, model: second }], default: first }
  return { strategy: 'consensus', models: [first, second || first], mode: 'majority' }
}

function move<T>(arr: T[], i: number, dir: -1 | 1): T[] {
  const j = i + dir
  if (j < 0 || j >= arr.length) return arr
  const copy = [...arr]
  ;[copy[i], copy[j]] = [copy[j], copy[i]]
  return copy
}

/**
 * Visual editor for a box's `ModelSpec` (`string | ModelPolicy`): single model, fallback chain,
 * attempt cascade, rule-based router, or multi-model consensus.
 */
export function ModelPolicyEditor({
  value,
  models,
  onChange,
  allowKeepSame,
  keepLabel,
}: {
  value: ModelSpecUI | undefined
  models: string[]
  onChange: (next: ModelSpecUI | undefined) => void
  allowKeepSame?: boolean
  keepLabel?: string
}) {
  const strat = value === undefined ? 'keep' : specStrategy(value)
  const pick = (next: string) => {
    if (next === 'keep') return onChange(undefined)
    onChange(defaultPolicyFor(next as 'single' | ModelPolicyUI['strategy'], models))
  }

  return (
    <div className="col" style={{ gap: 'var(--s2)' }}>
      <Field label="Model strategy">
        <Select value={strat} onChange={(e) => pick(e.target.value)}>
          {allowKeepSame && <option value="keep">{keepLabel ?? 'Same as before'}</option>}
          <option value="single">Single model</option>
          <option value="fallback">Fallback chain (try in order)</option>
          <option value="cascade">Attempt cascade (escalate on retry)</option>
          <option value="route">Rule-based router (by prompt length / customer)</option>
          <option value="consensus">Consensus (vote or judge across models)</option>
        </Select>
      </Field>

      {typeof value === 'string' && (
        <Field label="Model">
          <Select value={value} onChange={(e) => onChange(e.target.value)}>
            {!models.includes(value) && value && <option value={value}>{modelLabel(value)}</option>}
            {models.map((m) => <option key={m} value={m}>{modelLabel(m)}</option>)}
          </Select>
        </Field>
      )}

      {value && typeof value === 'object' && value.strategy === 'fallback' && (
        <div className="col" style={{ gap: 'var(--s1)' }}>
          <span className="small muted">Models tried in order until one succeeds:</span>
          {value.models.map((m, i) => (
            <div key={i} className="row" style={{ gap: 'var(--s1)' }}>
              <Select value={m} onChange={(e) => { const list = [...value.models]; list[i] = e.target.value; onChange({ strategy: 'fallback', models: list }) }}>
                {models.map((x) => <option key={x} value={x}>{modelLabel(x)}</option>)}
              </Select>
              <Button size="sm" disabled={i === 0} onClick={() => onChange({ strategy: 'fallback', models: move(value.models, i, -1) })}>Up</Button>
              <Button size="sm" disabled={i === value.models.length - 1} onClick={() => onChange({ strategy: 'fallback', models: move(value.models, i, 1) })}>Down</Button>
              <Button size="sm" disabled={value.models.length <= 1} onClick={() => onChange({ strategy: 'fallback', models: value.models.filter((_, idx) => idx !== i) })}>Remove</Button>
            </div>
          ))}
          <Button size="sm" onClick={() => onChange({ strategy: 'fallback', models: [...value.models, models[0] ?? ''] })}>Add fallback model</Button>
        </div>
      )}

      {value && typeof value === 'object' && value.strategy === 'cascade' && (
        <div className="col" style={{ gap: 'var(--s1)' }}>
          <span className="small muted">Starts at tier 1; escalates on Harness retry:</span>
          {value.tiers.map((t, i) => (
            <div key={i} className="row" style={{ gap: 'var(--s1)' }}>
              <Select value={t.model} onChange={(e) => { const tiers = [...value.tiers]; tiers[i] = { ...t, model: e.target.value }; onChange({ strategy: 'cascade', tiers }) }}>
                {models.map((x) => <option key={x} value={x}>{modelLabel(x)}</option>)}
              </Select>
              <Input type="number" min={1} style={{ width: 80 }} value={t.maxTries} onChange={(e) => { const tiers = [...value.tiers]; tiers[i] = { ...t, maxTries: Math.max(1, Number(e.target.value) || 1) }; onChange({ strategy: 'cascade', tiers }) }} title="Max tries on this tier" />
              <Button size="sm" disabled={i === 0} onClick={() => onChange({ strategy: 'cascade', tiers: move(value.tiers, i, -1) })}>Up</Button>
              <Button size="sm" disabled={i === value.tiers.length - 1} onClick={() => onChange({ strategy: 'cascade', tiers: move(value.tiers, i, 1) })}>Down</Button>
              <Button size="sm" disabled={value.tiers.length <= 1} onClick={() => onChange({ strategy: 'cascade', tiers: value.tiers.filter((_, idx) => idx !== i) })}>Remove</Button>
            </div>
          ))}
          <Button size="sm" onClick={() => onChange({ strategy: 'cascade', tiers: [...value.tiers, { model: models[0] ?? '', maxTries: 1 }] })}>Add cascade tier</Button>
        </div>
      )}

      {value && typeof value === 'object' && value.strategy === 'route' && (
        <div className="col" style={{ gap: 'var(--s1)' }}>
          <Field label="Default model">
            <Select value={value.default} onChange={(e) => onChange({ ...value, default: e.target.value })}>
              {models.map((x) => <option key={x} value={x}>{modelLabel(x)}</option>)}
            </Select>
          </Field>
          {value.rules.map((r, i) => (
            <div key={i} className="row" style={{ gap: 'var(--s1)' }}>
              <span className="small muted">If chars &gt;</span>
              <Input type="number" min={0} style={{ width: 90 }} value={r.when.promptCharsGt ?? 0} onChange={(e) => { const rules = [...value.rules]; rules[i] = { ...r, when: { ...r.when, promptCharsGt: Number(e.target.value) || 0 } }; onChange({ ...value, rules }) }} />
              <span className="small muted">use</span>
              <Select value={r.model} onChange={(e) => { const rules = [...value.rules]; rules[i] = { ...r, model: e.target.value }; onChange({ ...value, rules }) }}>
                {models.map((x) => <option key={x} value={x}>{modelLabel(x)}</option>)}
              </Select>
              <Button size="sm" onClick={() => onChange({ ...value, rules: value.rules.filter((_, idx) => idx !== i) })}>Remove</Button>
            </div>
          ))}
          <Button size="sm" onClick={() => onChange({ ...value, rules: [...value.rules, { when: { promptCharsGt: 4000 }, model: models[0] ?? '' }] })}>Add route rule</Button>
        </div>
      )}

      {value && typeof value === 'object' && value.strategy === 'consensus' && (
        <div className="col" style={{ gap: 'var(--s1)' }}>
          <div className="row" style={{ gap: 'var(--s2)' }}>
            <Field label="Mode">
              <Select value={value.mode} onChange={(e) => onChange({ ...value, mode: e.target.value as 'majority' | 'unanimous' })}>
                <option value="majority">Majority vote</option>
                <option value="unanimous">Unanimous</option>
              </Select>
            </Field>
            <Field label="Judge model (optional)">
              <Select value={value.judge ?? ''} onChange={(e) => onChange({ ...value, judge: e.target.value || undefined })}>
                <option value="">None (hash vote)</option>
                {models.map((x) => <option key={x} value={x}>{modelLabel(x)}</option>)}
              </Select>
            </Field>
          </div>
          {value.models.map((m, i) => (
            <div key={i} className="row" style={{ gap: 'var(--s1)' }}>
              <Select value={m} onChange={(e) => { const list = [...value.models]; list[i] = e.target.value; onChange({ ...value, models: list }) }}>
                {models.map((x) => <option key={x} value={x}>{modelLabel(x)}</option>)}
              </Select>
              <Button size="sm" disabled={value.models.length <= 2} onClick={() => onChange({ ...value, models: value.models.filter((_, idx) => idx !== i) })}>Remove</Button>
            </div>
          ))}
          <Button size="sm" onClick={() => onChange({ ...value, models: [...value.models, models[0] ?? ''] })}>Add consensus model</Button>
        </div>
      )}
    </div>
  )
}
