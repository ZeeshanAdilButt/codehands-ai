// Who sells the licence, for a packaged app: taken from the environment of the build and written into the app.
// Nothing set: no file, and the app has no Licence screen. A wrong value stops the build, so it is never found by a customer.
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NAMES = ['JIFFY_POLAR_ORGANIZATION', 'JIFFY_POLAR_SERVER', 'JIFFY_POLAR_BENEFIT', 'JIFFY_POLAR_CHECKOUT']

export function licenceForBuild(env) {
  const got = Object.fromEntries(NAMES.map((n) => [n, env[n]?.trim()]).filter(([, v]) => v))
  if (!Object.keys(got).length) return undefined
  if (!GUID.test(got.JIFFY_POLAR_ORGANIZATION ?? '')) throw new Error('JIFFY_POLAR_ORGANIZATION must be the organization id from Polar.')
  // said out loud in a build, so that a release is never on the sandbox by accident
  if (!['sandbox', 'production'].includes(got.JIFFY_POLAR_SERVER)) throw new Error('JIFFY_POLAR_SERVER must be sandbox or production.')
  if (got.JIFFY_POLAR_BENEFIT && !GUID.test(got.JIFFY_POLAR_BENEFIT)) throw new Error('JIFFY_POLAR_BENEFIT must be the id of the License Keys benefit.')
  if (got.JIFFY_POLAR_SERVER === 'production' && !got.JIFFY_POLAR_BENEFIT) throw new Error('JIFFY_POLAR_BENEFIT is needed for production: without it a key of any other product works too.')
  if (got.JIFFY_POLAR_CHECKOUT && !/^https:\/\/([a-z0-9-]+\.)*polar\.sh\//.test(got.JIFFY_POLAR_CHECKOUT)) throw new Error('JIFFY_POLAR_CHECKOUT must be an https address of polar.sh.')
  return got
}
