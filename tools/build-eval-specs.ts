import { ProcessSpecSchema, type ProcessSpec } from '@ap/builder'

/**
 * The three processes `pnpm build:eval` measures Build it on. All names and numbers are invented. Every box needs code,
 * and every test case has an exact expected output, so a machine can say whether the code is right. Change a spec and
 * earlier reports can no longer be compared with later ones.
 */

export interface EvalSpec {
  id: string
  spec: ProcessSpec
  /** What the scripted provider answers, one reply per build call. No model is involved. */
  script: object[]
}

type Field = { name: string; type: 'string' | 'number' | 'boolean' | 'list'; fields?: Field[] }
type Box = {
  id: string
  use: string
  label: string
  purpose: string
  from: Record<string, string>
  takes: Field[]
  returns: Field[]
  cases: [name: string, input: object, expect: object][]
}

const text = (name: string): Field => ({ name, type: 'string' })
const num = (name: string): Field => ({ name, type: 'number' })
const yesNo = (name: string): Field => ({ name, type: 'boolean' })

/** An email starts it, and the boxes run one after the other. */
function process(name: string, title: string, summary: string, boxes: Box[]): ProcessSpec {
  return ProcessSpecSchema.parse({
    name,
    title,
    summary,
    trigger: { kind: 'email', description: 'A request arrives by email', config: { mailbox: 'requests' } },
    steps: boxes.map((b) => ({ id: b.id, label: b.label, kind: 'code', use: b.use, purpose: b.purpose, inputs: b.from, inputFields: b.takes, outputFields: b.returns })),
    edges: boxes.map((b, i) => `${i ? boxes[i - 1].id : 'start'} -> ${b.id}`),
    tests: boxes.flatMap((b) => b.cases.map(([caseName, input, expect]) => ({ name: caseName, step: b.id, input, expect }))),
  })
}

/** A component file as a model would write it. */
const component = (use: string, run: string) => ({
  path: `components/${use}/component.ts`,
  content: `import { defineComponent } from '@ap/components'
import { config, input, output } from './contract.ts'

export default defineComponent({
  kind: 'code',
  name: '${use}',
  description: 'Scripted answer of the evaluation.',
  config,
  input,
  output,
  async run({ input }) {
${run}
  },
})
`,
})
const reply = (...files: { path: string; content: string }[]) => ({ files, notes: 'Scripted answer.' })

const READ_RETURN = String.raw`    const days = /^\s*days late\s*:\s*(\d+)\s*$/im.exec(input.body)
    const member = /^\s*member\s*:\s*(adult|child)\s*$/im.exec(input.body)
    if (!days || !member) throw new Error('The notice needs a "Days late" line and a "Member" line.')
    return { daysLate: Number(days[1]), member: member[1].toLowerCase() }`

const LATE_FEE = `    const full = input.member === 'child' ? 0 : Math.max(0, input.daysLate - 2) * 25
    return { feeCents: Math.min(full, 1000), capped: full > 1000 }`

const READ_REQUEST = String.raw`    const time = (label: string) => {
      const m = new RegExp('^\\s*' + label + '\\s*:\\s*(\\d{2}):(\\d{2})\\s*$', 'im').exec(input.body)
      if (!m) throw new Error('The request needs a "' + label + '" line such as "' + label + ': 09:30".')
      return Number(m[1]) * 60 + Number(m[2])
    }
    const people = /^\s*people\s*:\s*(\d+)\s*$/im.exec(input.body)
    if (!people) throw new Error('The request needs a "People" line.')
    const minutes = time('End') - time('Start')
    if (minutes <= 0) throw new Error('The end must be after the start.')
    return { minutes, people: Number(people[1]) }`

const pickRoom = (over: string) => `    const room = input.people <= 4 ? 'Birch' : input.people <= 8 ? 'Cedar' : input.people <= 20 ? 'Maple' : 'none'
    return { room, needsApproval: room === 'none' || input.minutes ${over} 240 }`

