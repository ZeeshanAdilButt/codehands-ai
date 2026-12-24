/** No program the server starts is given the server's own secrets. */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { sanitizeEnv } from '@ap/adapters'
import { ProviderRegistry, SettingsStore } from '@ap/ai-providers'
import { doclingEnv } from '@ap/documents'
import { childEnv } from '@ap/ports'
import { removeDir, tempDir } from './tmp.ts'

const root = new URL('..', import.meta.url)
const examples = new URL('deploy/env/', root)
/** Every setting name in the deployment examples that the server keeps to itself. */
const names = [...new Set(readdirSync(examples).flatMap((f) => [...readFileSync(new URL(f, examples), 'utf8').matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]!)))]
const theirs = /^(ANTHROPIC|OPENAI)_/
const secrets = names.filter((n) => !theirs.test(n))
const server: Record<string, string> = { ...Object.fromEntries(names.map((n) => [n, 'planted'])), JIFFY_DESKTOP_SECRET: 'planted', Path: '/bin', HOME: '/h', HF_HOME: '/models' }

describe('the environment of a program the server starts', () => {
  it('has what a program needs and no server secret', () => {
    expect(secrets).toEqual(expect.arrayContaining(['AP_ACCOUNT_KEY', 'AP_EXECUTION_KEY', 'JIFFY_VAULT_KEY', 'DATABASE_URL', 'SMTP_URL', 'AP_OPERATOR_SLACK_WEBHOOK', 'AP_HEARTBEAT_URL']))
    expect(childEnv(server)).toEqual({ Path: '/bin', HOME: '/h' })
    expect(childEnv(server, ['hf_home'])).toEqual({ Path: '/bin', HOME: '/h', HF_HOME: '/models' })
  })

  it('is what the coding agent and the document reader get', () => {
    expect(Object.keys(sanitizeEnv(server)).sort()).toEqual(['ANTHROPIC_API_KEY', 'HOME', 'OPENAI_API_KEY', 'Path'])
    expect(doclingEnv({ HF_HUB_OFFLINE: '1' }, server)).toEqual({ Path: '/bin', HOME: '/h', HF_HOME: '/models', HF_HUB_OFFLINE: '1', PYTHONIOENCODING: 'utf-8' })
  })

  it('is what the AI programs get, each with its own login names', async () => {
    const dir = tempDir('ap-env-')
    const seen = join(dir, 'seen.jsonl')
    const probe = join(dir, 'probe.mjs')
    writeFileSync(probe, `import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(seen)}, JSON.stringify(Object.keys(process.env)) + '\\n')
const a = process.argv.slice(2)
if (a[0] === 'auth') console.log(JSON.stringify({ loggedIn: true, authMethod: 'oauth' }))
else if (a.includes('-p')) console.log(JSON.stringify({ result: 'ok' }))
else if (a.includes('status')) console.log('Logged in using ChatGPT')
`)
    const program = { command: process.execPath, prefixArgs: [probe] }
    const reg = new ProviderRegistry({ settings: new SettingsStore(join(dir, 's.json')), env: { ...process.env, ...Object.fromEntries(secrets.map((n) => [n, 'planted'])), CODEX_HOME: '/c', CLAUDE_CONFIG_DIR: '/cc' }, claude: program, codex: program })
    const env = async (id: 'claude-cli' | 'codex-cli') => {
      writeFileSync(seen, '')
      await reg.get(id).chat({ system: '', prompt: 'x' }).catch(() => {})
      return readFileSync(seen, 'utf8').trim().split('\n').flatMap((l) => JSON.parse(l) as string[])
    }
    for (const [id, own] of [['claude-cli', 'CLAUDE_CONFIG_DIR'], ['codex-cli', 'CODEX_HOME']] as const) {
      const got = await env(id)
      expect(got, id).toContain(own)
      expect(got.filter((n) => secrets.includes(n)), id).toEqual([])
    }
    await removeDir(dir)
  })
})
