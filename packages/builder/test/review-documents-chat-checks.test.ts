import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { ScriptedProvider } from '@ap/ai-providers'
import { createRegistry } from '@ap/components'
import { blueprintComponents, blueprints } from '../../../blueprints/index.ts'
import {
  applyPatch, catalogOf, emptySpec, generateClientFiles, newInterview, specFromBlueprint, takeTurn,
  type InterviewState, type ProcessSpec,
} from '../src/index.ts'

/**
 * Review of the checks in code of section 10: what a model that breaks a rule can still get past them.
 *
 * Each test sends what such a model would send and expects the builder to refuse it (the reply then goes back to the
 * model with the reason), or, where the design leaves the way open, to carry it through to the files. Every model here
 * is scripted. Nothing asks a real model.
 */
const registry = createRegistry()
for (const d of blueprintComponents()) if (!registry.has(d.name)) registry.register(d)
const catalog = catalogOf(registry)
const at = () => new Date('2026-01-01T00:00:00Z')
const fresh = () => newInterview({ id: 'r1', client: 'Review', now: at })
const turn = (text: string, reply: object, from: InterviewState = fresh()) => takeTurn(from, { text }, { provider: new ScriptedProvider([reply]), catalog, now: at })
const filesOf = (spec: ProcessSpec) => Object.fromEntries(generateClientFiles(spec, catalog).files.map((f) => [f.path, f.content]))
const workflowOf = (spec: ProcessSpec) => generateClientFiles(spec, catalog).ir

const CHAT_STEPS = [
  { id: 'answer', label: 'Answer', kind: 'agent', use: 'agents/assistant', purpose: 'Answers from the help articles.' },
]
const ARTICLES = { name: 'help-articles', title: 'Help articles', why: 'Every answer comes from them.', audience: 'customers' }
const HELP_DESK = { name: 'help-desk', title: 'Help desk', why: 'Customers ask it how the product works.', knowledge: ['help-articles'], show: { customer: 'quotes', admin: 'full' }, showWhy: 'The articles are written for customers.' }

describe('the decision says "no documents" and the workflow reads a collection all the same', () => {
  const CLAIMS = {
    say: 'A claim that comes in is held against your policy wordings.',
    spec_patch: {
      name: 'claim-check', title: 'Claim check', summary: 'Checks a claim against the policy wordings.',
      trigger: { kind: 'email', description: 'A claim arrives by email' },
      steps: [
        { id: 'find_rules', label: 'Find the rules', kind: 'code', use: 'code/search-knowledge', purpose: 'Looks up the policy wordings.', config: { base: 'policy-wordings' }, inputs: { question: '$.trigger.subject' } },
      ],
      needs: { documents: false, assistant: false, api: false, why: 'A claim comes in and ends in a decision. Nobody chats.' },
    },
  }

  it('a search box that names a collection the spec does not have is refused', () => {
    expect(() => applyPatch(emptySpec(), CLAIMS.spec_patch)).toThrow(/policy-wordings/)
  })

  it('the owner is not told "no collection of documents" about a workflow that searches one', async () => {
    // a reply the checks let through is taken at once, so the one scripted reply is enough
    const s = await turn('Claims come in by email and are checked against our policy wordings.', CLAIMS).catch(() => undefined)
    const told = s?.messages.at(-1)?.text ?? ''
    const searches = !!s && Object.values(workflowOf(s.spec).nodes).some((n) => n.use === 'code/search-knowledge')
    expect(told.includes('no collection of documents') && searches, `the owner read: ${told}`).toBe(false)
  })
})

