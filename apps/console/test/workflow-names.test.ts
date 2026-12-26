import { describe, expect, it } from 'vitest'
import { workflowHref, workflowName } from '../web/src/workflow-names.ts'

const folders = [{ name: 'northwind-supplies', workflow: 'order-intake' }, { name: 'support-a', workflow: 'triage' }, { name: 'support-b', workflow: 'triage' }, { name: 'half-written', workflow: null }]

describe('the one name of a workflow', () => {
  it('is its folder, and the link opens that folder', () => {
    expect(workflowName(folders, 'order-intake')).toBe('northwind-supplies')
    expect(workflowHref(folders, 'order-intake')).toBe('#/clients/northwind-supplies')
  })
  it('stays the stored name when no folder, or more than one, has the workflow', () => {
    for (const known of [folders, [], undefined]) {
      expect(workflowName(known, 'triage')).toBe('triage')
      expect(workflowHref(known, 'gone away')).toBe('#/workflow/gone%20away')
    }
    expect(workflowHref(folders, 'triage')).toBe('#/workflow/triage')
  })
})