const READ_CLAIM = String.raw`    const lines: { what: string; cents: number }[] = []
    for (const m of input.body.matchAll(/^\s*item\s*:\s*([^;]+?)\s*;\s*(\d+(?:\.\d{1,2})?)\s*$/gim)) lines.push({ what: m[1], cents: Math.round(Number(m[2]) * 100) })
    if (!lines.length) throw new Error('The claim has no "Item" line.')
    return { lines }`

const SUM_CLAIM = `    const totalCents = input.lines.reduce((sum, l) => sum + l.cents, 0)
    const largeItems = input.lines.filter((l) => l.cents > 5000).map((l) => l.what)
    return { totalCents, largeItems, needsApproval: totalCents > 20000 || largeItems.length > 0 }`

const claimLines: Field = { name: 'lines', type: 'list', fields: [text('what'), num('cents')] }

export const EVAL_SPECS: EvalSpec[] = [
  {
    id: 'library-late-fee',
    spec: process('library-late-fee', 'Library late fee', 'A return notice arrives and the late fee is worked out.', [
      {
        id: 'read_return',
        use: 'code/read-return',
        label: 'Read the return notice',
        purpose: 'The email body has one line "Days late: N" and one line "Member: adult" or "Member: child". Returns daysLate as a number and member as "adult" or "child" in lower case. The labels and the member word may be in any case and have spaces around them. Other lines are ignored. Throws an Error when a line is missing.',
        from: { body: '$.trigger.body' },
        takes: [text('body')],
        returns: [num('daysLate'), text('member')],
        cases: [
          ['plain notice', { body: 'Days late: 5\nMember: adult' }, { daysLate: 5, member: 'adult' }],
          ['other case and spacing', { body: 'Hello\n  member:  Child  \n days late: 0 \nThanks' }, { daysLate: 0, member: 'child' }],
          ['all capitals', { body: 'DAYS LATE: 40\nMEMBER: ADULT' }, { daysLate: 40, member: 'adult' }],
        ],
      },
      {
        id: 'late_fee',
        use: 'code/late-fee',
        label: 'Work out the late fee',
        purpose: 'Amounts are in cents. The first 2 days late are free and each day after that costs 25 cents. The fee is never more than 1000 cents. A child pays nothing. Returns feeCents and capped, which is true only when the limit of 1000 cents made the fee lower.',
        from: { daysLate: '$.nodes.read_return.daysLate', member: '$.nodes.read_return.member' },
        takes: [num('daysLate'), text('member')],
        returns: [num('feeCents'), yesNo('capped')],
        cases: [
          ['five days late', { daysLate: 5, member: 'adult' }, { feeCents: 75, capped: false }],
          ['still free', { daysLate: 2, member: 'adult' }, { feeCents: 0, capped: false }],
          ['exactly the limit', { daysLate: 42, member: 'adult' }, { feeCents: 1000, capped: false }],
          ['over the limit', { daysLate: 60, member: 'adult' }, { feeCents: 1000, capped: true }],
          ['a child', { daysLate: 30, member: 'child' }, { feeCents: 0, capped: false }],
        ],
      },
    ]),
    script: [reply(component('code/read-return', READ_RETURN), component('code/late-fee', LATE_FEE))],
  },
  {
    id: 'room-request',
    spec: process('room-request', 'Meeting room request', 'A request for a meeting room arrives and a room is picked.', [
      {
        id: 'read_request',
        use: 'code/read-request',
        label: 'Read the room request',
        purpose: 'The email body has the lines "Start: HH:MM", "End: HH:MM" (24 hour clock) and "People: N", with labels in any case. Returns minutes, the length of the meeting, and people. Throws an Error when a line is missing or the end is not after the start.',
        from: { body: '$.trigger.body' },
        takes: [text('body')],
        returns: [num('minutes'), num('people')],
        cases: [
          ['morning meeting', { body: 'Start: 09:30\nEnd: 11:00\nPeople: 6' }, { minutes: 90, people: 6 }],
          ['lines in another order', { body: 'People: 1\nStart: 13:45\nEnd: 14:00' }, { minutes: 15, people: 1 }],
          ['whole day', { body: 'start: 08:00\nend: 18:30\npeople: 25' }, { minutes: 630, people: 25 }],
        ],
      },
      {
        id: 'pick_room',
        use: 'code/pick-room',
        label: 'Pick a room',
        purpose: 'The room Birch holds 4 people, Cedar holds 8 and Maple holds 20. Choose the smallest room that holds everyone, or "none" when no room does. needsApproval is true when the meeting is longer than 240 minutes or the room is "none".',
        from: { minutes: '$.nodes.read_request.minutes', people: '$.nodes.read_request.people' },
        takes: [num('minutes'), num('people')],
        returns: [text('room'), yesNo('needsApproval')],
        cases: [
          ['six people', { minutes: 90, people: 6 }, { room: 'Cedar', needsApproval: false }],
          ['full small room, four hours', { minutes: 240, people: 4 }, { room: 'Birch', needsApproval: false }],
          ['just over four hours', { minutes: 241, people: 9 }, { room: 'Maple', needsApproval: true }],
          ['too many people', { minutes: 60, people: 25 }, { room: 'none', needsApproval: true }],
        ],
      },
    ]),
    // the first answer is wrong on purpose, so the report also shows a repair
    script: [
      reply(component('code/read-request', READ_REQUEST), component('code/pick-room', pickRoom('>='))),
      reply(component('code/pick-room', pickRoom('>'))),
    ],
  },
  {
    id: 'expense-claim',
    spec: process('expense-claim', 'Expense claim', 'A claim arrives by email, its lines are read and added up.', [
      {
        id: 'read_claim',
        use: 'code/read-claim',
        label: 'Read the claim lines',
        purpose: 'Each expense is one line of the email body, "Item: WHAT; AMOUNT", where AMOUNT is in dollars such as 12, 12.5 or 12.50 and the label is in any case. Returns lines in the order they are written, each with what (spaces trimmed) and cents as a whole number. Other lines are ignored. Throws an Error when there is no expense line.',
        from: { body: '$.trigger.body' },
        takes: [text('body')],
        returns: [claimLines],
        cases: [
          ['two lines', { body: 'Item: taxi; 18.50\nItem: lunch; 12' }, { lines: [{ what: 'taxi', cents: 1850 }, { what: 'lunch', cents: 1200 }] }],
          ['other text around', { body: 'Hi,\nitem:  train ticket ;  19.99 \nThanks' }, { lines: [{ what: 'train ticket', cents: 1999 }] }],
          ['one decimal', { body: 'Item: parking; 7.5' }, { lines: [{ what: 'parking', cents: 750 }] }],
        ],
      },
      {
        id: 'sum_claim',
        use: 'code/sum-claim',
        label: 'Add up the claim',
        purpose: 'Returns totalCents, the sum of all lines. A line over 5000 cents is large: largeItems holds the what of each large line, in order. needsApproval is true when the total is over 20000 cents or any line is large.',
        from: { lines: '$.nodes.read_claim.lines' },
        takes: [claimLines],
        returns: [num('totalCents'), { name: 'largeItems', type: 'list' }, yesNo('needsApproval')],
        cases: [
          ['small claim', { lines: [{ what: 'taxi', cents: 1850 }, { what: 'lunch', cents: 1200 }] }, { totalCents: 3050, largeItems: [], needsApproval: false }],
          ['one large line', { lines: [{ what: 'hotel', cents: 12000 }, { what: 'lunch', cents: 1200 }] }, { totalCents: 13200, largeItems: ['hotel'], needsApproval: true }],
          ['exactly the line limit', { lines: [{ what: 'books', cents: 5000 }] }, { totalCents: 5000, largeItems: [], needsApproval: false }],
          ['many middle lines', { lines: [1, 2, 3, 4, 5].map((n) => ({ what: `day ${n}`, cents: 4500 })) }, { totalCents: 22500, largeItems: [], needsApproval: true }],
        ],
      },
    ]),
    script: [reply(component('code/read-claim', READ_CLAIM), component('code/sum-claim', SUM_CLAIM))],
  },
]
