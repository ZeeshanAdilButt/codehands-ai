import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { ScriptedProvider } from '@ap/ai-providers'
import { blueprintMetaSchema } from '@ap/blueprints'
import { createRegistry } from '@ap/components'
import { CHUNK_WAYS, DEFAULT_SETTINGS, RERANK_MODES, SEARCH_METHODS, STRICTNESS } from '@ap/documents'
import { SOURCE_DETAILS } from '@ap/ports'
import { compileWorkflow } from '@ap/runtime'
import { parseWorkflowYaml } from '@ap/core'
import {
  ADMIN_SEES, ASSISTANT_TOOLS, CUSTOMER_SEES, CUT_WAYS, DEFAULT_CUT, KNOWLEDGE_TOOLS, ProcessSpecSchema, RERANK_WAYS, SEARCH_WAYS, STRICT_LEVELS, SYSTEM_PROMPT, TRIGGER_KINDS, WHEN_TO_USE,
  applyPatch, applyReply, buildTurnPrompt, catalogOf, catalogText, collectionsTaken, diffSpecs, emptySpec, explainError, explainFile, generateClientFiles, madeUpInput, needsProblems, newInterview, parseReply, tablesToMake, takeTurn, workspaceProblems, writeClientFiles,
  type InterviewState, type ProcessSpec, type WorkspaceFacts,
} from '../src/index.ts'
import { SCRIPT_REPLIES } from './fixture.ts'

/**
 * What Ask AI decides about documents, chat assistants and routes for other products, and what comes of each decision.
 * Every model here is scripted: the replies below are what a model that follows the rules would send (or, in the
 * checks, what one that breaks a rule would send). So these tests show what the builder does WITH a decision, that it
 * says it, and that code stops a decision that breaks a rule. They do not show how well a real model decides.
 */
const here = dirname(fileURLToPath(import.meta.url))
const registry = createRegistry()
const catalog = catalogOf(registry)
const at = () => new Date('2026-01-01T00:00:00Z')
const fresh = () => newInterview({ id: 'i1', client: 'Demo', now: at })
const ctx = (replies: object[], facts?: WorkspaceFacts) => {
  const provider = new ScriptedProvider(replies)
  return { provider, catalog, now: at, ...(facts ? { facts } : {}) }
}
/** One turn: what the owner says, what the scripted model answers. */
const turn = (text: string, reply: object, facts?: WorkspaceFacts, from: InterviewState = fresh()) => takeTurn(from, { text }, ctx([reply], facts))
const filesOf = (spec: ProcessSpec) => Object.fromEntries(generateClientFiles(spec, catalog).files.map((f) => [f.path, f.content]))
const lastMessage = (s: InterviewState) => s.messages.at(-1)!
const changeTexts = (s: InterviewState) => (lastMessage(s).changes ?? []).map((c) => c.text)
/** The two files, read the way the setup of a workspace reads them: with the shapes of a blueprint's entries. */
const entriesOf = (files: Record<string, string>) => ({
  knowledge: files['knowledge.yaml'] ? blueprintMetaSchema.shape.knowledge.parse((parseYaml(files['knowledge.yaml']) as { knowledge: unknown }).knowledge) : undefined,
  assistants: files['assistants.yaml'] ? blueprintMetaSchema.shape.assistants.parse((parseYaml(files['assistants.yaml']) as { assistants: unknown }).assistants) : undefined,
})

// ---- the scripted decisions --------------------------------------------------------------------------------------

const CLAIMS = {
  say: 'A claim that comes in is held against your policy wordings before a person sees it.',
  spec_patch: {
    name: 'claim-check', title: 'Claim check', summary: 'Checks a claim against the policy wordings.',
    trigger: { kind: 'email', description: 'A claim arrives by email' },
    steps: [
      { id: 'find_rules', label: 'Find the rules', kind: 'code', use: 'code/search-knowledge', purpose: 'Looks up what the policy wordings say about this claim.', config: { base: 'policy-wordings' }, inputs: { question: '$.trigger.subject' } },
      { id: 'decide', label: 'Decide', kind: 'code', purpose: 'Holds the claim against the rules that were found.', inputs: { rules: '$.nodes.find_rules.passages' } },
    ],
    edges: ['find_rules -> decide'],
    needs: { documents: true, assistant: false, api: false, why: 'The decision rests on the policy wordings, which are many and change every year. Nobody asks in a chat: a claim comes in by email and ends in a decision.' },
    knowledge: [{ name: 'policy-wordings', title: 'Policy wordings', holds: 'The wording of every policy that is sold.', why: 'A claim is decided by what the wording of its policy says.', audience: 'staff' }],
  },
}

const HELP_CHAT = {
  say: 'Customers ask in a chat and get the answer from your help articles.',
  spec_patch: {
    name: 'help-chat', title: 'Help chat', summary: 'Answers customers from the help articles.',
    trigger: { kind: 'chat', description: 'A customer writes in the chat' },
    steps: [
      { id: 'answer', label: 'Answer', kind: 'agent', use: 'agents/assistant', purpose: 'Answers from the help articles.' },
      { id: 'handover', label: 'Does a person take over?', kind: 'decision', use: 'decisions/rules', config: { rules: ['data.handover exists'] }, inputs: { data: '$.nodes.answer' } },
      { id: 'person', label: 'A person answers', kind: 'review', use: 'reviews/person', inputs: { data: '$.nodes.answer.forPerson', why: '$.nodes.answer.handover.reason' } },
    ],
    edges: ['answer -> handover', 'handover.yes -> person'],
    needs: { documents: true, assistant: true, api: false, why: 'Customers ask in their own words and expect the answer in the same conversation, and the answers are in the help articles.' },
    knowledge: [{ name: 'help-articles', title: 'Help articles', holds: 'The articles of the help centre.', why: 'Every answer to a customer comes from them.', audience: 'customers' }],
    assistants: [{
      name: 'help-desk', title: 'Help desk', why: 'Customers ask it how the product works.', instructions: 'Answer briefly and kindly, from the help articles only.',
      knowledge: ['help-articles'], grounded: true, nothingFound: 'I could not find that in our help articles.',
      show: { customer: 'quotes', admin: 'full' }, showWhy: 'The help articles are written for customers, so a customer may read the passage an answer came from.',
      handover: { whenAsked: true, afterMisses: 2, topics: ['refund'], to: 'the support team' },
    }],
  },
}

