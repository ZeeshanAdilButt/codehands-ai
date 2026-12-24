/**
 * A scripted interview for an order intake process. It is what a model would answer, turn by turn.
 * Used by the builder tests, the API tests and the scripted walk-through (never a real model).
 */
export const SCRIPT_REPLIES: object[] = [
  {
    say: 'Orders arrive by email. I put the first boxes on the canvas. I will decide the shapes myself.',
    spec_patch: {
      name: 'order-intake-demo',
      title: 'Order intake',
      summary: 'An order email arrives, the orders in its attachments are read and checked against the ERP, and created or sent to a person.',
      trigger: { kind: 'email', description: 'An order email arrives', config: { mailbox: 'orders' } },
      steps: [
        {
          id: 'kind', label: 'What kind of email is it', kind: 'route', use: 'routes/classify', purpose: 'Sorts the email into order, inquiry or other.',
          config: { model: 'fake-fast', classes: ['order', 'inquiry', 'other'] }, inputs: { subject: '$.trigger.subject', body: '$.trigger.body' },
        },
      ],
      edges: ['start -> kind'],
    },
    checklist: { trigger: { status: 'known' }, inputs: { status: 'partial' } },
    questions: [
      { topic: 'systems', text: 'Which systems hold your customers and products, and may we write orders into them?', why: 'Only you know which systems you run.' },
      { topic: 'decisions', text: 'When is an order safe to create without a person looking at it?', why: 'These are your business rules.' },
    ],
    ready: false,
  },
  {
    say: 'Understood. The ERP is read for checking and written to for new orders. Anything unsafe goes to the order desk.',
    spec_patch: {
      steps: [
        { id: 'each_file', label: 'For each attachment', kind: 'for-each', purpose: 'Handles every attached order file.', over: '$.trigger.attachments' },
        { id: 'text', label: 'Get the text', kind: 'code', use: 'code/attachment-text', inputs: { ref: '$.item.ref', filename: '$.item.filename', contentType: '$.item.contentType' } },
        {
          id: 'read', label: 'Read the order', kind: 'agent', use: 'agents/read-order', purpose: 'Reads customer, PO number and lines.',
          config: { model: 'fake-reader', prompt: 'read-order.main', tries: 3 }, inputs: { text: '$.nodes.text.text', customer: '$.trigger.fromDomain' },
          prompt: 'Read this purchase order for customer {{customer}}. Quantities are in pieces. Copy SKUs exactly.\n\n{{text}}\n\nReturn customerName, poNumber, currency and lines (sku, description, qty, unitPrice).',
        },
        { id: 'verify', label: 'Check against the ERP', kind: 'code', use: 'code/verify-erp', config: { connection: 'erp' }, inputs: { order: '$.nodes.read' }, connection: 'erp' },
        { id: 'safe', label: 'Safe to create?', kind: 'decision', use: 'decisions/checks', config: { checks: ['all products found', 'customer found', 'total under 10000'] }, inputs: { verified: '$.nodes.verify' } },
        { id: 'desk', label: 'Order desk looks at it', kind: 'review', use: 'reviews/person', config: { who: 'order desk', question: 'Something did not check out. Fix it or reject it.' }, inputs: { data: '$.nodes.verify' } },
        { id: 'create', label: 'Create the order', kind: 'action', use: 'actions/erp-create-order', config: { connection: 'erp-api' }, inputs: { order: { first: ['$.nodes.desk.data', '$.nodes.verify'] } }, connection: 'erp-api' },
      ],
      edges: [
        'start -> kind', 'kind.order -> each_file', 'each_file -> text', 'text -> read', 'read -> verify', 'verify -> safe', 'safe.yes -> create', 'safe.no -> desk', 'desk.approved -> create',
      ],
      connections: [
        { name: 'erp', kind: 'database', purpose: 'Customers and products, read only', readOnly: true },
        { name: 'erp-api', kind: 'http', purpose: 'Creates orders', readOnly: false },
      ],
    },
    checklist: {
      systems: { status: 'known' }, decisions: { status: 'known' }, review: { status: 'known' }, inputs: { status: 'known' }, outputs: { status: 'partial' },
    },
    questions: [{ topic: 'failures', text: 'If the ERP is down when an order arrives, what should happen to it?', why: 'This is your policy.' }],
    ready: false,
  },
  {
    say: 'Last piece: after an order is created, a short summary is written for the log. That step does not exist in the library, so it will need code.',
    spec_patch: {
      steps: [
        {
          id: 'summary', label: 'Summarise the order', kind: 'code', use: 'code/summarise-order', purpose: 'Writes one line: PO number, number of lines and total.',
          inputs: { order: '$.nodes.verify' },
          inputFields: [{ name: 'order', type: 'object', fields: [{ name: 'poNumber', type: 'string', optional: true }, { name: 'total', type: 'number' }, { name: 'lines', type: 'list' }] }],
          outputFields: [{ name: 'summary', type: 'string', description: 'One line for the log' }],
        },
      ],
      edges: [
        'start -> kind', 'kind.order -> each_file', 'each_file -> text', 'text -> read', 'read -> verify', 'verify -> safe', 'safe.yes -> create', 'safe.no -> desk', 'desk.approved -> create', 'create -> summary',
      ],
      shapes: [{ name: 'OrderLine', description: 'One line of an order', fields: [{ name: 'sku', type: 'string', optional: true }, { name: 'qty', type: 'number' }] }],
      tests: [{ name: 'clean order is created', description: 'A normal purchase order within limits', input: { subject: 'Purchase order PO-1042' }, expect: 'The order is created in the ERP without a review.' }],
      facts: { volumes: 'About 200 order emails a day.', failureHandling: 'The run stops and the email stays in the mailbox for the next try.', reviewPoints: 'Unknown products and orders above 10000.', outputs: 'An order in the ERP and a summary line.' },
    },
    checklist: { outputs: { status: 'known' }, failures: { status: 'known' }, volumes: { status: 'known' }, shapes: { status: 'known' } },
    questions: [],
    ready: true,
  },
]

export const COMPONENT_TS = `import { defineComponent } from '@ap/components'
import { config, input, output } from './contract.ts'

export default defineComponent({
  kind: 'code',
  name: 'code/summarise-order',
  description: 'Writes one line about an order.',
  config,
  input,
  output,
  async run({ input }) {
    return { summary: \`\${input.order.poNumber ?? 'no PO'}: \${input.order.lines.length} line(s), total \${input.order.total}\` }
  },
})
`
