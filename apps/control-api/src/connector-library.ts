/**
 * The connector library: every connection kind the platform can open, in plain words, for the Connectors screen and
 * for the Ask AI interview. A connection row is a name, a kind, non-secret settings and the name of a secret in the
 * vault. The secret itself comes from an environment variable on the machine that runs the API, or from the encrypted
 * local vault file the console writes (`FileVault`). A secret never travels from the server back to a browser.
 */
export interface ConnectorField {
  key: string
  label: string
  placeholder?: string
  required?: boolean
  help?: string
  /** Setting is a value of a list (for example the sign-in style of a REST API). */
  options?: string[]
  /** Show this field only while another field has one of these values. */
  showIf?: { key: string; in: string[] }
}

export interface SecretField {
  key: string
  label: string
  help?: string
}

/** How the typed secret parts become the one string the vault holds: as it is (one part) or as a JSON object. */
export interface SecretSpec {
  format: 'plain' | 'json'
  fields: SecretField[]
}

export interface ConnectorKind {
  kind: string
  label: string
  group: 'email' | 'business system' | 'database' | 'web' | 'chat'
  /** One sentence for the owner, no jargon. */
  summary: string
  /** What the box talks to: an `http` style connection or a `database`. */
  port: 'http' | 'database'
  /** What the secret holds, so the owner knows what to put in. */
  secret: string
  /** The secret parts the form asks for. */
  secretSpec: SecretSpec
  /** A kind whose secret depends on a setting (REST: the sign-in style). */
  secretBy?: { key: string; specs: Record<string, SecretSpec> }
  /** Whether the connection normally changes things in the other system. */
  canWrite: boolean
  fields: ConnectorField[]
  /** Library components that use a connection of this kind. */
  components: string[]
  /** The one read-only call that Test makes, in words. */
  testCall: string
}

const url = (label: string, placeholder: string): ConnectorField => ({ key: 'baseUrl', label, placeholder, required: true })
const plain = (key: string, label: string, help?: string): SecretSpec => ({ format: 'plain', fields: [{ key, label, help }] })
const json = (...f: [string, string][]): SecretSpec => ({ format: 'json', fields: f.map(([key, label]) => ({ key, label })) })

