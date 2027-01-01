// Makes the export files of the record migration blueprint: blueprints/record-migration/fixtures/.
// Run: pnpm --dir packages/documents exec tsx scripts/make-old-system-exports.ts
// Every customer and amount is invented. Each file has its own time, because that is what tells one export from another.
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const out = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../blueprints/record-migration/fixtures')
mkdirSync(out, { recursive: true })

type Row = Record<string, string>
const FIELDS = ['KNR', 'NAME1', 'STAT', 'STATDT', 'ERFDAT', 'SALDO', 'ZKNR', 'KZ3']
const START = ['Alder', 'Brook', 'Cinder', 'Dorn', 'Elm', 'Fallow', 'Gale', 'Heron', 'Iron', 'Juniper', 'Kestrel', 'Lark', 'Moss', 'Nettle', 'Otter', 'Pike', 'Quill', 'Rowan', 'Sedge', 'Tarn']
const END = ['ford Tools', 'gate Joinery', 'mere Supplies', 'wick Metalwork', 'ley Interiors', 'holm Boats', 'stead Garden Centre', 'moor Electrics', 'by Roofing', 'field Workshop']
const two = (n: number) => String(n).padStart(2, '0')
const german = (cents: number) => `${cents < 0 ? '-' : ''}${Math.floor(Math.abs(cents) / 100).toString().replace(/\B(?=(\d{3})+$)/g, '.')},${two(Math.abs(cents) % 100)}`

/** Record `i`: always the same one. Its dates can be read in one way only. */
function row(i: number, more: Row = {}): Row {
  const year = 1998 + (i * 7) % 26
  const closed = i % 13 === 0
  const day = 13 + (i * 5) % 15
  const month = 1 + (i * 3) % 12
  return {
    KNR: String(7000 + i),
    NAME1: `${START[i % 20]}${END[Math.floor(i / 20) % 10]}`,
    STAT: closed ? '9' : '1',
    // nine of these codes are from before 2016, when 9 still meant closed
    STATDT: closed ? `${two(day)}.${two(month)}.${i % 2 ? 2011 : 2019}` : '',
    ERFDAT: i % 4 === 0 ? `${two(month)}/${two(day)}/${year}` : `${two(day)}/${two(month)}/${year}`,
    SALDO: german((i * 7919) % 250_000 - 20_000),
    ZKNR: i % 25 === 0 ? String(7000 + i - 1) : '',
    KZ3: i % 9 === 0 ? 'X' : '',
    ...more,
  }
}
const cents = (s: string) => Math.round(Number(s.replace(/\./g, '').replace(',', '.')) * 1000)

function file(name: string, rows: Row[], o: { at?: string; fields?: string[]; cut?: number } = {}) {
  const fields = o.fields ?? FIELDS
  const total = rows.reduce((n, r) => n + cents(r.SALDO!), 0)
  const places = total % 10 ? 3 : 2
  const sum = (total / 1000).toFixed(places).replace('.', ',')
  const lines = [`#EXPORT;KUNDEN;${o.at ?? '2026-12-05 18:00'}`, fields.join(';'), ...rows.map((r) => fields.map((f) => r[f] ?? '').join(';')), `#END;${rows.length};${sum}`]
  writeFileSync(resolve(out, name), `${lines.slice(0, o.cut ?? lines.length).join('\n')}\n`)
}
const some = (n: number, change: Record<number, Row> = {}) => Array.from({ length: n }, (_, i) => row(i + 1, change[i + 1]))

file('customers-200.csv', some(200))
file('customers-dates.csv', some(12, { 3: { ERFDAT: '03/04/2011' }, 7: { ERFDAT: '05/06/2012' }, 9: { ERFDAT: '04/04/2012' }, 10: { STAT: '7' } }), { at: '2026-12-05 18:02' })
file('customers-parent.csv', some(10, { 2: { ERFDAT: '00/00/0000' }, 5: { ZKNR: '7002' } }), { at: '2026-12-05 18:03' })
file('customers-letter.csv', [...some(10), row(4, { KNR: '7004A', NAME1: 'Elmford Tools, second counter' })], { at: '2026-12-05 18:04' })
file('customers-long-name.csv', some(10, { 6: { NAME1: 'Gale and Daughters Agricultural Machinery Repairs' } }), { at: '2026-12-05 18:05' })
file('customers-cents.csv', some(10, { 1: { SALDO: '12,345' }, 2: { SALDO: '20,115' }, 3: { SALDO: '7,225' } }), { at: '2026-12-05 18:06' })
file('customers-november.csv', some(10), { at: '2026-11-30 18:00' })
file('customers-more-fields.csv', some(10).map((r, i) => ({ ...r, FAX: '', TEL: `0555 01${two(i)}`, ORT: i % 2 ? 'Tarnwick' : 'Corveth', VKB: i % 3 ? 'N' : 'S' })), { at: '2026-12-05 18:08', fields: [...FIELDS, 'FAX', 'TEL', 'ORT', 'VKB'] })
file('customers-cut-off.csv', some(12), { at: '2026-12-05 18:09', cut: 9 })
console.log(`written to ${out}`)
