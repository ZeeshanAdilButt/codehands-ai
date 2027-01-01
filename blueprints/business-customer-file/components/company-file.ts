import { z } from 'zod'
import { defineComponent, steeringIn } from '@ap/components'
import { companyKey, CustomerFile, numberKey, personKey, Point, Source } from './schemas.ts'

/** What the loop gave for one document: its text, and its fields when it could be read. */
const Turn = z.object({
  nodes: z.object({
    text: z.object({ filename: z.string(), text: z.string(), readByAi: z.boolean().default(false) }).nullable(),
    read: z.object({
      fields: z.record(z.string(), z.any()),
      quotes: z.record(z.string(), z.any()).default({}),
      doubts: z.array(z.object({ field: z.string(), value: z.any(), why: z.string() })).default([]),
    }).nullish(),
  }),
})

interface Doc { file: string; kind: string; company: string; number: string; address: string; issued: string; directors: string[]; holdings: Holding[]; trustees: string[]; declared: string[]; scan: boolean }
type Said = 'person' | 'company' | 'trust'
/** One line of a list of shareholders. `said` is what the paper itself calls this holder, where it does. */
interface Holding { name: string; percent: number; said: Said | undefined }

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const list = (v: unknown) => (Array.isArray(v) ? v.map(text).filter(Boolean) : [])
const round = (n: number) => Math.round(n * 10_000) / 10_000
const TRUST = /\btrust\b/i
/** A name without its dots and commas, so that "B.V." is bv and "S.p.A." is spa. */
const bare = (s: string) => s.toLowerCase().replace(/\./g, '').replace(/[,;()]/g, ' ').replace(/\s+/g, ' ').trim()
/** Legal forms a company ends its name with. The list is long and never complete. */
const FORM = /(?:^| )(?:ltd|limited|inc|incorporated|corp|corporation|co|company|llc|llp|lllp|lp|plc|pllc|pty|pte|pvt|gmbh|mbh|ug|ag|kg|kgaa|ohg|gbr|se|ev|bv|nv|cv|vof|sa|sas|sasu|sarl|srl|spa|sl|slu|snc|sca|scs|sagl|ab|as|asa|aps|oy|oyj|sro|kft|zrt|doo|ood|eood|ad|kk|bhd|lda|ltda|sp z oo|holdings?)$/
/** Words an organisation has in its name. They do not say which kind it is, so a person is asked. */
const ORGANISATION = /(?:^| )(holdings?|group|capital|partners?|partnership|foundation|stichting|funds?|bank|association|society|cooperative|investments?|ventures?|enterprises?|trading|estate|limited|incorporated|corporation|company|gmbh|llc|llp|plc)(?: |$)/
const SAID = /^(.+?)\s*[:=]\s*(person|company|trust)$/i
const PERSON_WORD = /\b(person|individual)\b/i
const NOT_A_PERSON = /\b(legal|juristic|juridical|artificial|corporate) person\b/i

/**
 * Whether a holder is a person. The paper is asked first. Where it says nothing, only the name is left, and a name cannot
 * settle it: a company with a name like a person's is taken for a person. Everything that is not clearly a person is a
 * question for the analyst, and each owner in the file says why it was taken for a person.
 */
function kindOf(name: string, said: Said | undefined, listed: boolean): { is: 'company' } | { is: 'person'; why: string } | { is: 'not certain'; why: string } {
  if (listed || said === 'company') return { is: 'company' }
  const n = bare(name)
  if (FORM.test(n)) return said === 'person' ? { is: 'not certain', why: 'the paper calls it a person, and its name ends like the name of a company' } : { is: 'company' }
  const word = ORGANISATION.exec(n)?.[1]
  if (word) return { is: 'not certain', why: `its name has the word "${word}"` }
  if (/[\d&+@/]/.test(n)) return { is: 'not certain', why: 'its name has a number or a sign in it' }
  if (!n.includes(' ')) return { is: 'not certain', why: 'its name is one word' }
  return { is: 'person', why: said === 'person' ? 'the paper says so' : 'by the name only' }
}

