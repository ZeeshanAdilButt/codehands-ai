import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { combinedFakeModel, platformFor, seedBlueprint, runBlueprintCase, type Platform } from '@ap/control-api'
import type { ModelRequest } from '@ap/ports'
import { blueprints } from '../blueprints/index.ts'
import bp, { lessonModel } from '../blueprints/lesson-review/index.ts'

const T = 'demo'
const caseOf = (name: string) => bp.cases.find((c) => c.name.startsWith(name))!
const viewOf = async (p: Platform, runId: string) => (await p.services.runs.get(T, runId))!
type View = Awaited<ReturnType<typeof viewOf>>
const outputOf = (view: View, box: string) => view.nodes.find((n) => n.nodeId === box)!.output as any

/** The prompts that the models get during a case, and the answers of our own where we give one. */
async function withModel(name: string, answers: unknown[], answer: (req: ModelRequest) => unknown, check: (view: View, asked: ModelRequest[], sent: any[]) => void) {
  const asked: ModelRequest[] = []
  const p = await platformFor({ ...bp, fakeModel: (req) => { asked.push(req); return answer(req) } })
  try {
    const { fakes } = await seedBlueprint(p, bp, T) as any
    const r = await runBlueprintCase(p, bp, T, { ...caseOf(name), answers: answers as any })
    check(await viewOf(p, r.runId), asked, fakes.courses.records)
  } finally { await p.close() }
}
const yes = { decision: 'approved' as const, by: 'Ines' }
const FACTS = "Does what it says agree with the school's own documents?"
/** The stand-in, with the answers of the judges changed. */
const judgesSay = (change: (answer: any, eyes: string) => any) => (req: ModelRequest) => {
  const a = lessonModel(req) as any
  const eyes = ['teacher', 'learner', 'expert'].find((e) => req.system?.includes(` ${e} `))!
  return req.meta?.promptKey === 'judge.checklist' ? { answers: a.answers.map((x: any) => change(x, eyes)) } : a
}

describe('lesson review blueprint', () => {
  let p: Platform
  let fakes: Record<string, any>
  const run = async (name: string) => {
    const r = await runBlueprintCase(p, bp, T, caseOf(name))
    return { ...r, view: await viewOf(p, r.runId) }
  }
  beforeAll(async () => {
    p = await platformFor(bp)
    fakes = (await seedBlueprint(p, bp, T)).fakes
  })
  afterAll(() => p.close())

  it('gives the author nothing before the editor approved it, also when all judges agree', async () => {
    const waiting = await runBlueprintCase(p, bp, T, { ...caseOf('1 '), name: 'undecided', answers: [] })
    expect(waiting.status).toBe('waiting')
    expect(fakes.courses.requests).toEqual([])
    const { view } = await run('1 ')
    expect(view.reviews[0]!.question).toMatch(/That is no proof.*Phases of the Moon/)
    expect(fakes.courses.records.map((r: any) => [r.method, r.path, r.body.draft])).toEqual([['POST', '/draft-feedback', 'moon-good.txt']])
  })

  it('does not give feedback twice without asking, and none that the editor rejected', async () => {
    const before = fakes.courses.records.length
    expect((await run('11 ')).path.at(-1)).toBe('again')
    expect((await run('3 ')).status).toBe('finished')
    expect(fakes.courses.records).toHaveLength(before)
  })

  it('gives a second feedback when the editor wants one, and none when they do not', async () => {
    const before = fakes.courses.records.length
    const again = (name: string, last: 'approved' | 'rejected') => runBlueprintCase(p, bp, T, { ...caseOf('1 '), name, answers: [yes, { ...yes, decision: last }] })
    const no = await again('a repeat', 'rejected')
    expect([no.status, no.path.at(-1)]).toEqual(['finished', 'again'])
    expect(fakes.courses.records).toHaveLength(before)
    expect((await again('a second one', 'approved')).path.slice(-3)).toEqual(['seen', 'again', 'store'])
    expect(fakes.courses.records).toHaveLength(before + 1)
  })

  it('does not praise the facts of a topic the school has no document for', async () => {
    const r = await runBlueprintCase(p, bp, T, { ...caseOf('9 '), name: 'judged without goals', answers: [yes] })
    const view = await viewOf(p, r.runId)
    expect(r.path.at(-1)).toBe('editor')
    const { feedback } = outputOf(view, 'notes')
    expect(feedback.leftOpen).toEqual(["Does what it says agree with the school's own documents?"])
    expect(feedback.works.map((x: any) => x.point)).not.toContain('facts')
    expect(view.reviews.at(-1)!.question).toContain('say nothing about this topic, so nobody checked the facts')
  })

  it('keeps in the feedback who saw it differently and what the editor made of it', async () => {
    await run('2 ')
    const { body } = fakes.courses.records.at(-1)
    expect(body.draft).toBe('moon-earth-shadow.txt')
    expect(body.differed).toHaveLength(1)
    expect(body.differed[0].settled).toBe('no')
    expect(Object.fromEntries(body.differed[0].judges.map((j: any) => [j.judge, j.answer]))).toEqual({ teacher: 'yes', learner: 'cannot tell', expert: 'no' })
    expect(JSON.stringify(body)).not.toMatch(/"(score|grade|total)"/)
  })

  it('leaves prompts of other workflows to their own stand-in, also those of other judges', () => {
    expect(lessonModel({ prompt: '', meta: { promptKey: 'compare-clause.main' } } as ModelRequest)).toHaveProperty('error')
    expect(lessonModel({ prompt: '- polite: Is it polite?\n\n<text>\nHi\n</text>', system: 'Read the text as a teacher would.', meta: { promptKey: 'judge.checklist' } } as ModelRequest)).toHaveProperty('error')
  })
})