const ORDER_DESK = {
  say: 'Orders are still read from email. Beside that, staff can ask about open orders.',
  spec_patch: {
    name: 'order-intake', title: 'Order intake', summary: 'Reads orders from email.',
    trigger: { kind: 'email', description: 'An order arrives by email' },
    steps: [{ id: 'read_order', label: 'Read the order', kind: 'code', purpose: 'Reads the order lines.' }],
    needs: { documents: false, assistant: true, api: false, why: 'Staff ask about open orders in their own words and want the answer at once. The answers are rows of the orders table, not texts, so no documents are needed.' },
    assistants: [{
      name: 'order-desk', title: 'Order desk', why: 'Staff ask it about open orders.', tables: ['orders'],
      show: { customer: 'none', admin: 'full' }, showWhy: 'Only staff use it, and the rows are not for customers.',
    }],
  },
}

const INVOICES = {
  say: 'Each invoice is matched to its purchase order and posted when they agree.',
  spec_patch: {
    name: 'invoice-matching', title: 'Invoice matching', summary: 'Matches invoices to purchase orders.',
    trigger: { kind: 'email', description: 'An invoice arrives by email' },
    steps: [{ id: 'match_po', label: 'Match the purchase order', kind: 'code', purpose: 'Finds the purchase order and compares the totals.' }],
    needs: { documents: false, assistant: false, api: false, why: 'An invoice comes in and ends in a posting. Nothing is looked up in texts, and nobody asks a question.' },
  },
  questions: [
    { topic: 'systems', text: 'Would you also like a chatbot for your suppliers?' },
    { topic: 'systems', text: 'Which system holds the purchase orders?' },
  ],
}

const LEAVE = {
  say: 'A leave request is approved when it keeps to your four rules.',
  spec_patch: {
    name: 'leave-requests', title: 'Leave requests', summary: 'Approves leave by four fixed rules.',
    trigger: { kind: 'webhook', description: 'A leave request is sent from the form' },
    steps: [{ id: 'check_rules', label: 'Check the rules', kind: 'decision', purpose: 'Holds the request against the four rules.' }],
    needs: { documents: false, assistant: false, api: false, why: 'The four rules are short and fixed, so they go into the decision box. No texts to search, and nobody chats.' },
  },
}

const help = (over: Record<string, unknown> = {}, more: Record<string, unknown> = {}) => ({
  ...HELP_CHAT,
  spec_patch: { ...HELP_CHAT.spec_patch, ...more, assistants: [{ ...HELP_CHAT.spec_patch.assistants[0], ...over }] },
})

// ---- the decisions -------------------------------------------------------------------------------------------------

describe('the decision: documents only', () => {
  it('a process that reads documents in a box and has no chat gets a collection and no assistant', async () => {
    const s = await turn('Claims come in by email. We check each one against our policy wordings, there are about 200 and they change every year.', CLAIMS)
    expect(s.spec.needs).toMatchObject({ documents: true, assistant: false, api: false })
    expect(s.spec.knowledge?.map((k) => k.name)).toEqual(['policy-wordings'])
    expect(s.spec.assistants).toBeUndefined()

    const files = filesOf(s.spec)
    expect(Object.keys(files)).toContain('knowledge.yaml')
    expect(Object.keys(files)).not.toContain('assistants.yaml')
    expect(entriesOf(files).knowledge).toMatchObject([{ name: 'policy-wordings', title: 'Policy wordings', why: 'A claim is decided by what the wording of its policy says.', api: false, questions: [] }])
    // the documents are read by a box of the workflow, which names the collection
    const ir = parseWorkflowYaml(files['workflow.yaml'])
    expect(ir.nodes.find_rules).toMatchObject({ use: 'code/search-knowledge', config: { base: 'policy-wordings' } })
    expect(Object.values(ir.nodes).map((n) => n.use)).not.toContain('agents/assistant')
    expect(files['README.md']).toContain('## Documents and chat')
    expect(files['README.md']).toContain('`knowledge.yaml`')
    expect(files['README.md']).not.toContain('`assistants.yaml`')
  })

  it('says the decision and its reason to the owner in plain words, and asks to be corrected', async () => {
    const s = await turn('Claims come in by email. We check each one against our policy wordings.', CLAIMS)
    expect(lastMessage(s).text).toContain('My decision: this system needs a collection of documents to answer from, no chat assistant and no routes for other products.')
    expect(lastMessage(s).text).toContain('The decision rests on the policy wordings')
    expect(lastMessage(s).text).toContain('Tell me if that is not right.')
    expect(changeTexts(s)).toContain('Decided: documents yes, chat assistant no, routes for other products no')
    expect(changeTexts(s).join('\n')).toContain('Added the collection of documents "Policy wordings" (policy-wordings): A claim is decided by what the wording of its policy says.')
  })
})

describe('the decision: an assistant with documents', () => {
  it('a chat that answers from articles gets a collection, an assistant and a chat workflow', async () => {
    const s = await turn('Customers ask us how the product works, all day, in the chat on our site. The answers are in our help articles.', HELP_CHAT)
    expect(s.spec.needs).toMatchObject({ documents: true, assistant: true, api: false })
    const files = filesOf(s.spec)
    const { knowledge, assistants } = entriesOf(files)
    expect(knowledge?.map((k) => k.name)).toEqual(['help-articles'])
    // the workflow of the folder is the chat, so the assistant runs it
    expect(assistants).toEqual([{
      name: 'help-desk', title: 'Help desk', why: 'Customers ask it how the product works.', workflow: 'help-chat',
      settings: {
        instructions: 'Answer briefly and kindly, from the help articles only.', knowledge: ['help-articles'], grounded: true, nothingFound: 'I could not find that in our help articles.',
        show: { customer: 'quotes', admin: 'full' }, handover: { whenAsked: true, afterMisses: 2, topics: ['refund'], to: 'the support team' }, api: false,
      },
    }])
  })

  it('wires the message, the history, the settings and the misses of the trigger into the assistant box', async () => {
    const s = await turn('Customers ask us how the product works in the chat.', HELP_CHAT)
    const files = filesOf(s.spec)
    const ir = parseWorkflowYaml(files['workflow.yaml'])
    expect(ir.nodes.start.use).toBe('triggers/chat')
    // the scripted model gave the answer box no inputs at all
    expect(HELP_CHAT.spec_patch.steps[0]).not.toHaveProperty('inputs')
    expect(ir.nodes.answer).toMatchObject({ use: 'agents/assistant', in: { message: '$.trigger.message', history: '$.trigger.history', settings: '$.trigger.settings', misses: '$.trigger.misses' } })
    expect(ir.edges.map((e) => `${e.from}${e.port === 'default' ? '' : `.${e.port}`} -> ${e.to}`)).toEqual(['start -> answer', 'answer -> handover', 'handover.yes -> person'])
    // every box is one of the library, and the whole workflow compiles
    expect(() => compileWorkflow(ir, registry)).not.toThrow()
    expect(madeUpInput(s.spec)).toEqual({ message: expect.stringMatching(/made up/) })
  })

  it('keeps an input the builder wired itself, and puts settings written by hand back to the trigger', () => {
    const spec = applyPatch(emptySpec(), { ...HELP_CHAT.spec_patch, steps: [{ ...HELP_CHAT.spec_patch.steps[0], inputs: { message: '$.nodes.rewrite.text', settings: { grounded: false } } }, ...HELP_CHAT.spec_patch.steps.slice(1)] })
    const ir = parseWorkflowYaml(filesOf(spec)['workflow.yaml'])
    expect(ir.nodes.answer.in).toEqual({ message: '$.nodes.rewrite.text', history: '$.trigger.history', settings: '$.trigger.settings', misses: '$.trigger.misses' })
  })
})

