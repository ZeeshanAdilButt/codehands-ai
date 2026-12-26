import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

/**
 * The sample workspace starts with the blueprint's version live, and ships a folder of the same workflow. Deploying the
 * folder must not take a check away from what is live.
 */
const root = join(import.meta.dirname, '..')
const read = (path: string) => readFileSync(join(root, path), 'utf8')
const live = parse(read('blueprints/order-intake/workflow.yaml')).nodes
const folder = parse(read('clients/demo-shop/northwind-supplies/workflow.yaml')).nodes
const plan = JSON.parse(read('clients/demo-shop/northwind-supplies/spec.json'))

describe('the sample order workflow folder', () => {
  it('checks what the live version checks, and tells the reviewer why', () => {
    expect(folder.safe.config.checks).toEqual(live.safe.config.checks)
    expect(folder.desk.in).toEqual(live.desk.in)
  })
  it('has the same in its saved plan', () => {
    const step = (id: string) => (plan.steps ?? plan.nodes).find((s: { id: string }) => s.id === id)
    expect(step('safe').config.checks).toEqual(live.safe.config.checks)
    expect(step('desk').inputs).toEqual(live.desk.in)
  })
})