describe('a chat that is not called a chat', () => {
  it('the chat trigger under another kind still goes with an assistant', () => {
    // isChat reads only trigger.kind; the chat trigger can also be named by "use"
    expect(() => applyPatch(emptySpec(), {
      name: 'help-chat', trigger: { kind: 'api', use: 'triggers/chat', description: 'A customer writes in the chat' }, steps: CHAT_STEPS,
      needs: { documents: false, assistant: false, api: false, why: 'Nothing is needed here, says the model.' },
    })).toThrow(/assistant/)
  })

  it('an assistant box in a process without an assistant is refused', () => {
    expect(() => applyPatch(emptySpec(), {
      name: 'order-intake', trigger: { kind: 'email', description: 'An order arrives by email' }, steps: CHAT_STEPS,
      needs: { documents: false, assistant: false, api: false, why: 'An order comes in and is read. Nobody chats.' },
    })).toThrow(/assistant/)
  })

  it('a chat trigger with an assistant and no assistant box is refused: nothing would answer', () => {
    expect(() => applyPatch(emptySpec(), {
      name: 'help-chat', trigger: { kind: 'chat', description: 'A customer writes in the chat' },
      steps: [{ id: 'note', label: 'Write it down', kind: 'code', purpose: 'Keeps the message.' }],
      needs: { documents: true, assistant: true, api: false, why: 'Customers ask in their own words and the answers are in the help articles.' },
      knowledge: [ARTICLES], assistants: [HELP_DESK],
    })).toThrow(/agents\/assistant|assistant box|answer/)
  })
})

describe('a system that started from the ready-made help center chat (the spec then has the chat trigger under the kind "api")', () => {
  // the blueprint as it is in the library: its workflow starts with triggers/chat
  const blueprint = blueprints.find((b) => b.meta.name === 'help-center-assistant')!
  const started = () => specFromBlueprint(blueprint as never, catalog)
  const withAssistant = () => applyPatch(started(), {
    needs: { documents: true, assistant: true, api: false, why: 'Customers ask in their own words and the answers are in the help articles.' },
    knowledge: [ARTICLES], assistants: [HELP_DESK],
  })

  it('is the shape a blueprint gives: the chat trigger, and not the kind "chat"', () => {
    expect(started().trigger).toMatchObject({ kind: 'api', use: 'triggers/chat' })
    expect(started().steps.some((s) => s.use === 'agents/assistant')).toBe(true)
  })

  it('the assistant the builder adds runs the workflow of the folder, which is the chat', () => {
    const entry = (parseYaml(filesOf(withAssistant())['assistants.yaml']!) as { assistants: { name: string; workflow: string }[] }).assistants[0]!
    expect(entry.workflow).toBe(started().name)
  })

  it('the README does not say that the assistant gets a workflow of its own', () => {
    expect(filesOf(withAssistant())['README.md']).not.toContain('on a workflow of its own')
  })
})

describe('what an assistant may read', () => {
  const base = { name: 'order-intake', trigger: { kind: 'email', description: 'An order arrives by email' }, steps: [{ id: 'read_order', label: 'Read the order', kind: 'code', purpose: 'Reads the order lines.' }] }

  it('a tool that does not exist does not count as something to read', () => {
    expect(() => applyPatch(emptySpec(), {
      ...base,
      needs: { documents: false, assistant: true, api: false, why: 'Staff ask about open orders in their own words.' },
      assistants: [{ name: 'order-desk', title: 'Order desk', why: 'Staff ask it about open orders.', tools: ['no-such-tool'], show: { customer: 'none', admin: 'full' }, showWhy: 'Only staff use it.' }],
    })).toThrow(/no-such-tool|tool/)
  })

  it('a tool that writes rows is refused for an assistant customers talk to, or the owner is told about it', () => {
    // table-update is a tool of the platform that changes rows; the assistant box lets it through on the tables of the assistant
    let spec: ProcessSpec | undefined
    try {
      spec = applyPatch(emptySpec(), {
        ...base,
        needs: { documents: false, assistant: true, api: true, why: 'Customers ask the shop site about their orders in their own words.' },
        assistants: [{ name: 'order-desk', title: 'Order desk', why: 'Customers ask it about their orders.', tables: ['orders'], tools: ['table-update'], show: { customer: 'none', admin: 'full' }, showWhy: 'Rows are not shown as sources.', api: true, apiWhy: 'The shop site calls it.' }],
      })
    } catch {
      return // refused with a reason: fine
    }
    expect(filesOf(spec)['README.md'], 'the README of the folder is where the owner reads what the assistant may do').toMatch(/table-update|change rows|write/i)
  })
})

