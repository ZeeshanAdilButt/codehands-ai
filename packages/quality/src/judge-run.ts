import { ChecklistError, checklistPrompt, countedAnswer, joinVotes, readCheckAnswers, renderTemplate, type CheckedAnswer, type ChecklistVerdict, type JoinedAnswer } from '@ap/core'
import type { Database, Model } from '@ap/ports'
import { valueAt } from '@ap/services'
import { claimsPrompt, claimsResult, leftOut, noPassages, readClaims, readPassages, readSupport, supportPrompt, unclaimedNumbers, type CheckedClaim } from './claims.ts'
import { examplesPrompt, type JudgeExample } from './examples.ts'
import type { JudgeVersion } from './judge-version.ts'
import { QualityError, parseModelJson } from './util.ts'

/** Asks the model for one verdict. What a judge reads comes from the run's own record, and nothing is searched again. */

export interface BoxRecord {
  input: unknown
  output: unknown
  /** The model that made the output, when one did. */
  model: string | null
}

/** The last finished turn of a box. Says why when there is none, or when retention removed what it held. */
export async function readBox(db: Database, runId: string, nodeId: string): Promise<BoxRecord> {
  const [node] = await db.query(
    `select n.input, n.output, n.model, r.meta->>'purged' as purged from node_runs n join runs r on r.id = n.run_id
     where n.run_id = $1 and n.node_id = $2 and n.status = 'ok' order by n.visit desc limit 1`, [runId, nodeId])
  if (!node) throw new QualityError(400, `run ${runId} has no finished box "${nodeId}" to judge`)
  if (node.purged === 'true') throw new QualityError(400, `the data of run ${runId} was removed by the retention policy, so it cannot be judged any more`)
  return { input: node.input ?? null, output: node.output ?? null, model: node.model ?? null }
}

/** The value at a place such as `output.body` or `nodes.find.passages`. A place that is not there is an error and not an empty text. */
export async function readPlace(db: Database, runId: string, box: BoxRecord, place: string): Promise<unknown> {
  const [, root, rest] = /^(input|output|nodes\.[A-Za-z0-9_-]+)[.]?(.*)$/.exec(place)!
  const from = root === 'input' ? box.input : root === 'output' ? box.output : (await readBox(db, runId, root!.slice('nodes.'.length))).output
  const value = rest ? valueAt(from, rest) : from
  if (value === undefined) throw new QualityError(400, `run ${runId} has nothing at "${place}"`)
  return value
}

/** A value as a person would read it. Not JSON, whose marks for quotes and line breaks would keep a quote from being found. */
export function readable(value: unknown, name = ''): string {
  if (value === null || value === undefined) return ''
  if (typeof value !== 'object') return name ? `${name}: ${value}` : String(value)
  return Object.entries(value).map(([k, v]) => readable(v, [name, Array.isArray(value) ? Number(k) + 1 : k].filter((x) => x !== '').join(' '))).filter(Boolean).join('\n')
}

export async function readText(db: Database, runId: string, box: BoxRecord, v: JudgeVersion): Promise<{ text: string; about?: string }> {
  return {
    text: readable(await readPlace(db, runId, box, v.settings.text)),
    ...(v.settings.about ? { about: readable(await readPlace(db, runId, box, v.settings.about)) } : {}),
  }
}

export interface Outcome {
  verdict: ChecklistVerdict
  reason: string | null
  /** The share of the votes that gave this verdict. Null with one vote: one answer says nothing about doubt. */
  confidence: number | null
  votes: ChecklistVerdict[]
  /** Ids of the questions or claims that decided it. */
  decidedBy: string[]
  /** Ids of the questions that only warn, and what else was noticed. */
  warnings: string[]
  answers: (JoinedAnswer | CheckedClaim)[] | null
  costUsd: number
}

const turned = <T>(list: T[], by: number) => (list.length ? [...list.slice(by % list.length), ...list.slice(0, by % list.length)] : list)

export class JudgeAsker {
  constructor(private db: Database, private model: Model, private o: { tenantId: string; judgeId: string; workflow: string; nodeId: string }) {}

