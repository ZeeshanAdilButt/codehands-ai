import { useState } from 'react'
import {
  Avatar, Badge, Button, Card, Chip, DataTable, Dialog, EmptyState, Field, Icon, IconButton, InlineError, Input, KeyHint, LinkButton, Menu, Notice, PageHeader, ProgressBar,
  SegmentedControl, Select, Skeleton, SkeletonLines, Starting, Stat, StatusText, Tabs, Textarea, Toolbar, Tooltip, confirmDialog, toast, type Column,
} from './ui'
import { ICON_SET, type IconName } from './icons'

interface Row { name: string; owner: string; runs: number; state: 'live' | 'draft' | 'failing' }
const ROWS: Row[] = [
  { name: 'Order intake', owner: 'Demo shop', runs: 412, state: 'live' },
  { name: 'Invoice matching', owner: 'Acme Support', runs: 96, state: 'draft' },
  { name: 'Ticket triage', owner: 'Acme Support', runs: 1280, state: 'failing' },
]
const COLUMNS: Column<Row>[] = [
  { key: 'name', header: 'Workflow', primary: true, sort: (r) => r.name, cell: (r) => r.name },
  { key: 'owner', header: 'Client', sort: (r) => r.owner, cell: (r) => r.owner, secondary: true },
  { key: 'runs', header: 'Runs', align: 'right', sort: (r) => r.runs, cell: (r) => r.runs.toLocaleString() },
  { key: 'state', header: 'State', sort: (r) => r.state, cell: (r) => <Chip status={r.state === 'live' ? 'success' : r.state === 'failing' ? 'danger' : 'neutral'}>{r.state}</Chip> },
]

function Section({ id, title, note, children }: { id: string; title: string; note?: string; children: React.ReactNode }) {
  return (
    <section className="ds-section" aria-labelledby={`ds-${id}`}>
      <div className="col" style={{ gap: 2 }}><h2 id={`ds-${id}`}>{title}</h2>{note && <p className="muted small">{note}</p>}</div>
      {children}
    </section>
  )
}

