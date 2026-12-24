/**
 * The environment of a program the server starts. It is built from a list of what any program needs to run, so the
 * server's own settings and secrets (keys, database address, webhooks) are not in it, also ones added later.
 */

// where programs and the person's files are, the language and time zone, and how to reach the network
const NEEDED = /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|HOME|HOMEDRIVE|HOMEPATH|USERPROFILE|USER|USERNAME|LOGNAME|SHELL|TERM|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMW6432|COMMONPROGRAMFILES|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|OS|LANG|LANGUAGE|LC_[A-Z_]+|TZ|XDG_[A-Z_]+|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE)$/i

/** What `env` holds of the names every program needs and of `also`, the names this one program needs on top. */
export function childEnv(env: Record<string, string | undefined> = process.env, also: (string | RegExp)[] = []): Record<string, string> {
  const out: Record<string, string> = {}
  // names are matched without regard to case: a copy of process.env keeps Windows' own spelling, such as `Path`
  const wanted = (name: string) => NEEDED.test(name) || also.some((a) => (typeof a === 'string' ? a.toUpperCase() === name.toUpperCase() : a.test(name)))
  for (const [k, v] of Object.entries(env)) if (v !== undefined && wanted(k)) out[k] = v
  return out
}
