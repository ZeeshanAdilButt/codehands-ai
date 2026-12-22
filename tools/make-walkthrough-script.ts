import { writeFileSync } from 'node:fs'
import { COMPONENT_TS, SCRIPT_REPLIES } from '../packages/builder/test/fixture.ts'

/**
 * Writes the scripted model replies for a walk-through of the console. Nothing here calls a model.
 *
 *   tsx tools/make-walkthrough-script.ts out.json            three interview turns for the order intake example, then one build
 *   tsx tools/make-walkthrough-script.ts out.json support    one interview turn that starts from the support blueprint and adds a
 *                                                           box the library does not have, then the build that writes that box
 */
const out = process.argv[2]
const mode = process.argv[3] ?? 'orders'
if (!out) throw new Error('usage: make-walkthrough-script.ts out.json [orders|support]')

if (mode === 'support') {
  const known = Object.fromEntries(['trigger', 'inputs', 'systems', 'decisions', 'review', 'outputs', 'failures'].map((t) => [t, { status: 'known', note: 'taken from the blueprint' }]))
  const turn = {
    say: 'I started from the support blueprint. I added one box that writes a one-line summary of each ticket for your log.',
    spec_patch: {
      steps: [
        {
          id: 'summarise',
          label: 'Write a one-line summary',
          kind: 'code',
          purpose: 'Writes one line for the ticket log: the category and the subject.',
          inputs: { subject: '$.trigger.subject', category: '$.nodes.triage.category' },
          inputFields: [{ name: 'subject', type: 'string' }, { name: 'category', type: 'string' }],
          outputFields: [{ name: 'line', type: 'string' }],
        },
      ],
      edges: ['ticket -> triage', 'triage -> summarise', 'summarise -> find', 'find -> draft', 'draft -> safe', 'safe.yes -> suggest', 'safe.no -> senior', 'senior.approved -> escalate'],
      tests: [{ name: 'billing question', input: { subject: 'Charged twice', body: 'I was charged twice for order 1042.' }, expect: 'A suggested reply that cites the billing article' }],
    },
    checklist: known,
    questions: [],
    ready: true,
  }
  const component = `import { defineComponent } from '@ap/components'
import { config, input, output } from './contract.ts'

export default defineComponent({
  kind: 'code',
  name: 'code/summarise',
  description: 'Writes one line for the ticket log: the category and the subject.',
  config,
  input,
  output,
  async run({ input }) {
    return { line: \`\${input.category}: \${input.subject}\` }
  },
})
`
  const build = { files: [{ path: 'components/code/summarise/component.ts', content: component }], notes: 'Wrote the summary component.' }
  writeFileSync(out, JSON.stringify([turn, build], null, 2))
} else {
  const build = { files: [{ path: 'components/code/summarise-order/component.ts', content: COMPONENT_TS }], notes: 'Wrote the summary component.' }
  writeFileSync(out, JSON.stringify([...SCRIPT_REPLIES, build], null, 2))
}
console.log(`wrote ${out}`)
