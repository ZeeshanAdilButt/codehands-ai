/**
 * What the server must have before it starts a box in its own process.
 *
 * Another process of the same user can ask Node to open its debugger, which runs code inside the server. The server
 * is therefore started with `--disable-sigusr1`. It is given in NODE_OPTIONS (Docker, pnpm scripts) or as an exec
 * argument (the desktop app). NODE_OPTIONS is inherited by every program the server starts, and an older Node refuses
 * to start on an option it does not know, so the flag is taken out of it again once it has been seen.
 */
const FLAG = '--disable-sigusr1'
/** Environments that had the flag when first looked at: it is gone from them afterwards. */
const seen = new WeakSet<object>()

interface Proc {
  execArgv: readonly string[]
  env: { NODE_OPTIONS?: string }
}

export const PERMISSION_FLAG = ['--permission', '--experimental-permission'].find((f) => process.allowedNodeEnvironmentFlags.has(f))

/** Why boxes cannot be run apart from the server here, in words for the owner, or undefined when they can. */
export function preflight(proc: Proc = process): string | undefined {
  const options = (proc.env.NODE_OPTIONS ?? '').split(/\s+/).filter(Boolean)
  if (options.includes(FLAG)) {
    const rest = options.filter((o) => o !== FLAG)
    if (rest.length) proc.env.NODE_OPTIONS = rest.join(' ')
    else delete proc.env.NODE_OPTIONS
    seen.add(proc.env)
  }
  if (!PERMISSION_FLAG || !process.allowedNodeEnvironmentFlags.has('--no-experimental-sqlite')) return `Node ${process.versions.node} cannot keep a box's code apart from the server. Use Node 22.14 or newer.`
  if (!proc.execArgv.includes(FLAG) && !seen.has(proc.env)) return `The server was started without ${FLAG}, so a box cannot be run apart from it. Start it with "pnpm start" or "pnpm console", or set NODE_OPTIONS=${FLAG}.`
  return undefined
}