export const CONNECTOR_LIBRARY: ConnectorKind[] = [
  { kind: 'gmail', label: 'Gmail', group: 'email', port: 'http', canWrite: true, summary: 'Read a Gmail mailbox, label messages and send replies.', secret: 'the Google client id, client secret and a refresh token', secretSpec: json(['clientId', 'Google client id'], ['clientSecret', 'Google client secret'], ['refreshToken', 'Refresh token']), fields: [], components: ['triggers/email', 'actions/send-email'], testCall: 'reads the mailbox profile' },
  {
    kind: 'smtp', label: 'Email (IMAP and SMTP)', group: 'email', port: 'http', canWrite: true, summary: 'Read and send mail through any provider that offers IMAP and SMTP.', secret: 'the mailbox password', secretSpec: plain('password', 'Mailbox password'),
    fields: [
      { key: 'host', label: 'Outgoing mail server (SMTP)', placeholder: 'smtp.example.com', required: true },
      { key: 'port', label: 'SMTP port', placeholder: '587' },
      { key: 'user', label: 'Login (usually the email address)', placeholder: 'orders@example.com', required: true },
      { key: 'from', label: 'Send as', placeholder: 'Orders <orders@example.com>' },
      { key: 'imap.host', label: 'Incoming mail server (IMAP), to read mail', placeholder: 'imap.example.com' },
      { key: 'imap.mailbox', label: 'Mailbox to read', placeholder: 'INBOX' },
    ],
    components: ['triggers/email', 'actions/send-email'], testCall: 'only opens the connection, nothing is sent',
  },
  { kind: 'hubspot', label: 'HubSpot', group: 'business system', port: 'http', canWrite: true, summary: 'Find and update contacts, companies and deals.', secret: 'a HubSpot private app access token', secretSpec: plain('token', 'Access token'), fields: [], components: ['actions/http-request'], testCall: 'lists one contact' },
  { kind: 'odoo', label: 'Odoo', group: 'business system', port: 'http', canWrite: true, summary: 'Read products and customers, create draft sale orders.', secret: 'an Odoo API key of a dedicated user', secretSpec: plain('apiKey', 'API key'), fields: [url('Odoo address', 'https://company.odoo.com'), { key: 'database', label: 'Database name' }], components: ['actions/http-request'], testCall: 'only opens the connection, nothing is sent' },
  { kind: 'business-central', label: 'Business Central', group: 'business system', port: 'http', canWrite: true, summary: 'Read items and customers, create sales orders in Dynamics 365 Business Central.', secret: 'the Microsoft app client id and client secret', secretSpec: json(['clientId', 'Application (client) id'], ['clientSecret', 'Client secret value']), fields: [{ key: 'tenantId', label: 'Microsoft tenant id', required: true }, { key: 'environment', label: 'Environment', placeholder: 'Production', required: true }], components: ['actions/http-request'], testCall: 'lists the companies' },
  {
    kind: 'rest', label: 'Any web service (REST)', group: 'web', port: 'http', canWrite: true, summary: 'Call any web API with an API key, a token, a password or OAuth.', secret: 'depends on the sign-in style',
    secretSpec: plain('token', 'Secret'),
    secretBy: {
      key: 'authType',
      specs: {
        api_key: plain('apiKey', 'API key'),
        bearer: plain('token', 'Token'),
        basic: json(['username', 'Username'], ['password', 'Password']),
        oauth2_client_credentials: plain('clientSecret', 'Client secret'),
      },
    },
    fields: [
      url('Address', 'https://api.example.com'),
      { key: 'authType', label: 'Sign-in style', options: ['api_key', 'bearer', 'basic', 'oauth2_client_credentials'], required: true },
      { key: 'keyName', label: 'Name of the key header', placeholder: 'x-api-key', showIf: { key: 'authType', in: ['api_key'] } },
      { key: 'tokenUrl', label: 'Token address', placeholder: 'https://login.example.com/oauth/token', required: true, showIf: { key: 'authType', in: ['oauth2_client_credentials'] } },
      { key: 'clientId', label: 'Client id', required: true, showIf: { key: 'authType', in: ['oauth2_client_credentials'] } },
    ],
    components: ['actions/http-request'], testCall: 'GET on the address you gave',
  },
  { kind: 'sql-postgres', label: 'Postgres database', group: 'database', port: 'database', canWrite: false, summary: 'Look things up in a Postgres database. Read only unless you say otherwise.', secret: 'the connection string', secretSpec: plain('connectionString', 'Connection string', 'postgres://user:password@host:5432/database'), fields: [], components: ['code/verify-erp'], testCall: 'runs select 1' },
  { kind: 'mysql', label: 'MySQL database', group: 'database', port: 'database', canWrite: false, summary: 'Look things up in a MySQL database. Read only unless you say otherwise.', secret: 'the connection string', secretSpec: plain('connectionString', 'Connection string', 'mysql://user:password@host:3306/database'), fields: [], components: ['code/verify-erp'], testCall: 'runs select 1' },
  { kind: 'mssql', label: 'SQL Server database', group: 'database', port: 'database', canWrite: false, summary: 'Look things up in a SQL Server database. Use a login that can only read.', secret: 'the connection string', secretSpec: plain('connectionString', 'Connection string', 'Server=host;Database=db;User Id=user;Password=...'), fields: [], components: ['code/verify-erp'], testCall: 'runs select 1' },
  { kind: 'slack', label: 'Slack', group: 'chat', port: 'http', canWrite: true, summary: 'Send review questions to people in Slack and take their answers.', secret: 'the Slack bot token (starts with xoxb-)', secretSpec: plain('token', 'Bot token'), fields: [], components: ['reviews/person'], testCall: 'asks Slack who the bot is (auth.test)' },
  { kind: 'whatsapp', label: 'WhatsApp', group: 'chat', port: 'http', canWrite: true, summary: 'Send review questions through the WhatsApp Business Cloud API and take the answers.', secret: 'the Meta access token', secretSpec: plain('token', 'Access token'), fields: [{ key: 'phoneNumberId', label: 'Phone number id', help: 'From the WhatsApp section of your Meta app.', required: true }], components: ['reviews/person'], testCall: 'reads the phone number record' },
]

export const kindOf = (kind: string) => CONNECTOR_LIBRARY.find((k) => k.kind === kind)

