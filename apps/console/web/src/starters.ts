/** What starts a workflow (triggers and schedules), in words and addresses a screen can show. Pure, so it is tested. */

export const onThisComputerOnly = (origin: string): boolean => /^https?:\/\/(localhost|127\.|\[::1\])/i.test(origin)

export const slackUrl = (origin: string, tenant: string, source: string): string => `${origin}/v1/ingress/slack/${tenant}/${source}`

/** How an outside system calls a webhook trigger: the address, its two headers, and a command to try it. */
export function webhookCall(origin: string, tenant: string, source: string, token: string) {
  const url = `${origin}/v1/ingress/${source}`
  const headers = [`authorization: Bearer ${token}`, `x-tenant-id: ${tenant}`]
  const curl = `curl -X POST '${url}' -H 'content-type: application/json' ${headers.map((h) => `-H '${h}'`).join(' ')} -d '{}'`
  return { url, headers, curl }
}
