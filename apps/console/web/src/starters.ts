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

export interface TriggerRow { name: string; kind: string; workflow: string; enabled: boolean }
export interface ScheduleRow { id: string; name: string; workflow: string; paused: boolean }
export type Starter = { key: string; name: string; on: boolean } & ({ type: 'trigger'; trigger: TriggerRow } | { type: 'schedule'; schedule: ScheduleRow })

/** Everything that starts runs of one workflow by itself. Calls to the run API are not in here: nothing switches those off. */
export function startersFor<S extends ScheduleRow>(workflow: string, sources: TriggerRow[], schedules: S[]): Starter[] {
  return [
    ...sources.filter((x) => x.workflow === workflow).map((x): Starter => ({ key: `trigger:${x.name}`, name: x.name, on: x.enabled, type: 'trigger', trigger: x })),
    ...schedules.filter((x) => x.workflow === workflow).map((x): Starter => ({ key: `schedule:${x.id}`, name: x.name, on: !x.paused, type: 'schedule', schedule: x })),
  ]
}

/** Why an enabled trigger would not work yet. */
export function triggerWarnings(source: TriggerRow, emailConnected: boolean, live: ReadonlySet<string>): string[] {
  if (!source.enabled) return []
  return [
    ...(source.kind === 'email' && !emailConnected ? ['Gmail is not connected, so no mail is read.'] : []),
    ...(live.has(source.workflow) ? [] : ['Not live yet. Pause this until it is, or its runs will fail.']),
  ]
}