/** The secret parts the form must collect for this kind and these settings. */
export function secretSpecFor(kind: string, values: Record<string, string | undefined>): SecretSpec | undefined {
  const k = kindOf(kind)
  if (!k) return undefined
  if (k.secretBy) return k.secretBy.specs[values[k.secretBy.key] ?? ''] ?? undefined
  return k.secretSpec
}

/** Turns the form's flat values into the nested settings object the drivers read (settings.imap.host, settings.auth.type...). */
export function settingsFor(kind: string, values: Record<string, string | undefined>): Record<string, unknown> {
  const k = kindOf(kind)
  const out: Record<string, any> = {}
  for (const f of k?.fields ?? []) {
    const v = values[f.key]?.trim()
    if (!v || f.key === 'authType' || f.key === 'keyName' || f.key === 'tokenUrl' || f.key === 'clientId') continue
    const path = f.key.split('.')
    let o = out
    for (const p of path.slice(0, -1)) o = o[p] ??= {}
    o[path.at(-1)!] = f.key === 'port' ? Number(v) : v
  }
  if (kind === 'smtp') {
    if (out.port === 465) out.secure = true
    if (out.imap && !out.imap.mailbox) out.imap.mailbox = 'INBOX'
    if (out.imap) out.imap.user = out.user
  }
  if (kind === 'rest') {
    const t = values.authType
    out.auth = { type: t, ...(t === 'api_key' ? { in: 'header', name: values.keyName?.trim() || 'x-api-key' } : {}), ...(t === 'oauth2_client_credentials' ? { tokenUrl: values.tokenUrl?.trim(), clientId: values.clientId?.trim() } : {}) }
  }
  return out
}

/** The missing required settings, in words. */
export function missingSettings(kind: string, values: Record<string, string | undefined>): string[] {
  const k = kindOf(kind)
  return (k?.fields ?? []).filter((f) => f.required && (!f.showIf || f.showIf.in.includes(values[f.showIf.key] ?? '')) && !values[f.key]?.trim()).map((f) => f.label)
}

/**
 * The one string the vault holds for these typed parts: the single part as it is, or a JSON object. Throws a plain sentence
 * when a part is missing, so the form can show it.
 */
export function buildSecret(kind: string, values: Record<string, string | undefined>, parts: Record<string, string | undefined>): string {
  const spec = secretSpecFor(kind, values)
  if (!spec) throw new Error(kind === 'rest' ? 'Pick the sign-in style first.' : `There is no connector kind called ${kind}.`)
  const missing = spec.fields.filter((f) => !parts[f.key]?.trim()).map((f) => f.label)
  if (missing.length) throw new Error(`The secret needs: ${missing.join(', ')}.`)
  if (spec.format === 'plain') return parts[spec.fields[0].key]!.trim()
  return JSON.stringify(Object.fromEntries(spec.fields.map((f) => [f.key, parts[f.key]!.trim()])))
}

/** Documents a workflow can take in, and how they are read. */
export const DOCUMENT_INPUTS = [
  { kind: 'pdf', label: 'PDF', summary: 'Text PDFs are read directly; scans need Docling (OCR).' },
  { kind: 'word', label: 'Word', summary: 'DOCX files.' },
  { kind: 'excel', label: 'Excel', summary: 'XLSX sheets.' },
  { kind: 'text', label: 'Text, CSV and HTML', summary: 'Plain files, read as they are.' },
  { kind: 'scan', label: 'Scans and photos', summary: 'Images of paper. Needs Docling (set DOCLING_PYTHON).' },
] as const

/** The library as plain text for the interview prompt. */
export function connectorLibraryText(): string {
  const lines = CONNECTOR_LIBRARY.map((k) => `- ${k.kind} (${k.label}, ${k.group}): ${k.summary}${k.canWrite ? '' : ' Read only.'}`)
  const docs = DOCUMENT_INPUTS.map((d) => `${d.label}`).join(', ')
  return [
    'CONNECTOR LIBRARY (name a connection in spec_patch.connections with one of these kinds; the owner sets the secret in the console, never write one):',
    ...lines,
    `DOCUMENTS the process can take in: ${docs}. A document that arrives by email or upload is stored first and read by the library box code/attachment-text (convert-to-text); triggers/document starts a run from an uploaded file.`,
  ].join('\n')
}