it('gets its own stand-in also where all blueprints run together, as in the console', () => withModel('2 ', [], combinedFakeModel(blueprints.map((b) => b.fakeModel)), (view) => {
  expect(outputOf(view, 'points').open.points.map((x: any) => x.id)).toEqual(['facts'])
}))

describe('three judges with different eyes', () => {
  it('get the same questions, and every exit of a judge leads on', () => {
    const judges = ['teacher', 'learner', 'expert'].map((id) => bp.ir.nodes[id]!.config as any)
    expect(judges[1].checks).toEqual(judges[0].checks)
    expect(judges[2].checks).toEqual(judges[0].checks)
    expect(new Set(judges.map((j) => j.as)).size).toBe(3)
    expect(new Set(judges.map((j) => j.model)).size).toBeGreaterThan(1)
    for (const [from, to] of [['teacher', 'learner'], ['learner', 'expert'], ['expert', 'compare']]) {
      for (const exit of ['pass', 'fail', 'unsure']) expect(bp.workflowYaml).toContain(`- ${from}.${exit} -> ${to}\n`)
    }
  })

  it('do not see what the others said', () => withModel('2 ', [], lessonModel, (_view, asked) => {
    const judged = asked.filter((r) => r.meta?.promptKey === 'judge.checklist')
    expect(judged).toHaveLength(3)
    expect(new Set(judged.map((r) => r.prompt)).size).toBe(1)
    for (const r of judged) expect(r.prompt).not.toContain('I see nothing that speaks against it')
  }))

  it('are not counted as agreeing when a judge keeps inventing a quote', () => withModel('5 ', [], (req) => {
    const a = lessonModel(req) as any
    return req.meta?.promptKey === 'judge.checklist' && req.system?.includes('a teacher') ? { answers: a.answers.map((x: any) => ({ ...x, quote: 'The Moon is made of cheese.', answer: 'yes' })) } : a
  }, (view) => {
    const { open, openCount } = outputOf(view, 'points')
    const said = open.points.flatMap((x: any) => x.judges).concat(outputOf(view, 'points').agreed.flatMap((x: any) => x.judges)).filter((j: any) => j.judge === 'teacher')
    expect(JSON.stringify(said)).not.toContain('cheese')
    expect(said.every((j: any) => j.answer === 'cannot tell' && /does not count/.test(j.reason))).toBe(true)
    // what the judge meant is not lost with the words it made up
    expect(said.find((j: any) => /Its own reason was: New words are explained\./.test(j.reason))).toBeTruthy()
    // only the expert can tell about the facts now, and one voice is no agreement
    expect(open.points.map((x: any) => x.id)).toContain('facts')
    expect(openCount).toBeGreaterThan(0)
    expect(view.reviews[0]!.question).toMatch(/Only one judge could tell/)
  }))
})