describe('the review of a conversation a person takes over', () => {
  it('is refused when it is given the whole reply of the assistant, and taken with the cut reply', async () => {
    const whole = structuredClone(HELP_CHAT) as typeof HELP_CHAT
    whole.spec_patch.steps[2]!.inputs = { data: '$.nodes.answer', why: '$.nodes.answer.handover.reason' }
    // the patch is refused, and the sentence that goes back to the model says what to give the person
    expect(() => applyPatch(emptySpec(), whole.spec_patch as never)).toThrow(/The review "person" is given the whole reply of the assistant.*\$\.nodes\.answer\.forPerson/)
    expect(needsProblems(applyPatch(emptySpec(), HELP_CHAT.spec_patch as never)).filter((p) => p.startsWith('The review'))).toEqual([])
  })
})

describe('the decision: an assistant with a table and no documents', () => {
  const facts = { tables: ['orders'] }
  it('answers from rows, so no collection is made and no knowledge.yaml is written', async () => {
    const s = await turn('Orders come by email. Our staff also want to ask which orders are still open, in their own words.', ORDER_DESK, facts)
    expect(s.spec.needs).toMatchObject({ documents: false, assistant: true })
    expect(s.spec.knowledge).toBeUndefined()
    const files = filesOf(s.spec)
    expect(Object.keys(files)).not.toContain('knowledge.yaml')
    // the process keeps its own trigger, so the assistant gets a workflow of its own
    expect(entriesOf(files).assistants).toEqual([{ name: 'order-desk', title: 'Order desk', why: 'Staff ask it about open orders.', workflow: 'assistant-order-desk', settings: { knowledge: [], tables: ['orders'], show: { customer: 'none', admin: 'full' }, api: false } }])
    expect(parseWorkflowYaml(files['workflow.yaml']).nodes.start.use).toBe('triggers/email')
  })

  it('is told which tables the workspace has', () => {
    expect(buildTurnPrompt(fresh(), catalog, undefined, [], undefined, [], facts).prompt).toContain('WORKSPACE: tables an assistant may read: orders. Embedding model for search by meaning: no.')
    expect(buildTurnPrompt(fresh(), catalog).prompt).toContain('WORKSPACE: tables an assistant may read: none yet.')
  })

  it('is told which names of collections are taken, and the owner reads when the spec has one of them', () => {
    const prompt = (f: WorkspaceFacts) => buildTurnPrompt(fresh(), catalog, undefined, [], undefined, [], f).prompt
    expect(prompt({ ...facts, collections: ['price-lists', 'staff-handbook'] })).toContain('Embedding model for search by meaning: no. Collections of documents the workspace has already, which this system did not make: price-lists, staff-handbook. Give a new collection a name that is not among them.')
    expect(prompt({ ...facts, collections: [] })).not.toContain('Collections of documents the workspace has already')
    expect(prompt(facts)).not.toContain('Collections of documents the workspace has already')
    expect(prompt({ collections: Array.from({ length: 45 }, (_, i) => `c${i}`) })).toContain('c39 and 5 more.')

    const reply = parseReply(JSON.stringify(HELP_CHAT))
    const free = applyReply(fresh(), reply, at(), [], { collections: ['price-lists'] })
    expect(lastMessage(free).text).not.toContain('already has a collection')
    const taken = applyReply(fresh(), reply, at(), [], { collections: ['help-articles'] })
    // nothing is refused: whether that very collection is meant is not known here, so the owner is told
    expect(taken.spec.knowledge?.[0]?.name).toBe('help-articles')
    expect(lastMessage(taken).text).toContain('This workspace already has a collection with the name "help-articles", which this system did not make. Deploy leaves it as it is and puts no assistant on it until a person has confirmed that it is the one meant.')
    expect(collectionsTaken(taken.spec, {})).toEqual([])
    // a later turn that does not touch the collections does not repeat it
    const later = applyReply(taken, parseReply(JSON.stringify({ say: 'Noted.', spec_patch: { title: 'Help' } })), at(), [], { collections: ['help-articles'] })
    expect(lastMessage(later).text).toBe('Noted.')
  })
})

describe('the decision: neither', () => {
  it('an invoice matching process needs no documents and no chat, and is never asked whether it wants a chatbot', async () => {
    const s = await turn('Invoices come in by email as PDFs. We match each one to its purchase order in the ERP and post it when the totals agree.', INVOICES)
    expect(s.spec.needs).toEqual({ documents: false, assistant: false, api: false, why: INVOICES.spec_patch.needs.why })
    expect(s.spec.knowledge).toBeUndefined()
    expect(s.spec.assistants).toBeUndefined()
    // the scripted model asked about a chatbot all the same: that question never reaches the owner
    expect(s.questions.map((q) => q.text)).toEqual(['Which system holds the purchase orders?'])
    expect(lastMessage(s).text).toContain('My decision: this system needs no collection of documents, no chat assistant and no routes for other products.')
    const files = filesOf(s.spec)
    expect(Object.keys(files).filter((f) => /knowledge|assistants/.test(f))).toEqual([])
    expect(files['README.md']).not.toMatch(/Documents and chat|knowledge\.yaml|assistants\.yaml/)
  })

  it('a short fixed list of rules needs neither: the rules go into a box', async () => {
    const s = await turn('People ask for leave with a form. We approve by four rules: enough days left, two weeks ahead, not in December, and the manager said yes.', LEAVE)
    expect(s.spec.needs).toMatchObject({ documents: false, assistant: false, api: false })
    expect(Object.keys(filesOf(s.spec)).filter((f) => /knowledge|assistants/.test(f))).toEqual([])
  })

  it('a question about a chat is let through once the builder decided that one is needed', () => {
    const q = { topic: 'review', text: 'Who takes over from the chat assistant when it cannot answer?' }
    const s = applyReply(fresh(), parseReply(JSON.stringify({ ...HELP_CHAT, questions: [q] })), at())
    expect(s.questions.map((x) => x.text)).toEqual([q.text])
  })

  it('tells the model to decide by itself and not to ask', () => {
    expect(SYSTEM_PROMPT).toContain('Never ask the owner whether they want a chatbot, a chat assistant or a collection of documents.')
    expect(SYSTEM_PROMPT).toContain('Most processes need none of these')
  })
})

