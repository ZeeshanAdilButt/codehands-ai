// A stand-in for the claude program, for the desktop checks only. It answers --version and "auth status", and in a
// build call it writes the component the build asked for (BUILD_TASK.md names the folder) from CLAUDE_FAKE_COMPONENT_FILE.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('9.9.9 (Fake Claude)')
} else if (args.includes('auth')) {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'oauth', configDirectory: '/nowhere' }))
} else {
  // read to the end, without readFileSync(0): on Linux that throws EAGAIN when the input is not closed yet
  if (!process.stdin.isTTY) for await (const _ of process.stdin);
  const task = join(process.cwd(), 'BUILD_TASK.md')
  const folder = existsSync(task) ? /Folder: (components\/[^\s/]+\/[^\s/]+)\//.exec(readFileSync(task, 'utf8'))?.[1] : undefined
  if (folder && process.env.CLAUDE_FAKE_COMPONENT_FILE) {
    const to = join(process.cwd(), folder, 'component.ts')
    mkdirSync(dirname(to), { recursive: true })
    writeFileSync(to, readFileSync(process.env.CLAUDE_FAKE_COMPONENT_FILE, 'utf8'))
  }
  console.log(JSON.stringify({ type: 'result', is_error: false, result: folder ? `Wrote ${folder}/component.ts` : 'Nothing to build.' }))
}
