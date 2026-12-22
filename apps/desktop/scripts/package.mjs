// Packages the stage into a Windows app folder with Code Hands AI.exe.
//   node apps/desktop/scripts/package.mjs [--out DIR] [--skip-build]
// Uses @electron/packager with the Electron zip that is already in the download cache (or downloads it). It needs no
// other toolchain: no Visual Studio, no Python, no installer builder. The folder it makes is the app.
import { packager } from '@electron/packager'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const desktop = resolve(here, '..')
const arg = (n) => {
  const i = process.argv.indexOf(`--${n}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const out = resolve(arg('out') ?? join(desktop, '.build', 'out'))
const stage = join(desktop, '.build', 'stage')

if (!process.argv.includes('--skip-build')) {
  const r = spawnSync(process.execPath, [join(here, 'build.mjs')], { stdio: 'inherit' })
  if (r.status !== 0) process.exit(r.status ?? 1)
}
if (!existsSync(join(stage, 'main.cjs'))) throw new Error('The stage is missing. Run without --skip-build.')

const electronVersion = JSON.parse(readFileSync(createRequire(join(desktop, 'package.json')).resolve('electron/package.json'), 'utf8')).version
console.log(`\n== Package with Electron ${electronVersion}`)
rmSync(join(out, 'Code Hands AI-win32-x64'), { recursive: true, force: true })
const paths = await packager({
  dir: stage,
  out,
  name: 'Code Hands AI',
  executableName: 'Code Hands AI',
  platform: 'win32',
  arch: 'x64',
  electronVersion,
  asar: false, // the server reads many data files and starts child programs from inside the folder
  prune: false, // the stage already holds exactly what ships
  overwrite: true,
  icon: join(desktop, 'assets', 'icon.ico'),
  appCopyright: 'Code Hands AI',
  win32metadata: { CompanyName: 'Code Hands AI', FileDescription: 'Code Hands AI', ProductName: 'Code Hands AI', InternalName: 'Code Hands AI', OriginalFilename: 'Code Hands AI.exe' },
  quiet: true,
})
console.log('\nPackaged:', paths.join(', '))
