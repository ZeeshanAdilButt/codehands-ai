import { join } from 'node:path'
import { combinedFakeModel, EnvVault, FileVault, LayeredVault, type PlatformOptions } from '@ap/control-api'
import { createLogger } from '@ap/adapters'
import type { ComponentDef } from '@ap/core'
import { blueprints } from '../../../blueprints/index.ts'

/** The shortest key that is accepted: `openssl rand -hex 24` makes one twice this long. */
const MIN_KEY = 24

/**
 * What `ops api` and `ops worker` add to the platform. With `JIFFY_VAULT_KEY` and `AP_SECRETS_DIR` the secrets typed
 * on screen (connections, the Gmail sign-in, webhook signing secrets) are kept encrypted in that folder, which both
 * processes mount. Without them secrets come from the environment only. The blueprints' boxes are part of the
 * server, so a workflow built from a blueprint on the owner's computer can be imported here.
 */
export function serverOptions(env: Record<string, string | undefined>): Pick<PlatformOptions, 'vault' | 'components' | 'fakeModel'> {
  const key = env.JIFFY_VAULT_KEY || undefined
  const dir = env.AP_SECRETS_DIR || undefined
  if (key && dir && key.length < MIN_KEY) throw new Error(`JIFFY_VAULT_KEY must be at least ${MIN_KEY} characters. Make one with: openssl rand -hex 24`)
  if (key && !dir) createLogger().warn('JIFFY_VAULT_KEY is set but AP_SECRETS_DIR is not, so secrets typed on screen cannot be saved')
  const seen = new Set<string>()
  const components: ComponentDef[] = blueprints.flatMap((b) => b.components).filter((d) => !seen.has(d.name) && !!seen.add(d.name))
  return {
    // the environment is looked at first. Read only without both settings: a key kept beside the data would protect nothing.
    ...(key && dir ? { vault: new LayeredVault([new EnvVault(env), new FileVault({ file: join(dir, 'vault.enc.json'), passphrase: key })]) } : {}),
    components,
    // only for models whose name starts with `fake`, which the sample workflows use
    fakeModel: combinedFakeModel(blueprints.map((b) => b.fakeModel)),
  }
}