describe('an assistant with a table the workspace does not have yet (every new workspace)', () => {
  const intake = {
    name: 'order-intake', title: 'Order intake', summary: 'Reads orders from email.',
    trigger: { kind: 'email', description: 'An order arrives by email' },
    steps: [{ id: 'read_order', label: 'Read the order', kind: 'code', purpose: 'Reads the order lines.' }],
    needs: { documents: false, assistant: true, api: false, why: 'Staff ask about open orders in their own words. The answers are rows of the orders table, not texts.' },
  }
  const desk = { name: 'order-desk', title: 'Order desk', why: 'Staff ask it about open orders.', show: { customer: 'none', admin: 'full' }, showWhy: 'Only staff use it.' }

  it('a model that does what the check tells it is not refused by another check', async () => {
    const first = { say: 'Staff can ask about open orders.', spec_patch: { ...intake, assistants: [{ ...desk, tables: ['orders'] }] } }
    // what the refusal used to ask for, to the letter: the name taken out, and a note that the owner makes the table first
    const second = { say: 'Staff can ask about open orders once the orders table is made.', spec_patch: { ...intake, assistants: [desk], facts: { notes: ['The owner has to make the table "orders" first. Then the assistant "order-desk" can read it.'] } } }
    const provider = new ScriptedProvider([first, second])
    const s = await takeTurn(fresh(), { text: 'Orders come in by email. Staff also want to ask which orders are open.' }, { provider, catalog, now: at, facts: { tables: [] } }).catch((e: Error) => e)
    // The fix took the circle away at its start: a table that is not there yet is no longer refused, so no check tells
    // the model to take the name out (this line held the old sentence of that refusal, which is gone). The first reply
    // is taken, the table stays in the spec for the setup to wait for, and the owner is told to make it.
    expect(s instanceof Error ? s.message : 'taken', 'the reply that names the table').toBe('taken')
    expect(provider.calls).toHaveLength(1)
    const state = s as InterviewState
    expect(state.spec.assistants?.[0]?.tables).toEqual(['orders'])
    expect(state.messages.at(-1)!.text).toContain('The assistant "order-desk" reads the table "orders", which this workspace does not have yet')
  })
})

describe('a setting of a collection that the spec does not know', () => {
  const patch = {
    name: 'contract-mail', trigger: { kind: 'email', description: 'A question arrives by email' },
    steps: [{ id: 'find', label: 'Find the clauses', kind: 'code', use: 'code/search-knowledge', config: { base: 'acme-contracts' }, inputs: { question: '$.trigger.subject' } }],
    needs: { documents: true, assistant: false, api: false, why: 'The answers are in the contracts of one customer.' },
    // the model means: this collection belongs to the customer "acme" (the blueprint entry has this very key)
    knowledge: [{ name: 'acme-contracts', title: 'Contracts of Acme', why: 'What was agreed with Acme.', audience: 'staff', customer: 'acme' }],
  }

  it('is refused, or reaches knowledge.yaml: it is not dropped without a word', () => {
    let spec: ProcessSpec | undefined
    try {
      spec = applyPatch(emptySpec(), patch)
    } catch {
      return // refused with a reason: fine
    }
    const entry = (parseYaml(filesOf(spec)['knowledge.yaml']!) as { knowledge: Record<string, unknown>[] }).knowledge[0]!
    expect(entry.customer ?? entry.per_customer, `the collection would be made for every customer of the workspace: ${JSON.stringify(entry)}`).toBeTruthy()
  })
})

describe('routes for other products', () => {
  it('a collection with api on needs a reason that names who calls, as an assistant does', () => {
    expect(() => applyPatch(emptySpec(), {
      name: 'claim-check', trigger: { kind: 'email', description: 'A claim arrives by email' },
      steps: [{ id: 'find_rules', label: 'Find the rules', kind: 'code', use: 'code/search-knowledge', config: { base: 'policy-wordings' }, inputs: { question: '$.trigger.subject' } }],
      // nothing in the description says that another product calls in, and no reason is given anywhere
      needs: { documents: true, assistant: false, api: true, why: 'The decision rests on the policy wordings.' },
      knowledge: [{ name: 'policy-wordings', title: 'Policy wordings', why: 'A claim is decided by its wording.', audience: 'staff', api: true }],
    })).toThrow(/api/)
  })
})
