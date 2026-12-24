import { describe, it, expect } from 'vitest'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { parse } from 'yaml'

// Docker is not available on every machine, so the deployment files are checked statically here.
// The exact commands to run with Docker are in docs/deploy.md.
const root = join(import.meta.dirname, '..')
const read = (f: string) => readFileSync(join(root, f), 'utf8')
const compose = parse(read('docker-compose.yml')) as any
const services = compose.services as Record<string, any>
const envKeys = (f: string) => new Set(read(f).split(/\r?\n/).filter((l) => /^[A-Z][A-Z0-9_]*=/.test(l)).map((l) => l.split('=')[0]))

describe('docker-compose.yml', () => {
  it('has the five services and a backup job, and runs migrations once before the rest', () => {
    expect(Object.keys(services).sort()).toEqual(['api', 'backup', 'ingress', 'migrate', 'postgres', 'worker'])
    expect(services.migrate.restart).toBe('no')
    expect(services.migrate.command).toEqual(['pnpm', 'ops', 'migrate'])
    for (const s of ['api', 'worker', 'backup']) expect(services[s].depends_on.migrate.condition, s).toBe('service_completed_successfully')
    expect(services.migrate.depends_on.postgres.condition).toBe('service_healthy')
    expect(services.ingress.depends_on.api.condition).toBe('service_healthy')
  })

  it('every dependency names a service that exists, with a valid condition', () => {
    for (const [name, s] of Object.entries<any>(services)) {
      for (const [dep, v] of Object.entries<any>(s.depends_on ?? {})) {
        expect(services[dep], `${name} depends on ${dep}`).toBeTruthy()
        expect(['service_started', 'service_healthy', 'service_completed_successfully']).toContain(v.condition)
      }
    }
  })

  it('publishes ports only from the ingress; Postgres and the API stay inside', () => {
    for (const [name, s] of Object.entries<any>(services)) {
      if (name === 'ingress') expect(s.ports.length).toBe(2)
      else expect(s.ports, name).toBeUndefined()
    }
  })

  it('pins image versions and has health checks for the long-running services', () => {
    for (const [name, s] of Object.entries<any>(services)) {
      if (s.image && name !== 'api' && name !== 'worker' && name !== 'migrate') expect(s.image, name).toMatch(/:\d[\w.-]*$/)
    }
    for (const n of ['postgres', 'api', 'worker']) expect(services[n].healthcheck?.test, n).toBeTruthy()
    expect(JSON.stringify(services.api.healthcheck.test)).toContain('/readyz')
    expect(JSON.stringify(services.worker.healthcheck.test)).toContain('/readyz')
  })

  it('uses only named volumes that are declared, and keeps backups on their own volume', () => {
    const declared = new Set(Object.keys(compose.volumes))
    for (const [name, s] of Object.entries<any>(services)) {
      for (const v of s.volumes ?? []) {
        const src = String(v).split(':')[0]
        if (!src.startsWith('.')) expect(declared.has(src), `${name}: ${v}`).toBe(true)
      }
    }
    expect(services.backup.volumes.some((v: string) => v.startsWith('backups:'))).toBe(true)
    expect(services.postgres.volumes.some((v: string) => v.startsWith('pgdata:'))).toBe(true)
  })

  it('refuses to start without a database password, and the example env defines every variable the file reads', () => {
    const text = read('docker-compose.yml')
    expect(text).toContain('${POSTGRES_PASSWORD:?')
    const have = envKeys('deploy/env/agency-cloud.env.example')
    const used = [...text.matchAll(/\$\{([A-Z][A-Z0-9_]*)(?::[?-][^}]*)?\}/g)].map((m) => m[1])
    const missing = [...new Set(used)].filter((v) => !have.has(v))
    expect(missing).toEqual([])
  })

  it('runs only commands the ops tool has', () => {
    const ops = read('apps/cli/src/ops.ts')
    for (const s of ['api', 'worker', 'migrate']) {
      const cmd = services[s].command as string[]
      expect(cmd.slice(0, -1)).toEqual(s === 'migrate' ? ['pnpm', 'ops'] : ['node', '--import', 'tsx', 'apps/cli/src/ops.ts'])
      expect(ops).toContain(`cmd === '${cmd.at(-1)}'`)
    }
    expect(JSON.parse(read('package.json')).scripts.ops).toContain('apps/cli/src/ops.ts')
  })

  it('gives the API and the worker the same folder for secrets typed on screen, which the backups do not take', () => {
    for (const s of ['api', 'worker']) {
      expect(services[s].volumes, s).toContain('secrets:/data/secrets')
      expect((parse(read('docker-compose.yml'), { merge: true }) as any).services[s].environment.AP_SECRETS_DIR, s).toBe('/data/secrets')
    }
    expect(services.backup.volumes.join()).not.toContain('secrets')
    expect(read('deploy/Dockerfile')).toContain('COPY blueprints blueprints')
    for (const f of ['deploy/env/agency-cloud.env.example', 'deploy/env/client-cloud.env.example']) expect(envKeys(f).has('JIFFY_VAULT_KEY'), f).toBe(true)
  })

  it('gives the API and the worker the client folders, read only', () => {
    const merged = parse(read('docker-compose.yml'), { merge: true }) as any
    for (const s of ['api', 'worker']) {
      expect(services[s].volumes, s).toContain('./clients:/app/clients:ro')
      expect(merged.services[s].environment.AP_CLIENTS_DIR, s).toBe('/app/clients')
    }
  })

  it('runs the app image by the name in APP_IMAGE, so an earlier image can be gone back to', () => {
    const merged = parse(read('docker-compose.yml'), { merge: true }) as any
    for (const s of ['api', 'worker', 'migrate']) expect(merged.services[s].image, s).toContain('${APP_IMAGE')
  })

  it('gives the worker time to finish the job in hand before it is killed', () => {
    expect(services.worker.stop_grace_period).toBe('5m')
  })

  it('has a Caddyfile that sends /v1 to the API port the API listens on', () => {
    const c = read('deploy/Caddyfile')
    expect(c).toContain('handle /v1/*')
    expect(c).toContain('reverse_proxy api:8787')
    expect(services.api.environment.PORT).toBe('8787')
  })
})

