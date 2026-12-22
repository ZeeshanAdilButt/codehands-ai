import type { AgentKind, RunnerEvent } from './types.ts'

const clip = (s: string, n = 600) => (s.length > n ? s.slice(0, n - 3) + '...' : s)

export interface ParsedLine {
  events: Omit<RunnerEvent, 'seq'>[]
  /** Set by the agent's final message. */
  final?: { summary?: string; costUsd?: number; isError?: boolean }
}

function asText(v: unknown): string {
  if (typeof v === 'string') return v
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x : (x as any)?.text ?? '')).join('')
  return v === undefined || v === null ? '' : JSON.stringify(v)
}

/**
 * Reads one line of what the agent prints. Both CLIs print one JSON object per line when asked to
 * (`claude -p --output-format stream-json`, `codex exec --json`); anything that is not JSON, or not a shape we know,
 * is kept as a `raw` event so nothing is lost and nothing breaks when a CLI adds a new event type.
 */
export function parseAgentLine(agent: AgentKind, line: string): ParsedLine {
  const text = line.trim()
  if (!text) return { events: [] }
  let j: any
  try {
    j = JSON.parse(text)
  } catch {
    return { events: [{ agent, kind: 'raw', text: clip(text) }] }
  }
  if (!j || typeof j !== 'object') return { events: [{ agent, kind: 'raw', text: clip(text) }] }
  return agent === 'claude' ? parseClaude(j, text) : parseCodex(j, text)
}

function parseClaude(j: any, raw: string): ParsedLine {
  if (j.type === 'system') return { events: [{ agent: 'claude', kind: 'start', text: j.subtype === 'init' ? `session started${j.model ? ` on ${j.model}` : ''}` : String(j.subtype ?? 'system'), data: { model: j.model, subtype: j.subtype } }] }
  if (j.type === 'assistant' || j.type === 'user') {
    const events: ParsedLine['events'] = []
    for (const part of (j.message?.content ?? []) as any[]) {
      if (part.type === 'text' && part.text) events.push({ agent: 'claude', kind: 'text', text: clip(part.text) })
      else if (part.type === 'tool_use') events.push({ agent: 'claude', kind: 'tool', text: `${part.name}`, data: { name: part.name, input: clipJson(part.input) } })
      else if (part.type === 'tool_result') events.push({ agent: 'claude', kind: 'tool_result', text: clip(asText(part.content)), data: { isError: !!part.is_error } })
    }
    return { events }
  }
  if (j.type === 'result') {
    const isError = !!j.is_error || (typeof j.subtype === 'string' && j.subtype.startsWith('error'))
    return {
      events: [{ agent: 'claude', kind: isError ? 'error' : 'result', text: clip(asText(j.result ?? j.subtype ?? '')), data: { subtype: j.subtype, turns: j.num_turns, costUsd: j.total_cost_usd ?? j.cost_usd } }],
      final: { summary: typeof j.result === 'string' ? j.result : undefined, costUsd: typeof (j.total_cost_usd ?? j.cost_usd) === 'number' ? (j.total_cost_usd ?? j.cost_usd) : undefined, isError },
    }
  }
  return { events: [{ agent: 'claude', kind: 'raw', text: clip(raw) }] }
}

function parseCodex(j: any, raw: string): ParsedLine {
  const t = String(j.type ?? '')
  if (t === 'thread.started') return { events: [{ agent: 'codex', kind: 'start', text: 'thread started', data: { thread: j.thread_id } }] }
  if (t === 'turn.started') return { events: [] }
  if (t === 'turn.completed') return { events: [{ agent: 'codex', kind: 'result', text: 'turn completed', data: { usage: j.usage } }] }
  if (t === 'turn.failed' || t === 'error') return { events: [{ agent: 'codex', kind: 'error', text: clip(asText(j.error?.message ?? j.message ?? 'error')) }], final: { isError: true } }
  if (t.startsWith('item.')) {
    const item = j.item ?? {}
    const done = t === 'item.completed'
    switch (item.type) {
      case 'agent_message':
        return done ? { events: [{ agent: 'codex', kind: 'text', text: clip(asText(item.text)) }], final: { summary: asText(item.text) } } : { events: [] }
      case 'reasoning':
        return { events: [] }
      case 'command_execution':
        return done
          ? { events: [{ agent: 'codex', kind: 'tool_result', text: clip(`${asText(item.command)} -> exit ${item.exit_code ?? '?'}\n${asText(item.aggregated_output)}`), data: { command: item.command, exitCode: item.exit_code } }] }
          : { events: [{ agent: 'codex', kind: 'tool', text: clip(asText(item.command)), data: { name: 'command', input: clip(asText(item.command)) } }] }
      case 'file_change':
        return done ? { events: [{ agent: 'codex', kind: 'tool', text: `file change: ${(item.changes ?? []).map((c: any) => `${c.kind} ${c.path}`).join(', ')}`, data: { name: 'file_change' } }] } : { events: [] }
      default:
        return { events: [{ agent: 'codex', kind: 'raw', text: clip(raw) }] }
    }
  }
  return { events: [{ agent: 'codex', kind: 'raw', text: clip(raw) }] }
}

function clipJson(v: unknown): unknown {
  const s = JSON.stringify(v ?? null)
  return s.length > 500 ? s.slice(0, 497) + '...' : v
}