describe('an answer that does not count', () => {
  it('is never a yes without words in the stand-in, so the samples do not depend on how such a yes is taken', () => {
    const ids = ((bp.ir.nodes.teacher!.config as any).checks as { id: string }[]).map((c) => c.id)
    for (const f of readdirSync(join(bp.dir, 'fixtures')).filter((x) => x.endsWith('.txt'))) {
      const text = readFileSync(join(bp.dir, 'fixtures', f), 'utf8').replace(/\r\n/g, '\n')
      for (const as of ['a teacher who has to give this lesson tomorrow', 'a learner who is new to the topic', 'an expert on the topic who checks every fact']) {
        const { answers } = lessonModel({ prompt: `${ids.map((id) => `- ${id}: ?`).join('\n')}\n\n<text>\n${text}\n</text>`, system: `Read the text as ${as} would.`, meta: { promptKey: 'judge.checklist' } } as ModelRequest) as any
        expect([f, as, answers.filter((a: any) => a.answer === 'yes' && !a.quote).map((a: any) => a.id)]).toEqual([f, as, []])
      }
    }
  })

  it('does not make "all saw it the same way" out of two answers and one "cannot tell"', () => withModel('1 ', [], lessonModel, (view) => {
    // the good lesson as it is shipped: the learner cannot tell about the facts
    expect(outputOf(view, 'compare').rows.find((r: any) => r.question === FACTS)).toMatchObject({ status: 'agree', silent: ['learner'] })
    const { feedback, why } = outputOf(view, 'notes')
    expect(why[0]).toMatch(/^All 3 judges saw 5 of 6 points the same way\. That is no proof/)
    expect(why[1]).toBe(`Only 2 of 3 judges answered "${FACTS}", and they said yes (learner could not tell)`)
    expect(feedback.partly).toEqual([{ question: FACTS, answer: 'yes', judges: expect.arrayContaining([expect.objectContaining({ judge: 'learner', answer: 'cannot tell' })]) }])
    expect(feedback.differed).toEqual([])
    expect(view.reviews.at(-1)!.question).toContain('learner could not tell')
  }))

  it('shows the editor a no that was not proven, with the reason the judge gave', () => withModel('1 ', [], judgesSay((x, eyes) => (
    eyes === 'learner' && x.id === 'example' ? { ...x, answer: 'no', quote: 'The Moon is made of cheese.', reason: 'The example comes before the idea it shows.' } : x
  )), (view) => {
    expect(outputOf(view, 'learner').answers.find((a: any) => a.id === 'example')).toMatchObject({ answer: 'cannot tell', proof: 'not in the text' })
    const { feedback, why } = outputOf(view, 'notes')
    expect(why[0]).toMatch(/^All 3 judges saw 4 of 6 points the same way/)
    expect(why.join('\n')).toMatch(/Only 2 of 3 judges answered "Is there an example that shows the idea at work\?", and they said yes \(learner: It quoted words that are not in the lesson, so its answer does not count\. Its own reason was: The example comes before the idea it shows\.\)/)
    expect(JSON.stringify([feedback, why])).not.toContain('cheese')
  }))

  it('takes a yes without words of the lesson for not shown, and builds no praise on it', () => withModel('4 ', [], judgesSay((x) => ({ ...x, answer: 'yes', quote: '' })), (view, asked) => {
    // the judge step lets it through, and all three "agree"
    expect(outputOf(view, 'teacher')).toMatchObject({ result: 'pass' })
    expect(outputOf(view, 'compare')).toMatchObject({ agreeCount: 6, differCount: 0 })
    const { feedback, why } = outputOf(view, 'notes')
    expect(feedback).toMatchObject({ works: [], suggestions: [] })
    expect(feedback.leftOpen).toHaveLength(6)
    expect(why[0]).toMatch(/^All 3 judges saw 0 of 6 points the same way/)
    expect(why[1]).toBe('No judge gave an answer that counts to "Does it teach the goal that it states?" (expert, learner and teacher said yes without words of the lesson), so it is not settled and the feedback does not mention it')
    expect(view.reviews.at(-1)!.question).toContain('said yes without words of the lesson')
    // nothing was decided, so no model was asked to write about it
    expect(asked.filter((r) => r.meta?.promptKey === 'write-feedback.main')).toEqual([])
  }))

  it('lets a point stand on the judges who showed words, and names the one who did not', () => withModel('1 ', [], judgesSay((x, eyes) => (
    eyes === 'teacher' && x.id === 'goal' ? { ...x, quote: '' } : eyes !== 'expert' && x.id === 'practice' ? { ...x, quote: '' } : x
  )), (view, asked) => {
    const { feedback, why } = outputOf(view, 'notes')
    expect(why.join('\n')).toContain('Only 2 of 3 judges answered "Does it teach the goal that it states?", and they said yes (teacher said yes without words of the lesson)')
    // one voice is no agreement
    expect(why.join('\n')).toContain('Only expert gave an answer that counts to "Does the learner get something to do with the idea?" (learner and teacher said yes without words of the lesson), so it is not settled and the feedback does not mention it')
    expect(feedback.leftOpen).toEqual(['Does the learner get something to do with the idea?'])
    const points = JSON.parse(/<points>\n([\s\S]*)\n<\/points>/.exec(asked.find((r) => r.meta?.promptKey === 'write-feedback.main')!.prompt)![1]!)
    expect(points.find((x: any) => x.point === 'goal').judges.map((j: any) => j.judge)).toEqual(['expert', 'learner'])
    expect(points.map((x: any) => x.point)).not.toContain('practice')
  }))

  it('marks a yes without words where the editor settles a difference', () => withModel('2 ', [], judgesSay((x, eyes) => (
    eyes === 'teacher' && x.id === 'facts' ? { ...x, quote: '' } : x
  )), (view) => {
    expect(view.reviews[0]!.question).toContain('expert says no, learner says cannot tell, teacher says yes without words of the lesson')
  }))
})