describe('the decision: routes for other products', () => {
  it('are on when the description says that another product calls in', async () => {
    const reply = help({ api: true, apiWhy: 'The web shop shows the chat on its own pages and calls the assistant from there.' }, { needs: { documents: true, assistant: true, api: true, why: 'Customers ask in the chat of the web shop, which is another product that calls in. The answers are in the help articles.' } })
    const s = await turn('Our web shop has its own chat window. It should call your assistant and show the answer there.', reply)
    expect(s.spec.needs?.api).toBe(true)
    const files = filesOf(s.spec)
    expect(entriesOf(files).assistants?.[0]?.settings).toMatchObject({ api: true })
    // only what was turned on is open: the collection stays closed to other products
    expect(entriesOf(files).knowledge?.[0]?.api).toBe(false)
    expect(lastMessage(s).text).toContain('routes that another product can call')
    expect(files['README.md']).toContain('Other products may reach it with a key. The web shop shows the chat on its own pages')
  })

  it('are off everywhere for a system that is used inside the console only', async () => {
    const s = await turn('Only our own staff use this, in the console.', ORDER_DESK, { tables: ['orders'] })
    expect(s.spec.needs?.api).toBe(false)
    const s2 = await turn('Customers ask in the chat of the console.', HELP_CHAT)
    const { knowledge, assistants } = entriesOf(filesOf(s2.spec))
    expect([s.spec.assistants?.[0]?.api, s2.spec.assistants?.[0]?.api, s2.spec.knowledge?.[0]?.api]).toEqual([undefined, undefined, undefined])
    expect([...knowledge!.map((k) => k.api), ...assistants!.map((a) => a.settings.api)]).toEqual([false, false])
    expect(entriesOf(filesOf(s.spec)).assistants?.[0]?.settings.api).toBe(false)
  })
})

describe('the decision: how two kinds of documents are cut and searched, with the reason', () => {
  const TWO_KINDS = {
    say: 'Two collections, each cut and searched the way its documents are read.',
    spec_patch: {
      ...HELP_CHAT.spec_patch,
      needs: { documents: true, assistant: true, api: false, why: 'Staff ask in their own words. The answers are in the help articles and in the supplier contracts.' },
      knowledge: [
        { name: 'help-articles', title: 'Help articles', holds: 'Short articles, each with headings.', why: 'Most answers come from them.', audience: 'staff', chunk: { by: 'headings' }, settingsWhy: 'The articles are short and every part has a heading, so a part under a heading is one passage.' },
        {
          name: 'supplier-contracts', title: 'Supplier contracts', holds: 'The signed contracts with suppliers.', why: 'Questions about terms are answered from the contract itself.', audience: 'staff',
          chunk: { by: 'paragraphs', size: 900, overlap: 0 }, search: { methods: ['keyword', 'exact', 'terms'], take: 3, least: 0.5 },
          settingsWhy: 'Contracts are long running text that is quoted by clause, so they are cut by paragraphs and searched for the exact words and clause numbers. A wrong clause is worse than no answer, so weak matches are left out.',
        },
      ],
      assistants: [{ ...HELP_CHAT.spec_patch.assistants[0], knowledge: ['help-articles', 'supplier-contracts'], show: { customer: 'none', admin: 'full' }, showWhy: 'Both collections are written for staff.' }],
    },
  }

  it('writes each collection with its own settings, and the reason beside them', async () => {
    const s = await turn('Staff ask about our help articles and about what the supplier contracts say.', TWO_KINDS)
    const { knowledge } = entriesOf(filesOf(s.spec))
    expect(knowledge?.map((k) => [k.name, k.settings, k.settings_why])).toEqual([
      ['help-articles', { chunk: { by: 'headings' } }, TWO_KINDS.spec_patch.knowledge[0]!.settingsWhy],
      ['supplier-contracts', { chunk: { by: 'paragraphs', size: 900, overlap: 0 }, search: { methods: ['keyword', 'exact', 'terms'], take: 3, least: 0.5 } }, TWO_KINDS.spec_patch.knowledge[1]!.settingsWhy],
    ])
    expect(changeTexts(s).join('\n')).toContain('Settings: Contracts are long running text that is quoted by clause')
  })

  it('search by meaning stands beside the settings, for a person to turn on with an embedding model', async () => {
    const meaning = { ...TWO_KINDS, spec_patch: { ...TWO_KINDS.spec_patch, knowledge: [{ ...TWO_KINDS.spec_patch.knowledge[0], search: { methods: ['keyword', 'meaning'] }, settingsWhy: 'Customers ask in other words than the articles use, and the workspace has an embedding model, so the articles are searched by meaning too.' }, TWO_KINDS.spec_patch.knowledge[1]] } }
    const s = await turn('People ask in very different words than our articles use.', meaning, { embedding: true })
    expect(s.spec.knowledge?.[0]?.search?.methods).toEqual(['keyword', 'meaning'])
    const raw = parseYaml(filesOf(s.spec)['knowledge.yaml']) as { knowledge: Record<string, any>[] }
    // the settings a workspace is set up with never name it: only a person can choose the model it needs
    expect(raw.knowledge[0]).toMatchObject({ settings: { search: { methods: ['keyword'] } }, search_by_meaning: true })
    expect(raw.knowledge[1]).not.toHaveProperty('search_by_meaning')
  })

  it('has the rules for settings in the prompt in plain words', () => {
    for (const line of ['Short articles with headings: cut by headings.', 'Long running text: cut by paragraphs with a size limit.', 'exact and terms beside keyword', 'Set least (for example 0.5) when a wrong answer is worse than none.', 'only when WORKSPACE below says it has an embedding model'])
      expect(SYSTEM_PROMPT).toContain(line)
  })
})

