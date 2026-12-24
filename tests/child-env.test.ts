/** No program the server starts is given the server's own secrets. */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { sanitizeEnv } from '@ap/adapters'
import { ProviderRegistry, SettingsStore } from '@ap/ai-providers'
import { gitCommit, gitInit, typeCheck } from '@ap/builder'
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
  it('is what the type check and a git hook of a project get', async () => {
    const dir = tempDir('ap-env-')
    const probe = join(dir, 'probe.mjs')
    const seen = join(dir, 'seen.txt').replace(/\\/g, '/')
    writeFileSync(probe, `import { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(seen)}, Object.keys(process.env).join('\\n') + '\\n')\n`)
    process.env.AP_ACCOUNT_KEY = 'planted'
    try {
      await typeCheck({ repoRoot: fileURLToPath(root), tsc: { command: process.execPath, prefixArgs: [probe] } }, dir)
      const project = join(dir, 'project')
      mkdirSync(project)
      await gitInit(project)
      writeFileSync(join(project, '.git', 'hooks', 'post-commit'), `#!/bin/sh\nenv | cut -d= -f1 >> "${seen}"\n`, { mode: 0o755 })
      writeFileSync(join(project, 'a.txt'), 'a')
      await gitCommit(project, { files: ['a.txt'], message: 'a', identity: { name: 'A', email: 'a@example.com' }, env: { ...process.env, GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z' } })
    } finally {
      delete process.env.AP_ACCOUNT_KEY
    }
    const got = readFileSync(seen, 'utf8').split('\n')
    expect(got).toContain('GIT_AUTHOR_DATE')
    expect(got).not.toContain('AP_ACCOUNT_KEY')
    await removeDir(dir)
  }, 60_000)
})

