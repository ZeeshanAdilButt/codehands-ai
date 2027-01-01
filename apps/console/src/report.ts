import type { DatabaseRoot } from '@ap/ports'

export interface ReportOptions {
  days: number
  /** The name of the agency, at the top. */
  brand: string
  /** Who the report is for. */
  client: string
  /** Only the runs of this customer. */
  customer?: string
  showCosts: boolean
  now?: Date
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const words = (name: string) => (name.charAt(0).toUpperCase() + name.slice(1)).replace(/[-_]+/g, ' ')
const n = (x: number) => x.toLocaleString('en-US')
const usd = (x: number) => `$${x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: x > 0 && x < 0.1 ? 4 : 2 })}`
const date = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })

/**
 * The client report: one web page in one file, to send to a client or to print as a PDF. It counts live runs only, as the
 * Cost screen does, and holds no text out of a run.
 */
export async function clientReport(root: DatabaseRoot, tenant: string, o: ReportOptions): Promise<string> {
  const to = o.now ?? new Date()
  const from = new Date(to.getTime() - o.days * 86400_000)
  const db = root.forTenant(tenant)
  const args = [from.toISOString(), to.toISOString(), o.customer ?? null]
  const where = `r.created_at >= $1 and r.created_at <= $2 and ($3::text is null or r.customer = $3) and r.mode = 'live'`
  const flows = await db.query<{ workflow: string; runs: number; finished: number; failed: number; cancelled: number; open: number; cost: number }>(
    `select r.workflow, count(*)::int as runs, count(*) filter (where r.status = 'finished')::int as finished, count(*) filter (where r.status = 'failed')::int as failed,
       count(*) filter (where r.status = 'cancelled')::int as cancelled, count(*) filter (where r.status in ('queued', 'running', 'waiting'))::int as open, coalesce(sum(r.cost_usd), 0)::float as cost
     from runs r where ${where} group by 1 order by runs desc, 1`, args)
  const people = (await db.query<{ n: number }>(`select count(*)::int as n from reviews v join runs r on r.id = v.run_id where v.answered_at is not null and ${where}`, args))[0].n
  const sum = (k: 'runs' | 'finished' | 'failed' | 'cancelled' | 'open' | 'cost') => flows.reduce((t, f) => t + Number(f[k]), 0)
  const ended = sum('finished') + sum('failed')
  const tile = (value: string, label: string) => `<div><b>${value}</b><span>${label}</span></div>`
  const head = ['Workflow', 'Runs', 'Finished', 'Failed', 'Cancelled', 'Still open', ...(o.showCosts ? ['AI cost'] : [])]
  const row = (f: (typeof flows)[number]) => `<tr><th scope="row">${esc(words(f.workflow))}</th>${[f.runs, f.finished, f.failed, f.cancelled, f.open].map((x) => `<td>${n(x)}</td>`).join('')}${o.showCosts ? `<td>${usd(f.cost)}</td>` : ''}</tr>`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${esc(o.client)}: automation report</title>
<style>
body { margin: 0 auto; max-width: 820px; padding: 48px 32px; font: 16px/1.5 system-ui, "Segoe UI", sans-serif; color: #17181c; background: #fff }
.brand { font-weight: 600; color: #55575f } h1 { margin: 4px 0 0; font-size: 32px; line-height: 1.2 } .when { color: #55575f; margin: 6px 0 32px }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; margin-bottom: 36px }
.tiles div { background: #f4f5f7; border-radius: 10px; padding: 16px; -webkit-print-color-adjust: exact; print-color-adjust: exact } .tiles b { display: block; font-size: 26px } .tiles span { color: #55575f; font-size: 14px }
.scroll { overflow-x: auto } table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums } th, td { padding: 10px 8px; border-bottom: 1px solid #e2e3e8; text-align: right } th:first-child { text-align: left } thead th { font-size: 13px; color: #55575f }
footer { margin-top: 32px; font-size: 13px; color: #55575f } tr { break-inside: avoid }
@media print { body { padding: 0 } }
</style>
</head>
<body>
<div class="brand">${esc(o.brand)}</div>
<h1>Automation report for ${esc(o.client)}</h1>
<p class="when">${date(from)} to ${date(to)}${o.customer ? `, customer ${esc(o.customer)}` : ''}</p>
${flows.length ? `<div class="tiles">
${[tile(n(sum('runs')), 'runs'), tile(ended ? `${Math.floor((sum('finished') / ended) * 100)}%` : '-', 'finished without failing'), tile(n(people), 'decisions by a person'), ...(o.showCosts ? [tile(usd(sum('cost')), 'AI cost')] : [])].join('\n')}
</div>
<div class="scroll"><table><thead><tr>${head.map((h) => `<th scope="col">${h}</th>`).join('')}</tr></thead><tbody>
${flows.map(row).join('\n')}
</tbody></table></div>` : '<p>No workflow ran in this period.</p>'}
<footer>Tests and reruns are left out. The percentage compares runs that finished with runs that failed; cancelled and open runs are not in it. Dates are in UTC.</footer>
</body>
</html>
`
}