describe('the decision can be corrected by the owner', () => {
  it('takes the assistant away again, says the new decision, and writes no assistants.yaml', async () => {
    const first = await turn('Customers ask us how the product works.', HELP_CHAT)
    expect(Object.keys(filesOf(first.spec))).toContain('assistants.yaml')
    const corrected = {
      say: 'No chat then. The questions come by email and are answered from the help articles.',
      spec_patch: {
        trigger: { kind: 'email', description: 'A question arrives by email' },
        steps: [{ id: 'answer', remove: true }, { id: 'handover', remove: true }, { id: 'person', remove: true }, { id: 'find_articles', label: 'Find the articles', kind: 'code', use: 'code/search-knowledge', config: { base: 'help-articles' }, inputs: { question: '$.trigger.body' } }],
        needs: { assistant: false, why: 'The questions come by email and are answered by email, so nobody chats. The answers are still in the help articles.' },
        assistants: [{ name: 'help-desk', remove: true }],
      },
    }
    const s = await turn('No, we do not want a chat. The questions come by email.', corrected, undefined, first)
    expect(s.spec.needs).toMatchObject({ documents: true, assistant: false, api: false })
    expect(s.spec.assistants).toBeUndefined()
    expect(changeTexts(s)).toContain('Decided again: documents yes, chat assistant no, routes for other products no')
    expect(changeTexts(s).join('\n')).toContain('Removed the assistant "Help desk" (help-desk)')
    expect(lastMessage(s).text).toContain('My decision: this system needs a collection of documents to answer from, no chat assistant')
    const files = filesOf(s.spec)
    expect(Object.keys(files)).toContain('knowledge.yaml')
    expect(Object.keys(files)).not.toContain('assistants.yaml')
  })
})