  private cost = 0
  /** One call. Several votes are asked with temperature 1, because the same answer three times is one vote. The gateway would send 0. */
  async ask(v: JudgeVersion, step: 'judge' | 'claims' | 'compare', prompt: string, vote = 0): Promise<unknown> {
    const asked = v.asks.find((a) => a.step === step)
    if (!asked) throw new QualityError(400, 'this judge has no questions to compare two texts with')
    const models = [v.model, ...v.settings.otherModels]
    const res = await this.model.generate({
      model: models[vote % models.length]!, system: asked.system, prompt, schema: asked.schema,
      temperature: v.settings.votes > 1 && step !== 'compare' ? 1 : 0,
      meta: { promptKey: `judge:${this.o.judgeId}`, nodeId: this.o.nodeId, tenantId: this.o.tenantId },
    })
    this.cost += res.costUsd ?? 0
    return parseModelJson(res) ?? res.text
  }
  get costUsd() {
    return this.cost
  }

  async verdict(v: JudgeVersion, runId: string): Promise<Outcome> {
    const box = await readBox(this.db, runId, this.o.nodeId)
    // the examples that are shown depend on the run
    this.shown = undefined
    const out = v.kind === 'plain' ? await this.plain(v, runId, box) : v.kind === 'checklist' ? await this.checklist(v, runId, box) : await this.sources(v, runId, box)
    const min = v.settings.minConfidence
    const unsure = min !== null && out.verdict !== 'unsure' && out.confidence !== null && out.confidence < min
    const hidden = this.hiddenExamples(v)
    return {
      ...out, costUsd: this.cost,
      warnings: [...out.warnings, ...(hidden ? [`${hidden} ${hidden === 1 ? 'example was' : 'examples were'} not shown for this run, because it repeats one of them`] : [])],
      ...(unsure ? { verdict: 'unsure' as const, reason: `Only ${Math.round(out.confidence! * out.votes.length)} of ${out.votes.length} votes said ${out.verdict}.` } : {}),
    }
  }

  private shown?: (JudgeExample & { text: string; about?: string })[]
  /** How many examples of the version were not shown for the run. */
  private hiddenExamples(v: JudgeVersion): number {
    return this.shown ? v.examples.length - this.shown.length : 0
  }
  /**
   * The examples of a version, read from their runs each time, so that a run the retention policy cleared is never shown.
   * An example that the run repeats is left out: the run is a replay of it, or has the same text. Its label would give the
   * answer away. As many of the other kind go with it, because a judge follows the label it sees most.
   */
  private async examples(v: JudgeVersion, vote: number, runId: string, text: string): Promise<string> {
    if (!this.shown) {
      const own = await this.line(runId)
      const read = []
      for (const e of v.examples) {
        try {
          const box = await readBox(this.db, e.runId, this.o.nodeId)
          read.push({ ...e, ...(await readText(this.db, e.runId, box, v)) })
        } catch {
          throw new QualityError(409, `version ${v.version} of this judge shows run ${e.runId} as an example, and its data is gone. Make a new version with other examples.`)
        }
      }
      const others = read.filter((e) => !own.has(e.runId) && e.text !== text)
      const each = others.length === read.length ? Infinity : Math.min(...(['pass', 'fail'] as const).map((l) => others.filter((e) => e.label === l).length))
      const seen = { pass: 0, fail: 0 }
      this.shown = others.filter((e) => seen[e.label]++ < each)
    }
    return examplesPrompt(turned(this.shown, vote))
  }

  /** The run and the runs it is a replay of, the first one included. */
  private async line(runId: string): Promise<Set<string>> {
    const line = new Set([runId])
    for (let at: string | undefined = runId; at && line.size <= 10;) {
      at = (await this.db.query('select parent_run_id from runs where id = $1', [at]))[0]?.parent_run_id ?? undefined
      if (!at || line.has(at)) break
      line.add(at)
    }
    return line
  }