/** Everything the console is built from. It is drawn twice, once with the light tokens and once with the dark ones. */
function Showcase({ theme }: { theme: 'light' | 'dark' }) {
  const [tab, setTab] = useState('prompt')
  const [seg, setSeg] = useState('api')
  const [name, setName] = useState('')
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [starting, setStarting] = useState(false)
  const bad = name.trim().length > 0 && name.trim().length < 3
  return (
    <div className={`ds-frame ds-theme-${theme}`} aria-label={`${theme} theme`}>
      <h2>{theme === 'light' ? 'Light theme' : 'Dark theme'}</h2>

      <div className="col" style={{ gap: 'var(--s2)' }}>
        <h3>Buttons</h3>
        <div className="row">
          <Button variant="primary">Primary</Button><Button>Secondary</Button><Button variant="quiet">Quiet</Button><Button variant="danger">Danger</Button>
          <Button variant="primary" icon="plus">With icon</Button><Button size="sm">Small</Button><Button disabled>Disabled</Button>
          <Button variant="primary" loading={busy} onClick={() => { setBusy(true); setTimeout(() => setBusy(false), 1500) }}>{busy ? 'Saving' : 'Press to load'}</Button>
          <LinkButton href="#/design" iconRight="arrowRight">Link button</LinkButton>
          <IconButton icon="copy" label="Copy" /><IconButton icon="trash" label="Delete" variant="danger" /><IconButton icon="settings" label="Settings" variant="secondary" />
        </div>
      </div>

      <div className="col" style={{ gap: 'var(--s2)' }}>
        <h3>Badges, status and counts</h3>
        <div className="row">
          <Badge>Neutral</Badge><Badge status="accent">Accent</Badge><Badge status="success">Passing</Badge><Badge status="warning">Needs code</Badge><Badge status="danger">Failed</Badge>
          <StatusText tone="g">Live</StatusText><StatusText tone="w">Waiting</StatusText><StatusText tone="b">Failing</StatusText><span className="count">3</span><Avatar name="Acme" />
        </div>
        <p className="muted small">Coloured badges always carry an icon, so a state is never shown by colour alone.</p>
      </div>

      <div className="col" style={{ gap: 'var(--s2)' }}>
        <h3>Messages</h3>
        <Notice>Plain information.</Notice><Notice tone="good">It worked, and here is what changed.</Notice><Notice tone="warn">Be careful: this talks to a real system.</Notice><Notice tone="bad">That failed. Check the address and try again.</Notice>
        <div className="row"><Button size="sm" onClick={() => toast('Saved to the client folder.')}>Show a toast</Button><Button size="sm" onClick={() => toast('Could not reach the server.', true)}>Show an error toast</Button><Button size="sm" onClick={() => toast('Step deleted.', { action: { label: 'Undo', onClick: () => toast('Restored.') } })}>Toast with Undo</Button></div>
      </div>

      <div className="col" style={{ gap: 'var(--s2)' }}>
        <h3>Fields</h3>
        <div className="form-grid">
          <Field label="Name" help="Shown to your client. At least 3 letters." error={bad ? 'Use at least 3 letters.' : undefined}><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme orders" /></Field>
          <Field label="Role"><Select defaultValue="staff"><option value="staff">Client staff</option><option value="admin">Client admin</option></Select></Field>
          <Field label="Notes" optional help="Only you see this."><Textarea rows={2} placeholder="Anything to remember" /></Field>
          <Field label="Locked" help="This one cannot change."><Input value="demo-orders" readOnly /></Field>
        </div>
      </div>

      <div className="col" style={{ gap: 'var(--s2)' }}>
        <h3>Tabs, choices, tooltip, keys, menu</h3>
        <Tabs label="Example" value={tab} onChange={setTab} tabs={[['prompt', 'Prompt'], ['tools', 'Tools'], ['history', 'History', 4]]} />
        <div className="row">
          <SegmentedControl label="Ask with" value={seg} onChange={setSeg} options={[{ id: 'api', label: 'API key' }, { id: 'claude', label: 'Claude Code' }, { id: 'codex', label: 'Codex' }]} />
          <Tooltip text="A short label for an icon"><Button variant="quiet" icon="info" aria-label="About tooltips" /></Tooltip>
          <KeyHint keys={['Ctrl', 'K']} /><KeyHint keys="?" />
          <Menu label="Example menu" trigger={<span className="btn">Menu <Icon name="chevronDown" /></span>} items={[{ label: 'Rename', icon: 'pencil', onSelect: () => toast('Rename') }, { label: 'Copy link', icon: 'copy' }, { separator: true, label: '' }, { label: 'Delete', icon: 'trash', danger: true }]} />
        </div>
        <ProgressBar value={5} max={9} label="Topics known" />
      </div>

      <div className="col" style={{ gap: 'var(--s2)' }}>
        <h3>Table</h3>
        <Card flush><DataTable caption="Example workflows" columns={COLUMNS} rows={ROWS} rowKey={(r) => r.name} rowHref={() => '#/design'} defaultSort={{ key: 'runs', dir: 'desc' }} actions={(r) => <Button size="sm">Open {r.name.split(' ')[0]}</Button>} /></Card>
      </div>

      <div className="col" style={{ gap: 'var(--s2)' }}>
        <h3>Cards, empty states, loading, errors</h3>
        <div className="cards">
          <Card title="Last 7 days" description="How this workflow did." actions={<Chip status="success">98% done</Chip>}><div className="row"><Stat label="Runs" value="412" /><Stat label="Cost" value="$3.18" note="$0.008 a run" /></div></Card>
          <Card title="Nothing here yet" flush><EmptyState icon="inbox" title="No reviews waiting" action={<LinkButton size="sm" href="#/runs">See the runs</LinkButton>}>Runs that need a person to decide show up here.</EmptyState></Card>
          <Card title="Loading" flush><div className="loading"><SkeletonLines n={3} /></div></Card>
          <Card title="Failed to load" flush><InlineError message="The server answered 500." onRetry={() => toast('Trying again')} /></Card>
        </div>
        <div className="row"><Skeleton w={120} /><Skeleton w={64} h={28} round /> <span className="muted small">Skeleton blocks, for a screen that loads. The spinner is for work inside a control (press the loading button above).</span></div>
        <div className="row"><Button disabled={starting} onClick={() => { setStarting(true); setTimeout(() => setStarting(false), 4000) }}>Show the start screen</Button> <span className="muted small">The whole page while the app opens. It shows here for four seconds.</span></div>
        {starting && <div className="ds-starting"><Starting /></div>}
      </div>

      <div className="col" style={{ gap: 'var(--s2)' }}>
        <h3>Dialogs</h3>
        <div className="row">
          <Button onClick={() => setOpen(true)}>Open a dialog</Button>
          <Button variant="danger" onClick={async () => toast((await confirmDialog({ title: 'Remove the schedule?', body: 'It stops starting runs. You can add it again later.', tone: 'danger', confirmLabel: 'Remove it' })) ? 'Removed.' : 'Kept.')}>Ask to confirm</Button>
        </div>
        {open && <Dialog title="Rename the workflow" description="The name shows on every screen." onClose={() => setOpen(false)} as="form" onSubmit={() => { setOpen(false); toast('Renamed.') }} footer={<><Button onClick={() => setOpen(false)}>Cancel</Button><Button variant="primary" type="submit">Rename</Button></>}><Field label="New name"><Input autoFocus defaultValue="Order intake" /></Field></Dialog>}
      </div>
    </div>
  )
}