describe('a folder that was generated before the correction', () => {
  const withChat = applyPatch(emptySpec(), HELP_CHAT.spec_patch)
  const noChat = applyPatch(withChat, {
    trigger: { kind: 'email', description: 'A question arrives by email' },
    steps: [{ id: 'answer', remove: true }, { id: 'handover', remove: true }, { id: 'person', remove: true }, { id: 'find_articles', label: 'Find the articles', kind: 'code', use: 'code/search-knowledge', config: { base: 'help-articles' }, inputs: { question: '$.trigger.body' } }],
    needs: { assistant: false }, assistants: [{ name: 'help-desk', remove: true }],
  })
  const scratch = () => mkdtempSync(join(tmpdir(), 'dc-'))

  it('loses the file the spec no longer asks for, so a deploy cannot set up what was taken out', () => {
    const root = scratch()
    try {
      expect(writeClientFiles(root, 'help', generateClientFiles(withChat, catalog).files)).not.toHaveProperty('removed')
      expect(existsSync(join(root, 'help', 'assistants.yaml'))).toBe(true)
      const second = writeClientFiles(root, 'help', generateClientFiles(noChat, catalog).files)
      expect(second.removed).toEqual(['assistants.yaml'])
      expect(second.kept).toEqual([])
      expect(existsSync(join(root, 'help', 'assistants.yaml'))).toBe(false)
      expect(existsSync(join(root, 'help', 'knowledge.yaml'))).toBe(true)
      // and it comes back when the owner wants the chat after all
      expect(writeClientFiles(root, 'help', generateClientFiles(withChat, catalog).files).written).toContain('assistants.yaml')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps a file the owner changed by hand, and names it', () => {
    const root = scratch()
    try {
      writeClientFiles(root, 'help', generateClientFiles(withChat, catalog).files)
      const file = join(root, 'help', 'assistants.yaml')
      writeFileSync(file, readFileSync(file, 'utf8').replace('Help desk', 'Front desk'))
      const second = writeClientFiles(root, 'help', generateClientFiles(noChat, catalog).files)
      expect(second).not.toHaveProperty('removed')
      expect(second.kept).toEqual(['assistants.yaml'])
      expect(readFileSync(file, 'utf8')).toContain('Front desk')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('touches no other file that Generate stopped writing', () => {
    const root = scratch()
    try {
      writeClientFiles(root, 'help', generateClientFiles(applyPatch(emptySpec(), CLAIMS.spec_patch), catalog).files)
      const contract = join(root, 'help', 'components', 'code', 'decide', 'contract.ts')
      expect(existsSync(contract)).toBe(true)
      const without = applyPatch(applyPatch(emptySpec(), CLAIMS.spec_patch), { steps: [{ id: 'decide', remove: true }] })
      expect(writeClientFiles(root, 'help', generateClientFiles(without, catalog).files)).not.toHaveProperty('removed')
      expect(existsSync(contract)).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// ---- the checks in code ----------------------------------------------------------------------------------------------

describe('a reply that breaks a rule goes back to the model with the reason, the way other checks do', () => {
  it('asks again once, naming what was wrong, and takes the corrected reply', async () => {
    const wrong = help({ knowledge: ['help-articles', 'price-list'] })
    const provider = new ScriptedProvider([wrong, HELP_CHAT])
    const s = await takeTurn(fresh(), { text: 'Customers ask us how the product works.' }, { provider, catalog, now: at })
    expect(provider.calls).toHaveLength(2)
    expect(provider.calls[1]!.prompt).toContain('Your previous reply could not be used: The assistant "help-desk" names "price-list" under "knowledge", and the spec has no collection of that name (it has help-articles). Add the collection under "knowledge", or take the name out. Answer again with the JSON object only, fixing that.')
    expect(s.spec.assistants?.[0]?.knowledge).toEqual(['help-articles'])
  })

  it('gives up after the second wrong reply and keeps the spec as it was', async () => {
    const wrong = help({ knowledge: ['price-list'] })
    await expect(takeTurn(fresh(), { text: 'x' }, ctx([wrong, wrong]))).rejects.toThrow(/price-list/)
  })
})

describe('each check in code', () => {
  const ok = applyPatch(emptySpec(), HELP_CHAT.spec_patch)
  const broken = (patch: object) => () => applyPatch(ok, patch)
  const assistant = (over: object) => ({ assistants: [{ name: 'help-desk', ...over }] })
  const collection = (over: object) => ({ knowledge: [{ name: 'help-articles', ...over }] })

  it('the good spec has no problem, and neither has a spec without any decision', () => {
    expect(needsProblems(ok)).toEqual([])
    expect(needsProblems(emptySpec())).toEqual([])
    expect(workspaceProblems(ok)).toEqual([])
  })

  it('an assistant names only collections the spec has', () => {
    expect(broken(assistant({ knowledge: ['price-list'] }))).toThrow(/names "price-list" under "knowledge", and the spec has no collection of that name/)
  })

  it('an assistant may name a table the workspace does not have yet: the name stays, and the owner is told to make the table first', () => {
    const reply = parseReply(JSON.stringify(ORDER_DESK))
    const told = (facts: WorkspaceFacts) => {
      const s = applyReply(fresh(), reply, at(), [], facts)
      expect(s.spec.assistants?.[0]?.tables).toEqual(['orders'])
      return lastMessage(s).text
    }
    expect(told({ tables: ['customers'] })).toContain('The assistant "order-desk" reads the table "orders", which this workspace does not have yet (it has customers). Make that table first: Deploy makes the assistant only once it is there.')
    expect(told({ tables: [] })).toContain('which this workspace does not have yet (it has no table yet)')
    expect(told({ tables: ['orders'] })).not.toContain('does not have yet')
    // what the workspace has is not known: nothing is said about it
    expect(told({})).not.toContain('does not have yet')
    // a later turn that does not touch the assistants does not repeat it
    const first = applyReply(fresh(), reply, at(), [], { tables: [] })
    const later = applyReply(first, parseReply(JSON.stringify({ say: 'Noted.', spec_patch: { title: 'Orders' } })), at(), [], { tables: [] })
    expect(lastMessage(later).text).toBe('Noted.')
    expect(tablesToMake(first.spec, { tables: [] })).toHaveLength(1)
    expect(filesOf(first.spec)['README.md']).toContain('An assistant that reads a table is made only once the workspace has that table.')
  })

  it('needs agrees with the two lists', () => {
    expect(broken({ needs: { documents: false } })).toThrow(/needs\.documents is false and "knowledge" has a collection \(help-articles\)/)
    expect(broken({ needs: { assistant: false } })).toThrow(/needs\.assistant is false and "assistants" has help-desk/)
    expect(broken({ assistants: [{ name: 'help-desk', remove: true }], trigger: { kind: 'email' } })).toThrow(/needs\.assistant is true and "assistants" is empty/)
    expect(() => applyPatch(emptySpec(), { needs: { documents: true, assistant: false, api: false, why: 'Rests on the manuals.' } })).toThrow(/needs\.documents is true and "knowledge" has no collection/)
  })

  it('a list without a decision is refused', () => {
    expect(() => applyPatch(emptySpec(), { knowledge: [{ name: 'manuals', why: 'Answers rest on them.' }] })).toThrow(/has a collection of documents or an assistant and no decision/)
  })

  it('needs.api is true exactly when something has api on', () => {
    expect(broken({ needs: { api: true } })).toThrow(/needs\.api is true and nothing has "api": true/)
    expect(broken(assistant({ api: true, apiWhy: 'The web shop calls it.' }))).toThrow(/needs\.api is false and the assistant "help-desk" has "api": true/)
    expect(broken(collection({ api: true }))).toThrow(/needs\.api is false and the collection "help-articles" has "api": true/)
    expect(broken({ needs: { api: true }, ...assistant({ api: true }) })).toThrow(/has "api": true and no "apiWhy"\. Name the product, site or app that calls it/)
    expect(broken({ needs: { api: true }, ...assistant({ api: true, apiWhy: 'The web shop calls it.' }) })).not.toThrow()
    // a collection that other products reach says who calls, as an assistant does
    expect(broken({ needs: { api: true }, ...collection({ api: true }) })).toThrow(/The collection "help-articles" has "api": true and no "apiWhy"\. Name the product, site or app that reads it/)
    const open = applyPatch(ok, { needs: { api: true }, ...collection({ api: true, apiWhy: 'The web shop shows the articles on its own pages.' }) })
    const files = filesOf(open)
    expect((parseYaml(files['knowledge.yaml']!) as { knowledge: Record<string, unknown>[] }).knowledge[0]).toMatchObject({ api: true, api_why: 'The web shop shows the articles on its own pages.' })
    expect(files['README.md']).toContain('Other products may reach it with a key. The web shop shows the articles on its own pages.')
    expect(entriesOf(files).knowledge?.[0]?.api).toBe(true)
  })

  it('the decision, every collection and every assistant has a why', () => {
    expect(broken({ needs: { why: ' ' } })).toThrow(/needs\.why is empty/)
    expect(broken(collection({ why: '' }))).toThrow(/The collection "help-articles" has no "why"/)
    expect(broken(assistant({ why: '' }))).toThrow(/The assistant "help-desk" has no "why"/)
  })

  it('settings hold only values the knowledge store accepts', () => {
    const problem = (over: object) => {
      try {
        applyReply({ ...fresh(), spec: ok }, parseReply(JSON.stringify({ spec_patch: collection(over) })), at())
        return 'accepted'
      } catch (e) {
        return (e as Error).message
      }
    }
    const refused = (over: object) => { try { parseReply(JSON.stringify({ spec_patch: collection(over) })); return false } catch { return true } }
    expect(refused({ chunk: { by: 'pages' }, settingsWhy: 'By page.' })).toBe(true)
    expect(refused({ chunk: { size: 50 }, settingsWhy: 'Short.' })).toBe(true)
    expect(refused({ chunk: { size: 9000 }, settingsWhy: 'Long.' })).toBe(true)
    expect(refused({ search: { methods: ['semantic'] }, settingsWhy: 'By meaning.' })).toBe(true)
    expect(refused({ search: { methods: [] }, settingsWhy: 'None.' })).toBe(true)
    expect(refused({ search: { take: 50 }, settingsWhy: 'Many.' })).toBe(true)
    expect(refused({ search: { least: 2 }, settingsWhy: 'Strict.' })).toBe(true)
    expect(refused({ search: { strictness: 'very' }, settingsWhy: 'Strict.' })).toBe(true)
    expect(refused({ search: { embedding: 'text-embedding-3-small' }, settingsWhy: 'A model.' })).toBe(true)
    expect(problem({ chunk: { size: 400, overlap: 300 }, settingsWhy: 'Much overlap.' })).toMatch(/chunk\.overlap \(300\) is more than half of chunk\.size \(400\)/)
    // against the size the store uses when none is named
    expect(problem({ chunk: { overlap: 700 }, settingsWhy: 'Much overlap.' })).toMatch(/chunk\.overlap \(700\) is more than half of chunk\.size \(1200\)/)
    expect(problem({ chunk: { by: 'paragraphs', size: 900, overlap: 100 }, search: { methods: ['keyword', 'terms'], take: 5, least: 0.4, strictness: 'strict' }, settingsWhy: 'Long text.' })).toBe('accepted')
  })

  it('settings come with their reason', () => {
    expect(broken(collection({ chunk: { by: 'paragraphs' } }))).toThrow(/The collection "help-articles" has settings and no "settingsWhy"/)
  })

  it('search by meaning needs an embedding model in the workspace, and the reason says so', () => {
    const reply = (settingsWhy: string) => parseReply(JSON.stringify({ spec_patch: collection({ search: { methods: ['keyword', 'meaning'] }, settingsWhy }) }))
    const from = { ...fresh(), spec: ok }
    expect(() => applyReply(from, reply('People use other words.'), at(), [], { embedding: false })).toThrow(/asks for search by meaning, and the workspace has no embedding model\. Take "meaning" out/)
    expect(() => applyReply(from, reply('People use other words.'), at(), [], { embedding: true })).toThrow(/searches by meaning, and its settingsWhy does not say so/)
    expect(() => applyReply(from, reply('People use other words, and the workspace has an embedding model.'), at(), [], { embedding: true })).not.toThrow()
  })

  it('a chat trigger goes with an assistant', () => {
    expect(() => applyPatch(emptySpec(), { trigger: { kind: 'chat' } })).toThrow(/The trigger kind is "chat" and the spec has no assistant/)
    expect(TRIGGER_KINDS).toContain('chat')
  })

  it('a customer is shown sources only of documents that are written for customers', () => {
    expect(broken(collection({ audience: 'staff' }))).toThrow(/shows customers quotes, and "help-articles" is not marked as written for customers/)
    expect(broken({ ...collection({ audience: 'staff' }), ...assistant({ show: { customer: 'none' }, showWhy: 'Staff documents.' }) })).not.toThrow()
    expect(broken(assistant({ show: { customer: 'titles' } }))).not.toThrow()
  })

  it('an assistant says what each audience sees, and why', () => {
    const { show: _show, showWhy: _why, ...bare } = HELP_CHAT.spec_patch.assistants[0]
    expect(() => applyPatch(emptySpec(), { ...HELP_CHAT.spec_patch, assistants: [bare] })).toThrow(/does not say what each audience sees/)
    expect(broken(assistant({ showWhy: '' }))).toThrow(/has no "showWhy"/)
    const reject = (show: object) => { try { parseReply(JSON.stringify({ spec_patch: assistant({ show }) })); return false } catch { return true } }
    expect(reject({ customer: 'everything' })).toBe(true)
    expect(reject({ admin: 'titles' })).toBe(true)
  })

  it('an assistant may read something', () => {
    expect(broken({ ...assistant({ knowledge: [] }) })).toThrow(/may read nothing/)
  })

  it('a setting of a collection or an assistant that the builder does not know is refused by its name, not dropped', () => {
    const why = (patch: object) => { try { applyPatch(ok, patch); return 'accepted' } catch (e) { return explainError(e) } }
    // the blueprint entry has "customer"; dropped here, the collection would be made for every customer
    expect(why(collection({ customer: 'acme' }))).toMatch(/^knowledge\.0: "customer" is not a setting of a collection that the builder knows, so it would be lost\. For "customer": for a collection that each customer has for themselves send "perCustomer": true/)
    expect(why(assistant({ model: 'a-model', temperature: 0 }))).toMatch(/^assistants\.0: "model", "temperature" are not a setting of an assistant that the builder knows/)
    expect(why(collection({ title: 'Help centre' }))).toBe('accepted')
  })

  it('the tools of an assistant hold only what it has anyway, and a tool is not something to read', () => {
    expect([...ASSISTANT_TOOLS]).toEqual(['search-knowledge', 'table-find'])
    expect(broken(assistant({ tools: ['table-update'] }))).toThrow(/names "table-update" under "tools"\. The builder gives an assistant no tool of its own/)
    expect(broken(assistant({ knowledge: [], tools: ['search-knowledge'] }))).toThrow(/may read nothing/)
    expect(broken(assistant({ tools: ['search-knowledge', 'table-find'] }))).not.toThrow()
    // the README says what the assistant reads, and that it changes nothing
    expect(filesOf(ok)['README.md']).toContain('It reads the collection `help-articles`, and changes nothing.')
    expect(filesOf(applyPatch(emptySpec(), ORDER_DESK.spec_patch))['README.md']).toContain('It reads rows of the table `orders`, and changes nothing.')
  })

  it('a collection of one customer is read through customerKnowledge, never by name', () => {
    const spec = applyPatch(ok, { knowledge: [{ name: 'customer-notes', why: 'What each customer agreed with us.', perCustomer: true }], assistants: [{ name: 'help-desk', knowledge: ['help-articles', 'customer-notes'] }] })
    const files = filesOf(spec)
    expect(entriesOf(files).assistants?.[0]?.settings).toMatchObject({ knowledge: ['help-articles'], customerKnowledge: true })
    expect((parseYaml(files['knowledge.yaml']) as { knowledge: Record<string, unknown>[] }).knowledge[1]).toMatchObject({ name: 'customer-notes', per_customer: true })
    expect(broken(assistant({ customerKnowledge: true }))).toThrow(/has customerKnowledge on and the spec has no collection with "perCustomer": true/)
  })
})

// ---- the spec ------------------------------------------------------------------------------------------------------------

describe('the spec holds the decision and the two lists', () => {
  it('a patch adds, changes and removes a collection and an assistant like the other lists', () => {
    let s = applyPatch(emptySpec(), HELP_CHAT.spec_patch)
    s = applyPatch(s, { knowledge: [{ name: 'help-articles', title: 'Help centre', chunk: { by: 'paragraphs', size: 800 }, settingsWhy: 'Long articles.' }], assistants: [{ name: 'help-desk', show: { customer: 'titles' } }] })
    expect(s.knowledge?.[0]).toMatchObject({ title: 'Help centre', holds: 'The articles of the help centre.', chunk: { by: 'paragraphs', size: 800 } })
    // only the value that was sent changed
    expect(s.assistants?.[0]).toMatchObject({ title: 'Help desk', show: { customer: 'titles', admin: 'full' } })
    // a setting sent as null is taken away, the others stay
    s = applyPatch(s, { knowledge: [{ name: 'help-articles', chunk: { size: null } }] })
    expect(s.knowledge?.[0]?.chunk).toEqual({ by: 'paragraphs' })
    s = applyPatch(s, { knowledge: [{ name: 'manuals', why: 'The machine manuals.' }], assistants: [{ name: 'help-desk', knowledge: ['help-articles', 'manuals'], show: { customer: 'none' } }] })
    expect(s.knowledge?.map((k) => k.name)).toEqual(['help-articles', 'manuals'])
    // a collection that is removed leaves the list of the assistant with it
    s = applyPatch(s, { knowledge: [{ name: 'manuals', remove: true }] })
    expect(s.knowledge?.map((k) => k.name)).toEqual(['help-articles'])
    expect(s.assistants?.[0]?.knowledge).toEqual(['help-articles'])
  })

  it('a list that becomes empty is left out of the spec again', () => {
    let s = applyPatch(emptySpec(), ORDER_DESK.spec_patch)
    s = applyPatch(s, { assistants: [{ name: 'order-desk', remove: true }], needs: { assistant: false } })
    expect(Object.keys(s)).not.toContain('assistants')
    expect(Object.keys(s)).not.toContain('knowledge')
    expect(s.needs).toMatchObject({ documents: false, assistant: false })
  })

  it('says what changed in plain words', () => {
    const before = applyPatch(emptySpec(), HELP_CHAT.spec_patch)
    const after = applyPatch(before, { knowledge: [{ name: 'help-articles', title: 'Help centre' }] })
    expect(diffSpecs(before, after).map((c) => [c.area, c.change, c.text])).toEqual([['collection', 'changed', expect.stringContaining('help-articles')]])
    expect(diffSpecs(emptySpec(), before).filter((c) => ['needs', 'collection', 'assistant'].includes(c.area)).map((c) => `${c.area} ${c.change}`)).toEqual(['needs added', 'collection added', 'assistant added'])
  })

  it('old specs load unchanged: nothing is added to a spec that has none of this', () => {
    const fixtures = join(here, 'fixtures')
    const old = [...readdirSync(fixtures).filter((f) => f.endsWith('.spec.json')).map((f) => join(fixtures, f)), join(here, 'golden', 'spec.json')]
    expect(old.length).toBeGreaterThanOrEqual(4)
    for (const file of old) {
      const spec = ProcessSpecSchema.parse(JSON.parse(readFileSync(file, 'utf8')))
      expect(Object.keys(spec).filter((k) => ['needs', 'knowledge', 'assistants'].includes(k)), file).toEqual([])
      expect(needsProblems(spec), file).toEqual([])
      // a patch that has nothing to do with documents leaves it so
      expect(Object.keys(applyPatch(spec, { title: 'Another title' })).filter((k) => ['needs', 'knowledge', 'assistants'].includes(k)), file).toEqual([])
    }
    const golden = readFileSync(join(here, 'golden', 'spec.json'), 'utf8').replace(/\r\n/g, '\n')
    expect(JSON.stringify(ProcessSpecSchema.parse(JSON.parse(golden)), null, 2) + '\n').toBe(golden)
  })
})

// ---- a system that needs neither ---------------------------------------------------------------------------------

describe('a system that needs neither is what it was', () => {
  const walk = async (replies: object[]) => {
    const c = ctx(replies)
    let s = newInterview({ id: 'i1', client: 'Demo Shop' })
    for (const t of ['Orders come by email.', 'ERP, and these rules.', 'Stop and retry.']) s = await takeTurn(s, { text: t }, c)
    return s
  }

  it('writes no knowledge.yaml and no assistants.yaml, and every file of the golden folder byte for byte', async () => {
    const s = await walk(SCRIPT_REPLIES as object[])
    expect(s.spec.needs).toBeUndefined()
    const files = generateClientFiles(s.spec, catalog).files
    expect(files.map((f) => f.path).filter((p) => /knowledge|assistants/.test(p))).toEqual([])
    for (const f of files) expect(f.content, f.path).toBe(readFileSync(join(here, 'golden', f.path), 'utf8').replace(/\r\n/g, '\n'))
  })

  it('with the decision "neither" written down, only spec.json differs, and only by that decision', async () => {
    const plain = await walk(SCRIPT_REPLIES as object[])
    const needs = { documents: false, assistant: false, api: false, why: 'Orders come in by email and end in the ERP. Nothing is looked up in texts and nobody chats.' }
    const replies = (SCRIPT_REPLIES as { spec_patch?: object }[]).map((r, i) => (i === 0 ? { ...r, spec_patch: { ...r.spec_patch, needs } } : r))
    const decided = await walk(replies)
    expect(decided.spec.needs).toEqual(needs)
    const a = filesOf(plain.spec)
    const b = filesOf(decided.spec)
    expect(Object.keys(b)).toEqual(Object.keys(a))
    for (const path of Object.keys(a).filter((p) => p !== 'spec.json')) expect(b[path], path).toBe(a[path])
    const { needs: written, ...rest } = JSON.parse(b['spec.json']!)
    expect(written).toEqual(needs)
    expect(rest).toEqual(JSON.parse(a['spec.json']!))
  })
})

// ---- what the builder knows ----------------------------------------------------------------------------------------

describe('what the builder is told', () => {
  it('the catalog says in one plain line when to use the chat trigger, the assistant box and the search box', () => {
    const text = catalogText(catalog)
    for (const name of ['triggers/chat', 'agents/assistant', 'code/search-knowledge']) {
      expect(catalog.map((c) => c.name), name).toContain(name)
      expect(text).toContain(`    use it: ${WHEN_TO_USE[name]}`)
    }
  })

  it('the two tools for documents are named as tools, not as boxes', () => {
    const { prompt } = buildTurnPrompt(fresh(), catalog)
    expect(Object.keys(KNOWLEDGE_TOOLS)).toEqual(['search-knowledge', 'list-knowledge'])
    for (const [name, when] of Object.entries(KNOWLEDGE_TOOLS)) expect(prompt).toContain(`- ${name}: ${when}`)
    expect(catalog.map((c) => c.name)).not.toContain('search-knowledge')
    expect(catalog.map((c) => c.name)).not.toContain('list-knowledge')
  })

  it('the rules are in the prompt in plain words', () => {
    for (const line of [
      'Documents are needed when answers or decisions must rest on texts the owner keeps',
      'Rows of data (orders, customers, prices) are a table, not documents.',
      'A chat assistant is needed when a person asks in their own words and expects the answer in the same conversation.',
      'A process that starts from an event (an email, a form, a webhook, a schedule) and ends in an action needs none, even when it reads documents',
      'Documents written for staff give the customer none.',
      'only when the owner says that another product, site or app will call in',
      'needs.api is true exactly when something has api on.',
      'email|webhook|api|schedule|manual|chat',
    ]) expect(SYSTEM_PROMPT, line).toContain(line)
  })

  it('the two files are explained in the Code tab', () => {
    expect(explainFile('knowledge.yaml')).toMatch(/collections of documents/)
    expect(explainFile('assistants.yaml')).toMatch(/chat assistants/)
  })

  it('the lists of values are the ones the knowledge store and the assistant settings accept', () => {
    expect([...CUT_WAYS]).toEqual([...CHUNK_WAYS])
    expect([...SEARCH_WAYS]).toEqual([...SEARCH_METHODS])
    expect([...STRICT_LEVELS]).toEqual([...STRICTNESS])
    expect([...RERANK_WAYS]).toEqual([...RERANK_MODES])
    expect([...CUSTOMER_SEES]).toEqual([...SOURCE_DETAILS])
    expect([...ADMIN_SEES]).toEqual(['none', 'full'])
    expect(DEFAULT_CUT).toEqual({ size: DEFAULT_SETTINGS.chunk.size, overlap: DEFAULT_SETTINGS.chunk.overlap })
  })
})
