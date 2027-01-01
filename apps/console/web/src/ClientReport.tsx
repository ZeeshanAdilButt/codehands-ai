import { useState } from 'react'
import { fetchFile, saveBlob, useGet } from './api'
import { Button, Dialog, ErrorBox, Field, Input, LinkButton, Notice, Select, toast } from './ui'

/** The button on the Cost screen that makes the client report. Everybody sees it; making one needs a licence. */
export function ClientReport({ workspace }: { workspace: string }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button onClick={() => setOpen(true)}>Client report</Button>
      {open && <ReportDialog workspace={workspace} onClose={() => setOpen(false)} />}
    </>
  )
}

function ReportDialog({ workspace, onClose }: { workspace: string; onClose: () => void }) {
  const licence = useGet<{ state: string }>('/api/licence')
  const [brand, setBrand] = useState('')
  const [client, setClient] = useState(workspace)
  const [days, setDays] = useState('30')
  const [customer, setCustomer] = useState('')
  const [costs, setCosts] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const allowed = licence.data?.state === 'active'
  const make = async () => {
    if (!allowed || busy || !brand.trim() || !client.trim()) return
    setBusy(true)
    setError(undefined)
    try {
      const q = new URLSearchParams({ days, brand, client, costs: String(costs), ...(customer.trim() ? { customer } : {}) })
      saveBlob(await fetchFile(`/api/report?${q}`), `report-${new Date().toISOString().slice(0, 10)}.html`)
      toast('The report is saved. Open it to read or print it.')
      onClose()
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return (
    <Dialog as="form" title="Client report" description="One page with the runs, results and decisions of this workspace, to send to a client or print as a PDF." onClose={onClose} onSubmit={() => void make()} busy={busy}
      footer={<><Button type="button" variant="quiet" onClick={onClose}>Cancel</Button><Button type="submit" variant="primary" loading={busy} disabled={!allowed || !brand.trim() || !client.trim()}>Save the report</Button></>}>
      <div className="col">
        <ErrorBox error={licence.error ?? error} />
        {licence.data && !allowed && <Notice action={<LinkButton size="sm" href="#/licence">Open Licence</LinkButton>}>The client report is part of Pro. It needs an active licence.</Notice>}
        <Field label="Your company"><Input maxLength={100} value={brand} onChange={(e) => setBrand(e.target.value)} /></Field>
        <Field label="Who it is for"><Input maxLength={100} value={client} onChange={(e) => setClient(e.target.value)} /></Field>
        <Field label="Period"><Select value={days} onChange={(e) => setDays(e.target.value)}><option value="7">Last 7 days</option><option value="30">Last 30 days</option><option value="90">Last 90 days</option></Select></Field>
        <Field label="Only this customer" optional help="The customer name as the Cost screen shows it."><Input maxLength={200} value={customer} onChange={(e) => setCustomer(e.target.value)} /></Field>
        <label className="check-row"><input type="checkbox" checked={costs} onChange={(e) => setCosts(e.target.checked)} /> Show what the AI cost</label>
      </div>
    </Dialog>
  )
}