const SCALE: [string, string][] = [['Heading 1', 'var(--t-2xl)'], ['Stat value', 'var(--t-xl)'], ['Heading 2', 'var(--t-lg)'], ['Body', 'var(--t-md)'], ['Small', 'var(--t-sm)'], ['Caption', 'var(--t-xs)']]
const TOKENS = ['bg', 'surface', 'sunk', 'ink', 'muted', 'line', 'accent', 'accent-soft', 'good', 'warn', 'bad']

/** The living reference for the design system. Not in the navigation: open it at #/design. */
export function Design() {
  return (
    <>
      <PageHeader title="Design system" description="The pieces every Code Hands AI screen is built from. Shown below in the light and the dark theme. The rules are in docs/design-system.md." breadcrumbs={[{ label: 'Home', href: '#/' }, { label: 'Design' }]} actions={<Toolbar label="Page tools"><Button size="sm" icon="refresh" onClick={() => location.reload()}>Reload</Button></Toolbar>} />
      <Section id="tokens" title="Tokens" note="One scale for everything. Spacing 4, 8, 12, 16, 24, 32. Radius 6, 8, 12. Type 12, 13, 14, 16, 20, 24.">
        <div className="ds-demo">
          <div className="ds-swatches">{TOKENS.map((t) => <div key={t} className="ds-swatch"><i style={{ background: `var(--${t})` }} /><code>--{t}</code></div>)}</div>
          <div className="col ds-type" style={{ width: '100%' }}>{SCALE.map(([n, s]) => <div key={n}><small>{n}</small><span style={{ fontSize: s, fontWeight: n.startsWith('Heading') || n === 'Stat value' ? 600 : 400 }}>Calm and clear</span></div>)}</div>
          <div className="ds-space">{[4, 8, 12, 16, 24, 32].map((n) => <div key={n} className="col" style={{ alignItems: 'center', gap: 4 }}><span style={{ width: n, height: n }} /><span className="muted small">{n}</span></div>)}</div>
          <div className="row">{[6, 8, 12, 999].map((r) => <span key={r} style={{ width: 56, height: 36, border: '1px solid var(--line)', borderRadius: r, display: 'grid', placeItems: 'center', fontSize: 12 }}>{r === 999 ? 'pill' : r}</span>)}</div>
        </div>
      </Section>
      <Section id="icons" title="Icons" note="One inline set, drawn on a 24 grid with a 1.75 stroke. Use Icon name=...">
        <div className="ds-demo">{(Object.keys(ICON_SET) as IconName[]).map((n) => <Tooltip key={n} text={n}><span className="row" style={{ width: 32, height: 32, justifyContent: 'center' }} tabIndex={0}><Icon name={n} size={18} /></span></Tooltip>)}</div>
      </Section>
      <Section id="components" title="Components">
        <div className="ds-themes"><Showcase theme="light" /><Showcase theme="dark" /></div>
      </Section>
    </>
  )
}