describe('the feedback', () => {
  it('leaves out what nobody settled, and says so to the editor', () => withModel('2 ', [yes], lessonModel, (view, _asked, sent) => {
    const { feedback, why } = outputOf(view, 'notes')
    expect(feedback.leftOpen).toEqual(["Does what it says agree with the school's own documents?"])
    expect(feedback.differed[0].settled).toBe('left open')
    expect([...feedback.works, ...feedback.suggestions].map((x: any) => x.point)).not.toContain('facts')
    expect(why.join('\n')).toMatch(/This is not settled/)
    expect(sent).toEqual([])
  }))

  it('is written again when it praises what was decided with no, or quotes what is not there', () => withModel('4 ', [], (req) => {
    const a = lessonModel(req) as any
    if (req.meta?.promptKey !== 'write-feedback.main' || /Your earlier answer was rejected/.test(req.prompt)) return a
    return { works: [{ ...a.works[0], point: 'goal' }], suggestions: [{ ...a.suggestions[0], quote: 'The Moon is made of cheese.' }] }
  }, (view) => {
    const error = String(view.events.find((e) => e.type === 'node.retried' && e.nodeId === 'notes')?.data.error)
    expect(error).toMatch(/"goal" was not decided with yes/)
    expect(error).toMatch(/not in the lesson/)
    expect(outputOf(view, 'notes').feedback.suggestions).toHaveLength(1)
  }))

  it('drops what stays wrong, and tells the editor what is missing', () => withModel('4 ', [], (req) => {
    const a = lessonModel(req) as any
    return req.meta?.promptKey === 'write-feedback.main' ? { works: [], suggestions: [{ ...a.suggestions[0], quote: 'The Moon is made of cheese.' }] } : a
  }, (view) => {
    const { feedback, why } = outputOf(view, 'notes')
    expect(feedback.suggestions).toEqual([])
    expect(why.join('\n')).toMatch(/no suggestion on "goal"/)
    expect(view.reviews.at(-1)!.question).toMatch(/Left out or not complete/)
  }))
})
