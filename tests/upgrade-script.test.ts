import { describe, it, expect, afterAll } from 'vitest'
import { chmodSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { removeDir, tempDir } from './tmp.ts'

// deploy/upgrade.sh against a real git checkout and a stand-in docker: what it runs, in which order, with which image.
const root = join(import.meta.dirname, '..')
const hasSh = !spawnSync('sh', ['-c', 'exit 0']).error

/** Logs every call with the image variable it saw. STUB_FAIL fails a call of the new version, never one of the old. */
const DOCKER = `#!/bin/sh
echo "[\${APP_IMAGE:-}] $*" >> "$STUB_LOG"
if [ -n "\${STUB_FAIL:-}" ] && [ "\${APP_IMAGE:-}" != jiffy-ai:rollback ]; then
  case "$*" in *"$STUB_FAIL"*) exit 1 ;; esac
fi
# as a Ctrl-C while this call runs: the script that made it gets the signal
if [ -n "\${STUB_INTERRUPT:-}" ]; then
  case "$*" in *"$STUB_INTERRUPT"*) kill -INT $PPID; exit 130 ;; esac
fi
case "$*" in
  "compose ps -q --status running api") echo api1 ;;
  "compose ps -q "*worker) i=0; while [ $i -lt "\${STUB_WORKERS:-1}" ]; do echo "w$i"; i=$((i+1)); done ;;
  "inspect"*Health*) echo healthy ;;
  "inspect"*) echo sha256:old ;;
  *"from quality_migrations where name like"*) echo "\${STUB_BREAKING_QUALITY:-}" ;;
  *"from schema_migrations where name like"*) echo "\${STUB_BREAKING:-}" ;;
  *psql*) printf '1\\n2\\n' ;;
  *"/deploy/backup.sh") echo "backup written: /backups/jiffy-1.dump (10 bytes)" ;;
  *"ops.ts version") echo 0.2.0 ;;
esac
exit 0
`

const dirs: string[] = []
afterAll(async () => {
  for (const d of dirs) await removeDir(d)
})

function checkout() {
  const dir = tempDir('upgrade-')
  dirs.push(dir)
  const repo = join(dir, 'repo')
  const bin = join(dir, 'bin')
  mkdirSync(join(repo, 'deploy'), { recursive: true })
  mkdirSync(bin)
  writeFileSync(join(bin, 'docker'), DOCKER)
  chmodSync(join(bin, 'docker'), 0o755)
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'core.autocrlf=false', ...args], { cwd: repo, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`)
    return r.stdout.trim()
  }
  git('init', '--quiet', '-b', 'main')
  copyFileSync(join(root, 'deploy', 'upgrade.sh'), join(repo, 'deploy', 'upgrade.sh'))
  writeFileSync(join(repo, '.gitignore'), '.env\n')
  writeFileSync(join(repo, 'release'), '0.1.0\n')
  git('add', '.')
  git('commit', '--quiet', '-m', 'one')
  git('tag', 'v0.1.0')
  writeFileSync(join(repo, 'release'), '0.2.0\n')
  git('commit', '--quiet', '-am', 'two')
  git('tag', 'v0.2.0')
  git('reset', '--quiet', '--hard', 'v0.1.0')
  writeFileSync(join(repo, '.env'), 'POSTGRES_PASSWORD=x\nAPP_IMAGE=jiffy-ai:local\n')
  const log = join(dir, 'docker.log')
  writeFileSync(log, '')

  async function upgrade(env: Record<string, string> = {}) {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(APP_IMAGE|STUB_|ANTHROPIC_)/.test(k)))
    const path = Object.keys(clean).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
    const child = spawn('sh', ['deploy/upgrade.sh', 'v0.2.0'], { cwd: repo, env: { ...clean, [path]: `${bin}${delimiter}${clean[path]}`, STUB_LOG: log.replace(/\\/g, '/'), UPGRADE_HEALTH_SECONDS: '1', ...env } })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    const code = await new Promise<number | null>((done) => child.on('close', done))
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean)
    const at = (text: string) => calls.findIndex((c) => c.includes(text))
    return { code, out, calls, at, ref: git('rev-parse', '--abbrev-ref', 'HEAD'), release: readFileSync(join(repo, 'release'), 'utf8').trim(), env: readFileSync(join(repo, '.env'), 'utf8') }
  }
  return upgrade
}

/** Every `up` after the stack was stopped for going back uses the image kept from before. */
const oldStackStarted = (r: { calls: string[]; at: (t: string) => number; release: string; ref: string; env: string }) => {
  const ups = r.calls.slice(r.at('compose stop ingress api worker') + 1).filter((c) => c.includes('compose up -d --no-build'))
  expect(ups).toEqual([expect.stringMatching(/^\[jiffy-ai:rollback\] compose up -d --no-build --scale worker=/)])
  expect([r.release, r.ref]).toEqual(['0.1.0', 'main'])
  expect(r.env).toContain('APP_IMAGE=jiffy-ai:rollback')
}

describe.skipIf(!hasSh)('deploy/upgrade.sh', { timeout: 90_000 }, () => {
  it('backs up, migrates with the new image, starts as many workers as before and opens the door last', async () => {
    const r = await checkout()({ STUB_WORKERS: '3' })
    expect(r.code, r.out).toBe(0)
    const order = ['compose build api', 'compose stop ingress api worker backup', '/deploy/backup.sh', 'sha256sum -c', '-T migrate', '--no-build api', '--scale worker=3 worker', '--no-build backup ingress'].map(r.at)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(order.every((i) => i >= 0), r.calls.join('\n')).toBe(true)
    expect(r.calls[r.at('-T migrate')]).toMatch(/^\[jiffy-ai:0\.2\.0\]/)
    expect(r.calls.at(-1)).toContain('--no-build backup ingress')
    expect(r.release).toBe('0.2.0')
    expect(r.env).toContain('APP_IMAGE=jiffy-ai:0.2.0')
  })

  it('pulls the released image instead of building when a repository is set', async () => {
    const r = await checkout()({ APP_IMAGE_REPO: 'ghcr.io/example/app' })
    expect(r.code, r.out).toBe(0)
    expect(r.at('pull ghcr.io/example/app:0.2.0')).toBeGreaterThan(0)
    expect(r.at('compose build')).toBe(-1)
  })

  it('changes nothing when the image does not build', async () => {
    const r = await checkout()({ STUB_FAIL: 'compose build' })
    expect(r.code).toBe(1)
    expect(r.at('compose stop')).toBe(-1)
    // the image kept from the upgrade before is not replaced
    expect(r.at('tag sha256:old')).toBe(-1)
    expect([r.release, r.ref]).toEqual(['0.1.0', 'main'])
    expect(r.env).toContain('APP_IMAGE=jiffy-ai:local')
  })

  it('puts the files back when interrupted while the image is built', async () => {
    const r = await checkout()({ STUB_INTERRUPT: 'compose build' })
    expect(r.code, r.out).toBe(1)
    expect(r.out).toContain('interrupted')
    expect(r.at('compose stop')).toBe(-1)
    expect([r.release, r.ref]).toEqual(['0.1.0', 'main'])
    expect(r.env).toContain('APP_IMAGE=jiffy-ai:local')
  })

  it('does not migrate without a good backup, and starts the old stack', async () => {
    const r = await checkout()({ STUB_FAIL: '/deploy/backup.sh' })
    expect(r.code, r.out).toBe(1)
    expect(r.at('-T migrate')).toBe(-1)
    oldStackStarted(r)
  })

  it('goes back on the same database when the migration fails', async () => {
    const r = await checkout()({ STUB_FAIL: '-T migrate' })
    expect(r.code, r.out).toBe(1)
    expect(r.at('/deploy/restore.sh')).toBe(-1)
    oldStackStarted(r)
  })

  it('starts no new worker when the new API is never healthy', async () => {
    const r = await checkout()({ STUB_FAIL: 'exec -T api node' })
    expect(r.code, r.out).toBe(1)
    expect(r.at('--scale worker=1 worker')).toBe(-1)
    expect(r.at('/deploy/restore.sh')).toBe(-1)
    oldStackStarted(r)
  })

  it('restores the backup when a breaking migration was applied and no new worker had started', async () => {
    for (const env of [{ STUB_BREAKING: '40' }, { STUB_BREAKING_QUALITY: '3' }] as Record<string, string>[]) {
      const r = await checkout()({ STUB_FAIL: 'exec -T api node', ...env })
      expect(r.code, r.out).toBe(1)
      expect(r.at('/deploy/restore.sh /backups/jiffy-1.dump')).toBeGreaterThan(0)
      oldStackStarted(r)
    }
  })

  it('leaves the stack stopped for a person when new workers had run on a breaking change', async () => {
    const r = await checkout()({ STUB_FAIL: 'State.Health', STUB_BREAKING: '40' })
    expect(r.code, r.out).toBe(2)
    expect(r.at('--entrypoint /bin/sh backup /deploy/restore.sh')).toBe(-1)
    expect(r.calls.slice(r.at('compose stop ingress api worker </') + 1).some((c) => c.startsWith('[jiffy-ai:rollback] compose up'))).toBe(false)
    expect(r.out).toContain('/deploy/restore.sh /backups/jiffy-1.dump')
    expect(r.release).toBe('0.1.0')
  })
})