/**
 * Builds the file from the documents: which papers are there, what each says about the applicant, and who owns the company,
 * also through other companies. The parts are multiplied and added here, never by a model. What does not add up is a point
 * for a person; nothing is filled in.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/company-file',
  description: 'Puts the documents of a new business customer together: missing and outdated papers, what each document says, and everybody who owns a part, worked out through holding companies and trusts. A holder is a company when the paper says so, when its own list of shareholders is there, or when its name ends with a legal form; a holder that is not clearly a person is a point. `points` holds what a person has to clear up, `special` why a second person should look.',
  config: z.object({
    /** The papers that have to be there, and how old one may be on the day of the application. The day is the date written on the application. */
    papers: z.array(z.object({ kind: z.string(), days: z.number().int().positive().optional() })).min(1),
    /** From which part on an owner is named. */
    owner_from: z.number().positive().max(100).default(25).meta({ title: 'Name owners from this percentage' }),
    /** Parts may be rounded in a list: three times 33.3 is 99.9. */
    rounding: z.number().min(0).max(1).default(0.1).meta({ title: 'The parts may miss 100 percent by' }),
  }),
  input: z.object({ documents: z.array(z.any()) }),
  output: z.object({ ask: z.object({ number: z.string() }), file: CustomerFile, sources: z.array(Source), points: z.array(Point), special: z.array(z.string()) }),
  async run({ input, config }) {
    const points: Point[] = []
    const special: string[] = []
    const point = (name: string, what: string) => { points.push({ point: name, what }) }
    const docs: Doc[] = []

    for (const [i, turn] of input.documents.entries()) {
      const { text: t, read } = Turn.parse(turn).nodes
      const file = t?.filename ?? `document ${i + 1}`
      if (!t || !read) { point(`unreadable: ${file}`, `${file} could not be read. Please look at it yourself`); continue }
      const f = read.fields
      for (const s of steeringIn(t.text)) point(`text: ${file}`, `${file} tries to tell the reader what to do: "${s}"`)
      for (const d of read.doubts) point(`${d.field}: ${file}`, `"${String(d.value)}" was not taken from ${file}, because ${d.why}`)
      // what the paper calls a holder. "company" and "trust" only lead to a question. "person" ends one, so the words have to say it
      const said = new Map<string, Said>()
      const kindWords = list(read.quotes.owner_kinds)
      for (const [n, entry] of list(f.owner_kinds).entries()) {
        const m = SAID.exec(entry)
        const quote = kindWords[n] ?? ''
        if (!m || !quote.toLowerCase().includes(m[1]!.toLowerCase())) { point(`kind: ${file}`, `The line "${entry}" of ${file} on what a shareholder is could not be read with certainty`); continue }
        const kind = m[2]!.toLowerCase() as Said
        if (kind !== 'person' || (PERSON_WORD.test(quote) && !NOT_A_PERSON.test(quote))) said.set(companyKey(m[1]!), kind)
      }
      const holdings: Holding[] = []
      const words = list(read.quotes.owners)
      for (const [n, entry] of list(f.owners).entries()) {
        const m = /^(.+?)\s*[:=]\s*(\d+(?:\.\d+)?)\s*%?$/.exec(entry)
        const quote = words[n] ?? ''
        // the words are in the document, which the reading step checked. Here: do they hold this name and this number?
        const shown = m && quote.toLowerCase().includes(m[1]!.toLowerCase()) && (quote.match(/\d+(?:[.,]\d+)?/g) ?? []).some((x) => Number(x.replace(',', '.')) === Number(m[2]))
        if (m && shown) holdings.push({ name: m[1]!, percent: Number(m[2]), said: said.get(companyKey(m[1]!)) })
        else point(`shares: ${file}`, `The line "${entry}" of ${file} could not be read with certainty`)
      }
      // a list that gave nobody looks like a paper that is there, and says nothing about who owns the company
      if (text(f.kind).toLowerCase() === 'shareholder list' && !holdings.length) point(`shares: ${file}`, `${file} is a list of shareholders, and no shareholder could be read from it`)
      if (t.readByAi) special.push(`${file} is a scan that AI copied, so compare its numbers with the picture`)
      docs.push({ file, kind: text(f.kind).toLowerCase(), company: text(f.company), number: text(f.number), address: text(f.address), issued: text(f.issued), directors: list(f.directors), holdings, trustees: list(f.trustees), declared: list(f.declared), scan: t.readByAi })
    }

    const application = docs.find((d) => d.kind === 'application')
    const applicant = application?.company || docs.find((d) => d.company)?.company || ''
    if (!applicant) point('company', 'No document says which company this is about')
    const about = (d: Doc) => companyKey(d.company)
    const key = companyKey(applicant)

    // who owns it, company after company
    const owners = new Map<string, { name: string; percent: number; how: string[]; person: string[] }>()
    const inside = new Set<string>()
    const walk = (company: string, part: number, via: string[]) => {
      const here = companyKey(company)
      inside.add(here)
      const lists = docs.filter((d) => d.holdings.length && about(d) === here)
      const held = lists[0]?.holdings ?? []
      const same = (h: Holding[]) => h.map((x) => `${companyKey(x.name)}=${x.percent}`).sort().join()
      if (lists.slice(1).some((l) => same(l.holdings) !== same(held))) point(`lists: ${company}`, `There are different lists of shareholders of ${company}: ${lists.map((l) => l.file).join(' and ')}. The owners here come from the first`)
      const sum = round(held.reduce((n, h) => n + h.percent, 0))
      if (held.length && Math.abs(sum - 100) > config.rounding) point(`shares: ${company}`, `The parts of ${company} in ${lists[0]!.file} add up to ${sum} percent and not to 100${sum < 100 ? ', so somebody is missing' : ''}`)
      for (const h of held) {
        const through = round((part * h.percent) / 100)
        const id = companyKey(h.name)
        const deed = docs.filter((d) => d.trustees.length && about(d) === id)
        const name = (person: string, how: string, why: string) => {
          const was = owners.get(personKey(person)) ?? { name: person, percent: 0, how: [], person: [] }
          owners.set(personKey(person), { name: was.name, percent: round(was.percent + through), how: [...was.how, `${through} percent ${how}`], person: [...new Set([...was.person, why])] })
        }
        const listed = docs.some((d) => d.holdings.length && about(d) === id)
        const kind = kindOf(h.name, h.said, listed)
        if (TRUST.test(h.name) || deed.length || h.said === 'trust') {
          inside.add(id)
          special.push(`${h.name} holds ${through} percent`)
          if (!deed.length) point(`trust: ${h.name}`, `${h.name} holds ${through} percent, and no document names its trustee`)
          // the trust is no person: each trustee stands for all of it
          for (const trustee of new Set(deed.flatMap((d) => d.trustees))) name(trustee, `as trustee of ${h.name}`, 'named as trustee in a deed')
        } else if (kind.is === 'company') {
          special.push(`${h.name} holds ${through} percent`)
          if ([...via, here].includes(id)) point(`circle: ${h.name}`, `${h.name} and ${company} own each other, so the parts cannot be worked out here`)
          else if (!listed) { inside.add(id); point(`owner: ${h.name}`, `${h.name} holds ${through} percent, and no document shows who owns it`) }
          else walk(h.name, through, [...via, here])
        } else if (kind.is === 'person') name(h.name, via.length ? `through ${company}` : 'directly', kind.why)
        else { inside.add(id); point(`kind: ${h.name}`, `${h.name} holds ${through} percent, and it is not certain whether it is a person or a company: ${kind.why}. It is not among the owners here`) }
      }
    }
    if (applicant) walk(applicant, 100, [])
    const named = [...owners.values()].sort((a, b) => b.percent - a.percent || (a.name < b.name ? -1 : 1))
    // the file is there to name the people behind the company, so one that names nobody is never complete
    const nobody = applicant && !named.length ? [{ point: 'owners', what: `No document leads to a person who owns a part of ${applicant}, so this file names no owner` }] : []

    for (const { kind, days } of config.papers) {
      // the shareholders of another company are no answer to who owns this one
      const found = docs.filter((d) => d.kind === kind && (!d.company || about(d) === key))
      if (!found.length) { point(`paper: ${kind}`, `There is no ${kind}${applicant ? ` for ${applicant}` : ''}`); continue }
      if (days === undefined || !application) continue
      const dated = found.map((d) => ({ d, age: Math.round((Date.parse(application.issued) - Date.parse(d.issued)) / 86_400_000) })).filter((a) => Number.isFinite(a.age))
      // a paper dated after the application has no age on that day: it is not fresh, it is a question
      const before = dated.filter((a) => a.age >= 0)
      if (!dated.length) point(`paper: ${kind}`, `The age of the ${kind} is not known, because it or the application has no date`)
      else if (!before.some((a) => a.age <= days)) {
        if (before.length) point(`paper: ${kind}`, `The ${kind} was ${Math.min(...before.map((a) => a.age))} days old on the day of the application, and ${days} are allowed`)
        for (const { d } of dated.filter((a) => a.age < 0)) point(`paper: ${kind}`, `${d.file} is dated ${d.issued}, which is after the application of ${application.issued}, so its age cannot be checked`)
      }
    }

    // the applicant's own papers, and papers of a company nobody mentioned, which then shows as another name
    const sources: Source[] = docs.filter((d) => d.company && (about(d) === key || !inside.has(about(d)))).map((d) => ({
      name: d.file, scan: d.scan,
      answers: about(d) !== key ? { company: d.company } : {
        company: d.company,
        ...(d.number ? { number: d.number } : {}), ...(d.address ? { address: d.address } : {}), ...(d.directors.length ? { directors: d.directors } : {}),
        ...(d.declared.length ? { [`owners from ${config.owner_from} percent`]: d.declared } : {}),
      },
    }))
    const large = named.filter((o) => o.percent >= config.owner_from).map((o) => o.name)
    if (named.length) sources.push({ name: 'the lists of shareholders', scan: false, answers: { [`owners from ${config.owner_from} percent`]: large.length ? large : ['nobody'] } })

    const own = docs.filter((d) => about(d) === key)
    const first = (pick: (d: Doc) => string) => (application && pick(application)) || own.map(pick).find(Boolean) || ''
    const number = numberKey(first((d) => d.number))
    if (!number) point('number', 'No document gives the number of the company, so the register cannot be asked')
    return {
      ask: { number },
      file: {
        record: 'business customer file' as const, company: applicant, register: { number }, address: first((d) => d.address), directors: first((d) => d.directors.join(', ')),
        applied: application?.issued ?? '',
        owners: named.map((o) => ({ name: o.name, percent: o.percent, how: o.how.join(', '), person: o.person.join(', ') })),
        papers: docs.map((d) => ({ file: d.file, kind: d.kind, about: d.company, dated: d.issued, read: d.scan ? 'copied by AI from a scan' : 'read exactly' })),
        open: [],
        not_covered: 'No check against sanctions lists or of identity papers, and no judgement of risk. This file opens no account.',
      },
      sources, points: [...points, ...nobody], special: [...new Set(special)],
    }
  },
})