  private async plain(v: JudgeVersion, runId: string, box: BoxRecord): Promise<Omit<Outcome, 'costUsd'>> {
    const said: { verdict: 'pass' | 'fail'; reason: string | null }[] = []
    const { text } = v.examples.length ? await readText(this.db, runId, box, v) : { text: '' }
    for (let n = 0; n < v.settings.votes; n++) {
      const json = (x: unknown) => JSON.stringify(x ?? null, null, 2)
      const prompt = renderTemplate(v.prompt, { input: json(box.input), output: json(box.output), workflow: this.o.workflow, box: this.o.nodeId })
      const a = await this.ask(v, 'judge', (await this.examples(v, n, runId, text)) + prompt, n)
      const answer = a as { verdict?: unknown; reason?: unknown } | string
      const raw = String(typeof answer === 'string' ? answer : answer.verdict ?? JSON.stringify(answer)).toLowerCase()
      const verdict = /\bfail\b/.test(raw) ? 'fail' : /\bpass\b/.test(raw) ? 'pass' : undefined
      if (!verdict) throw new QualityError(400, `judge ${this.o.judgeId} gave no pass or fail: ${raw.slice(0, 80)}`)
      said.push({ verdict, reason: typeof answer !== 'string' && typeof answer.reason === 'string' ? answer.reason : null })
    }
    const votes = said.map((s) => s.verdict)
    const most = (['pass', 'fail'] as const).find((x) => votes.filter((y) => y === x).length * 2 > votes.length)
    const of = (x: string) => votes.filter((y) => y === x).length
    return {
      verdict: most ?? 'unsure', reason: most ? said.find((s) => s.verdict === most)!.reason : `The votes differ: ${of('pass')} pass, ${of('fail')} fail.`,
      confidence: votes.length > 1 ? Math.max(of('pass'), of('fail')) / votes.length : null, votes, decidedBy: [], warnings: [], answers: null,
    }
  }

  private async checklist(v: JudgeVersion, runId: string, box: BoxRecord): Promise<Omit<Outcome, 'costUsd'>> {
    const { text, about } = await readText(this.db, runId, box, v)
    // no model is paid to read nothing
    if (!text.trim()) return { verdict: 'unsure', reason: 'There is no text to read.', confidence: null, votes: [], decidedBy: [], warnings: [], answers: [] }
    const given: CheckedAnswer[][] = []
    for (let n = 0; n < v.settings.votes; n++) {
      // each vote gets the questions and the examples in another order
      const raw = await this.ask(v, 'judge', (await this.examples(v, n, runId, text)) + checklistPrompt({ checks: turned(v.checks, n), text, about }), n)
      try {
        given.push(readCheckAnswers(v.checks, raw, text))
      } catch (e) {
        if (e instanceof ChecklistError) throw new QualityError(400, `the judge's answer cannot be used: ${e.message}`)
        throw e
      }
    }
    const joined = joinVotes(v.checks, given)
    const say = (id: string) => {
      const a = joined.answers.find((x) => x.id === id)!
      const why = a.proof === 'not in the text' ? 'It quotes words that are not in the text.' : a.proof === 'not shown' ? 'It said yes without words of the text that show it.' : a.reason
      return `${v.checks.find((c) => c.id === id)!.question} ${countedAnswer(a)}.${why ? ` ${why}` : ''}`
    }
    const reason = joined.result === 'pass' ? (joined.warnings.length ? `Passed, with a warning: ${joined.warnings.map(say).join(' ')}` : null) : joined.decidedBy.map(say).join(' ') || 'The votes differ.'
    return {
      verdict: joined.result, reason, confidence: given.length > 1 ? joined.agree : null, votes: joined.votes, decidedBy: joined.decidedBy, warnings: joined.warnings,
      answers: joined.answers.map((a) => ({ ...a, answer: countedAnswer(a) })),
    }
  }

  private async sources(v: JudgeVersion, runId: string, box: BoxRecord): Promise<Omit<Outcome, 'costUsd'>> {
    const { text } = await readText(this.db, runId, box, v)
    const passages = readPassages(await readPlace(this.db, runId, box, v.settings.passages!), v.settings.passages!)
    if (!text.trim()) return { verdict: 'unsure', reason: 'There is no text to read.', confidence: null, votes: [], decidedBy: [], warnings: [], answers: [] }
    const { claims, madeUp } = readClaims(await this.ask(v, 'claims', claimsPrompt(text)), text)
    const checked = !claims.length || !passages.length ? noPassages(claims) : readSupport(claims, passages, await this.ask(v, 'judge', supportPrompt(claims, passages)))
    const open = unclaimedNumbers(text, claims).length
    const r = claimsResult(checked, open, madeUp)
    const warnings = [
      ...(open ? [`${open} of its sentences ${open === 1 ? 'holds' : 'hold'} a number that no claim repeats, so nobody held it against the passages`] : []),
      ...(madeUp ? [leftOut(madeUp)] : []),
    ]
    return { verdict: r.verdict, reason: r.reason, confidence: null, votes: [r.verdict], decidedBy: r.decidedBy, warnings, answers: checked }
  }
}
