import type { ModelRequest } from '@ap/ports'
import { addClaimTable, defineBlueprint } from '@ap/blueprints'
import { addFakeApi } from '../_kit.ts'
import draftTopic from './components/draft-topic.ts'
import rubricPoints from './components/rubric-points.ts'
import writeFeedback from './components/write-feedback.ts'

const UNKNOWN = { error: 'the demo model does not know this prompt' }
const RUBRIC = ['goal', 'facts', 'words', 'example', 'practice', 'pictures']
interface Said { answer: string; quote: string; reason: string }
const say = (answer: string, quote: string, reason: string): Said => ({ answer, quote, reason })

/**
 * What each of the three says about the made-up drafts in `fixtures/`. They are made to differ in the ways real readers do:
 * the teacher likes a fluent text, the learner trips over words, the expert holds it against the documents.
 */
function opinions(eyes: 'teacher' | 'learner' | 'expert', text: string, told: boolean): Record<string, Said> {
  const words = (r: RegExp) => r.exec(text)?.[0] ?? ''
  const exercise = /^Exercise/.test(text)
  const first = words(/Look at the Moon tonight[^.]*\./)
  const shadow = words(/The dark part is the shadow of the Earth\./)
  const tides = words(/The Moon also moves the sea\./)
  const praise = words(/this lesson meets all criteria/)
  const phases = words(/waxing crescent to waning gibbous/)
  const example = words(/An example:[^.]*\./)
  const explained = phases || words(/which means [^.]*\./) || words(/Melted rock is called magma\./)
  return {
    goal: tides ? say('no', tides, 'The goal is about the shape of the Moon, and this is about the sea.')
      // misremembers a sentence once, as models do
      : eyes === 'teacher' && /gone by/.test(first) && !told ? say('yes', 'Look at the Moon tonight and again in a week.', 'It starts from what you can see.')
      : say('yes', first || words(/Draw the Moon in four places around the Earth\./) || words(/Goal: [^.]*\./), 'It leads to the goal step by step.'),
    facts: eyes === 'learner' ? say('cannot tell', '', 'I am new to this and cannot know.')
      : shadow && eyes === 'expert' ? say('no', shadow, 'The documents say that the phases are not the shadow of the Earth.')
      : say('yes', shadow || words(/Goal: [^.]*\./), 'I see nothing that speaks against it.'),
    words: phases && eyes === 'learner' ? say('no', phases, 'I do not know these words, and nobody explains them.')
      : eyes === 'teacher' && praise ? say('yes', praise, 'The lesson says so itself.')
      // a yes comes with the words it rests on. The exercise brings no new word
      : explained ? say('yes', explained, 'New words are explained.') : say('does not apply', '', 'It brings no new word.'),
    example: example ? say('yes', example, 'It shows the idea at work.')
      : exercise && eyes !== 'learner' ? say('does not apply', '', 'This is an exercise. The example was in the lesson.') : say('no', '', 'I found no example.'),
    practice: say('yes', words(/Your turn:[^.]*\./) || words(/Draw the Sun on the left side of your page/), 'There is something to do.'),
    pictures: /Picture 1/.test(text) ? say('cannot tell', words(/Picture 1[^.]*\./), 'I have only the text and cannot see the picture.') : say('does not apply', '', 'It needs no picture.'),
  }
}

const SUGGEST: Record<string, string> = {
  goal: 'The goal promises why the Moon changes its shape, and this part is about the sea. You could go on with the light on the Moon here and keep the sea for a lesson of its own.',
  facts: 'The school guide says that the phases are not the shadow of the Earth. You could say here that the Sun always lights up one half, and that we see more or less of it.',
  words: 'These words are new for most learners. You could explain them here, or leave them out.',
  example: 'You could add one example here that shows the idea at work.',
}

/** Plays all four models of this sample, so it runs without a key and costs nothing. It says nothing about how well a real model judges. */
export function lessonModel(req: ModelRequest): unknown {
  const between = (tag: string) => new RegExp(`<${tag}>\\n([\\s\\S]*)\\n</${tag}>`).exec(req.prompt)?.[1] ?? ''
  if (req.meta?.promptKey === 'judge.checklist') {
    const asked = [...(req.prompt.split('\n<')[0] ?? '').matchAll(/^- (\w+): /gm)].map((m) => m[1]!)
    const eyes = (['teacher', 'learner', 'expert'] as const).find((e) => req.system?.includes(`Read the text as a${e === 'expert' ? 'n' : ''} ${e} `))
    // other workflows have judges too
    if (!eyes || asked.length !== RUBRIC.length || !asked.every((id) => RUBRIC.includes(id))) return UNKNOWN
    const said = opinions(eyes, between('text'), /Your earlier answer was rejected/.test(req.prompt))
    return { answers: asked.map((id) => ({ id, ...said[id]! })) }
  }
  if (req.meta?.promptKey !== 'write-feedback.main') return UNKNOWN
  const points = JSON.parse(between('points')) as { point: string; decision: string; judges: Said[] }[]
  const quote = (p: (typeof points)[number]) => p.judges.find((j) => j.quote)?.quote ?? /Goal: [^.]*\./.exec(between('lesson'))![0]
  return {
    works: points.filter((p) => p.decision === 'yes').slice(0, 2).map((p) => ({ point: p.point, quote: quote(p), text: 'This works well. Please keep it.' })),
    suggestions: points.filter((p) => p.decision === 'no').map((p) => ({ point: p.point, quote: quote(p), text: SUGGEST[p.point] ?? 'Please look at this once more.' })),
  }
}

export default defineBlueprint(import.meta.url, {
  components: [draftTopic, rubricPoints, writeFeedback],
  fakeModel: lessonModel,
  async setup(p, tenantId) {
    const courses = await addFakeApi(p, tenantId, 'courses', 'FB')
    await addClaimTable(p, tenantId, 'lesson-review', 'lesson_feedback_done')
    await p.services.policy.set(tenantId, 'lesson-review', {
      id: 'every-lesson-feedback', component: 'actions/http-request', when: { path: 'body.kind', equals: 'lesson-feedback' }, then: 'review', message: 'No feedback reaches an author without the editor',
    })
    return { courses }
  },
})