describe('the front door', () => {
  it('forbids framing, asks for TLS only when it serves TLS, and limits bodies', () => {
    const c = read('deploy/Caddyfile')
    expect(c).toContain(`Content-Security-Policy "frame-ancestors 'none'"`)
    expect(c).toMatch(/@tls protocol https\s+header @tls Strict-Transport-Security "max-age=\d+"/)
    expect(c).toMatch(/request_body \{\s+max_size 25MB/)
  })
})

describe('environment templates', () => {
  it('hold no real secrets: every CHANGE marker is still a marker', () => {
    for (const f of ['deploy/env/agency-cloud.env.example', 'deploy/env/client-cloud.env.example']) {
      const t = read(f)
      expect(t, f).toContain('=CHANGE')
      expect(t, f).not.toMatch(/sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{12,}/)
    }
  })
  it('the client cloud template has what the API reads: a database address, the public address, the setup token', () => {
    const k = envKeys('deploy/env/client-cloud.env.example')
    for (const v of ['DATABASE_URL', 'AP_PUBLIC_URL', 'AP_CONSOLE_URL', 'AP_SETUP_TOKEN', 'SMTP_URL', 'AP_FILES_DIR']) expect(k.has(v), v).toBe(true)
  })
  it('every account variable the code reads appears in both templates', () => {
    const code = [read('apps/control-api/src/platform.ts'), read('apps/control-api/src/app.ts'), read('packages/adapters/src/mail.ts')].join('\n')
    const read_ = [...code.matchAll(/(?:env\.|process\.env\.)(AP_[A-Z_]+|SMTP_[A-Z_]+)/g)].map((m) => m[1])
    for (const f of ['deploy/env/agency-cloud.env.example', 'deploy/env/client-cloud.env.example']) {
      const have = envKeys(f)
      expect([...new Set(read_)].filter((v) => !have.has(v) && v !== 'AP_API_KEY'), f).toEqual([])
    }
  })
})

describe('Dockerfile', () => {
  it('copies the manifest of every workspace package, so a new package cannot be forgotten', () => {
    const d = read('deploy/Dockerfile')
    for (const group of ['packages', 'apps']) {
      for (const dir of readdirSync(join(root, group))) {
        if (!existsSync(join(root, group, dir, 'package.json'))) continue
        expect(d, `${group}/${dir}`).toContain(`COPY ${group}/${dir}/package.json ${group}/${dir}/`)
      }
    }
    expect(d).toMatch(/pnpm install --frozen-lockfile/)
    expect(d).toMatch(/^USER node/m)
  })

  it('starts from a base image pinned by digest', () => {
    expect(read('deploy/Dockerfile')).toMatch(/^FROM node:22\.\d+\.\d+-slim@sha256:[0-9a-f]{64}$/m)
  })

  // Docker creates a mount point that the image lacks as root, and the app user then cannot write into it
  it('creates every folder a volume is mounted on, owned by the user the app runs as', () => {
    const d = read('deploy/Dockerfile')
    const made = /mkdir -p ([^&\n]+)&& chown -R node:node/.exec(d)![1].trim().split(/\s+/)
    for (const s of ['api', 'worker']) {
      for (const v of services[s].volumes) expect(made, `${s}: ${v}`).toContain(String(v).split(':')[1])
    }
  })
})

describe('backup scripts', () => {
  const scripts = ['deploy/backup.sh', 'deploy/backup-loop.sh', 'deploy/restore-test.sh', 'deploy/restore.sh', 'deploy/upgrade.sh']
  it('parse as shell', () => {
    const sh = spawnSync('sh', ['-c', 'exit 0'])
    if (sh.error) return // no shell on this machine; the CI job runs `sh -n`
    for (const f of scripts) {
      const r = spawnSync('sh', ['-n', join(root, f)], { encoding: 'utf8' })
      expect(r.status, `${f}: ${r.stderr}`).toBe(0)
    }
  })
  it('the dump is written beside the real file and renamed, old dumps are pruned, a checksum is kept', () => {
    const b = read('deploy/backup.sh')
    expect(b).toContain('pg_dump --format=custom')
    expect(b).toContain('.part')
    expect(b).toContain('sha256sum')
    expect(b).toContain('-mtime')
    expect(b).toContain('set -eu')
    // held invitation and reset links stay out of the dump
    expect(b).toContain('--exclude-table-data=public.mail_outbox')
    // and the restore test does not count the missing rows as a difference
    expect(read('deploy/restore-test.sh')).toContain('--exclude-table-data=public.mail_outbox')
  })
  it('the uploaded files are copied with every dump, read only, and the image lets the app write them', () => {
    expect(services.backup.volumes).toContain('files:/data/files:ro')
    expect(services.backup.environment.FILES_DIR).toBe('/data/files')
    for (const s of ['api', 'worker']) expect(services[s].volumes, s).toContain('files:/data/files')
    expect(read('deploy/Dockerfile')).toMatch(/mkdir -p \/data\/files [^&]*&& chown -R node:node \/data /)
    const b = read('deploy/backup.sh')
    expect(b.indexOf('pg_dump --format')).toBeLessThan(b.indexOf('tar -cf')) // a file can be extra, never missing
    expect(b.indexOf('FILES BACKUP FAILED')).toBeLessThan(b.indexOf('-mtime')) // a failed copy deletes nothing
  })
  it('the restore test restores into a scratch database, compares the data, checks the schema, and cleans up', () => {
    const r = read('deploy/restore-test.sh')
    expect(r).toContain('create database')
    expect(r).toContain('pg_restore')
    expect(r).toContain('sha256sum')
    expect(r).toContain('pg_policies')
    expect(r).toContain('trap cleanup EXIT')
    expect(r).toContain('tar -xf')
    expect(r).not.toMatch(/drop database[^\n]*PGDATABASE/) // never the live one
  })
  it('the restore creates the role a dump cannot hold, before it restores, and never removes the database it replaces', () => {
    const r = read('deploy/restore.sh')
    expect(r.indexOf('create role ap_app')).toBeGreaterThan(0)
    expect(r.indexOf('create role ap_app')).toBeLessThan(r.indexOf('pg_restore --no-owner'))
    expect(r.indexOf('pg_restore --list')).toBeLessThan(r.indexOf('createdb'))
    // the only database it drops is the one it made itself, when the restore into it failed
    const drops = r.split('\n').filter((l) => /\bdropdb\b/.test(l) && !/^\s*(#|echo)/.test(l))
    expect(drops).toEqual([expect.stringContaining('dropdb --if-exists "$TARGET"')])
    expect(r.indexOf('rename to')).toBeGreaterThan(r.indexOf('pg_restore --no-owner'))
    expect(read('docs/deploy.md')).toContain('/deploy/restore.sh')
  })
  it('a restore checks both files first, makes the role a new server lacks, and changes the database all or nothing', () => {
    const r = read('deploy/restore.sh')
    const order = ['sha256sum -c', 'pg_restore --list', 'createdb', 'create role ap_app', 'pg_restore --no-owner', 'tar -xf', 'rename to'].map((x) => r.indexOf(x))
    expect(order).not.toContain(-1)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(r).toContain('--single-transaction')
  })
  it('a dump without its files copy is refused unless --no-files is asked for', () => {
    const r = read('deploy/restore.sh')
    expect(r).toContain('[ -n "$NO_FILES" ] || set -- "$@" "$(basename "$FILES")"')
    expect(read('docs/deploy.md')).toContain('--no-files')
  })
  it('asks for the key that the server refuses to start without', () => {
    for (const f of ['agency', 'client']) expect(read(`deploy/env/${f}-cloud.env.example`), f).toMatch(/^AP_EXECUTION_KEY=CHANGE$/m)
  })
  it('the loop runs the backup script that the compose file mounts', () => {
    expect(read('deploy/backup-loop.sh')).toContain('/deploy/backup.sh')
    expect(services.backup.entrypoint).toEqual(['/bin/sh', '/deploy/backup-loop.sh'])
  })
})

describe('CI workflow', () => {
  const wf = parse(read('.github/workflows/ci.yml')) as any
  const steps = (job: string) => (wf.jobs[job].steps as any[]).map((s) => s.run ?? s.uses ?? '').join('\n')
  it('installs from the lockfile, then type check, layer lint and tests', () => {
    const s = steps('check')
    expect(s).toContain('pnpm install --frozen-lockfile')
    expect(s.indexOf('pnpm typecheck')).toBeGreaterThan(s.indexOf('pnpm install'))
    expect(s).toContain('pnpm lint:layers')
    expect(s).toContain('pnpm test')
  })
  it('validates the compose file, builds the image, and runs migrations against real Postgres', () => {
    expect(steps('deploy-files')).toContain('docker compose config')
    expect(steps('deploy-files')).toContain('docker build')
    expect(steps('real-postgres')).toContain('pnpm ops migrate')
    expect(wf.jobs['real-postgres'].services.postgres.image).toMatch(/^postgres:\d/)
  })
  it('scans the whole history for committed secrets', () => {
    expect(steps('secret-scan')).toMatch(/gitleaks:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64} git --redact/)
    expect((wf.jobs['secret-scan'].steps as any[])[0].with['fetch-depth']).toBe(0)
    expect(read('.gitleaks.toml')).toContain('useDefault = true')
  })
  it('pins every action to a major version and reads no secrets', () => {
    const text = read('.github/workflows/ci.yml')
    for (const m of text.matchAll(/uses: ([^\s]+)/g)) expect(m[1]).toMatch(/@v\d+$/)
    expect(text).not.toContain('secrets.')
  })
})

describe('the runbook', () => {
  const book = () => read('docs/runbook.md')
  it('has ten numbered sections and names only commands and services that exist', () => {
    const t = book()
    expect([...t.matchAll(/^## (\d+)\. /gm)].map((m) => Number(m[1]))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    const ops = read('apps/cli/src/ops.ts')
    const commands = [...t.matchAll(/pnpm ops ([a-z-]+)/g)].map((m) => m[1])
    expect(commands).toContain('status')
    for (const c of commands) expect(ops, c).toContain(`cmd === '${c}'`)
    const named = [...t.matchAll(/docker compose (?:logs|ps|up|restart|exec|run|stop)((?: +(?:--?[a-z-]+(?:[ =](?:\d+[mhs]|[a-z]+=\d+|\/bin\/sh))?|[a-z]+))+)/g)]
    for (const m of named) {
      // the words before the first one that is not a flag or a service
      for (const w of m[1].trim().split(/\s+/)) {
        if (w.startsWith('-') || /^\d|=|^\//.test(w)) continue
        expect(Object.keys(services), m[0]).toContain(w)
        if (/docker compose (run|exec)/.test(m[0])) break
      }
    }
  })
  it('is where the deployment guide sends a person', () => {
    expect(read('docs/deploy.md')).toContain('(runbook.md)')
    expect(read('docs/README.md')).toContain('(runbook.md)')
  })
})
