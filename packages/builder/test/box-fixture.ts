import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isolatedImporter, type IsolationOptions } from '../src/isolation/stand-in.ts'
import type { ComponentDef } from '@ap/core'

export const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))

/** A folder with a `clients/acme` in it; `write` puts a file there (paths from the client folder). */
export function clientFolder() {
  const base = mkdtempSync(join(tmpdir(), 'ap-box-'))
  const dir = join(base, 'clients', 'acme')
  const write = (path: string, text: string) => {
    const file = join(dir, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text)
    return file
  }
  const importer = (o: Partial<IsolationOptions> = {}) => isolatedImporter({ repoRoot, zodDir: join(repoRoot, 'node_modules', 'zod'), cacheDir: join(base, 'cache'), ...o })
  const box = async (name: string, source: string, o: Partial<IsolationOptions> = {}) => (await importer(o)(write(`components/code/${name}/component.ts`, source))).default as ComponentDef
  return { base, dir, write, importer, box }
}

/** A code box named `code/<name>` whose `run` is `body`; `top` runs when the module loads. */
export const boxSource = (name: string, body: string, top = '') => `
import { defineComponent } from '@ap/core'
import { z } from 'zod'
${top}
export default defineComponent({
  kind: 'code', name: 'code/${name}', config: z.object({}), input: z.object({}).passthrough(), output: z.object({ got: z.any() }),
  async run({ input, config, ctx }: any) { ${body} },
})
`
export const never = () => new AbortController().signal
export const run = (def: ComponentDef, input: unknown = {}, ctx: Record<string, unknown> = {}) => def.run({ input, config: {}, ctx: { signal: never(), ...ctx } }) as Promise<any>
