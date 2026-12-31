// Makes the Microsoft Store package from the packaged app folder. The Store signs it, so it needs no certificate.
//   node apps/desktop/scripts/store.mjs --name <identity name> --publisher <CN=...> --publisher-name <shown name> [--app DIR] [--out FILE]
// The three values come from Partner Center (your app, Product identity) and have to match it exactly.
// Needs makeappx.exe and makepri.exe from the Windows SDK. The app's files are read in place, not copied.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { iconPng } from './make-icon.mjs'

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (n, fallback) => {
  const i = process.argv.indexOf(`--${n}`)
  const v = i >= 0 ? process.argv[i + 1] : fallback
  if (!v) throw new Error(`Give --${n}. Partner Center shows it under Product identity.`)
  return v
}
const name = arg('name')
const publisher = arg('publisher')
const publisherName = arg('publisher-name')
const app = resolve(arg('app', join(desktop, '.build', 'out', 'Code Hands AI-win32-x64')))
const out = resolve(arg('out', join(desktop, '.build', 'store', 'CodeHandsAI-store.msix')))
if (!existsSync(join(app, 'Code Hands AI.exe'))) throw new Error(`There is no Code Hands AI.exe in ${app}. Run pnpm desktop:package first.`)

/** The Store refuses a version that starts with 0 and keeps the fourth number for itself: 0.1.0 becomes 1.1.0.0. */
const [major, minor, patch] = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8')).version.split('.').map(Number)
const version = `${major + 1}.${minor}.${patch}.0`

const sdk = 'C:\\Program Files (x86)\\Windows Kits\\10\\bin'
const newest = existsSync(sdk) && readdirSync(sdk).filter((d) => existsSync(join(sdk, d, 'x64', 'makeappx.exe')) && existsSync(join(sdk, d, 'x64', 'makepri.exe'))).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1)
if (!newest) throw new Error('Install the Windows SDK: makeappx.exe and makepri.exe are missing.')
const run = (exe, args) => {
  const r = spawnSync(join(sdk, newest, 'x64', exe), args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (r.status !== 0) throw new Error(`${exe} failed:\n${(r.stdout + r.stderr).split('\n').slice(-25).join('\n')}`)
}

const work = join(dirname(out), 'layout')
rmSync(work, { recursive: true, force: true })
mkdirSync(join(work, 'Assets'), { recursive: true })
const icon = (file, size) => writeFileSync(join(work, 'Assets', file), iconPng(size))
for (const scale of [100, 200]) {
  icon(`StoreLogo.scale-${scale}.png`, (50 * scale) / 100)
  icon(`Square44x44Logo.scale-${scale}.png`, (44 * scale) / 100)
  icon(`Square150x150Logo.scale-${scale}.png`, (150 * scale) / 100)
}
// without the unplated ones Windows puts the icon on a coloured square in the taskbar
for (const size of [16, 24, 32, 48, 256]) for (const alt of ['', '_altform-unplated', '_altform-lightunplated']) icon(`Square44x44Logo.targetsize-${size}${alt}.png`, size)

const x = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;')
writeFileSync(join(work, 'AppxManifest.xml'), `<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
  xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
  xmlns:desktop="http://schemas.microsoft.com/appx/manifest/desktop/windows10"
  xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"
  IgnorableNamespaces="uap desktop rescap">
  <Identity Name="${x(name)}" Publisher="${x(publisher)}" Version="${version}" ProcessorArchitecture="x64" />
  <Properties>
    <DisplayName>Code Hands AI</DisplayName>
    <PublisherDisplayName>${x(publisherName)}</PublisherDisplayName>
    <Logo>Assets\\StoreLogo.png</Logo>
  </Properties>
  <Dependencies>
    <TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.19041.0" MaxVersionTested="10.0.26100.0" />
  </Dependencies>
  <Resources>
    <Resource Language="en-us" />
  </Resources>
  <Applications>
    <Application Id="CodeHandsAI" Executable="app\\Code Hands AI.exe" EntryPoint="Windows.FullTrustApplication">
      <uap:VisualElements DisplayName="Code Hands AI" Description="Describe an office job in plain words. The app builds the workflow and runs it on your computer." BackgroundColor="transparent" Square150x150Logo="Assets\\Square150x150Logo.png" Square44x44Logo="Assets\\Square44x44Logo.png" />
      <Extensions>
        <desktop:Extension Category="windows.startupTask" Executable="app\\Code Hands AI.exe" EntryPoint="Windows.FullTrustApplication">
          <desktop:StartupTask TaskId="CodeHandsAI" Enabled="false" DisplayName="Code Hands AI" />
        </desktop:Extension>
      </Extensions>
    </Application>
  </Applications>
  <Capabilities>
    <rescap:Capability Name="runFullTrust" />
  </Capabilities>
</Package>
`)
const pri = join(work, '..', 'priconfig.xml')
run('makepri.exe', ['createconfig', '/cf', pri, '/dq', 'en-US', '/o'])
// one package holds every size; split files are only read from a bundle
writeFileSync(pri, readFileSync(pri, 'utf8').replace(/<packaging>[\s\S]*?<\/packaging>/, ''))
run('makepri.exe', ['new', '/pr', work, '/cf', pri, '/mn', join(work, 'AppxManifest.xml'), '/of', join(work, 'resources.pri'), '/o'])

const files = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name))
const lines = [...files(work).map((f) => [f, relative(work, f)]), ...files(app).map((f) => [f, join('app', relative(app, f))])]
const map = join(work, '..', 'files.txt')
writeFileSync(map, `[Files]\r\n${lines.map(([from, to]) => `"${from}" "${to}"`).join('\r\n')}\r\n`)
run('makeappx.exe', ['pack', '/f', map, '/p', out, '/o'])
console.log(`${out}\n${name} ${version}, ${lines.length} files, ${Math.round(statSync(out).size / 1e6)} MB`)
