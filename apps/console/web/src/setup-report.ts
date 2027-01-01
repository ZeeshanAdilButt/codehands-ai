/**
 * What the screens say about the documents and chat of a folder after a deploy, after a test that deployed, and for the
 * first draft of the Playground: what the setup made, what was there, what changed, what waits and why, and its notes.
 */
import { draftWaitingWords, waitingWords, type WaitingAssistant } from './assistants'

export interface DocumentsChat {
  collections: { made: string[]; there: string[]; notMade: { name: string; why: string }[] }
  assistants: { made: string[]; there: string[]; waiting: WaitingAssistant[]; changed?: string[] }
  notes: string[]
  /** Collections that were in the workspace before the folder, which a person may confirm for it. */
  toConfirm?: string[]
  folder?: string
}

const named = (kind: 'collection' | 'assistant', names: string[]) => `${kind}${names.length === 1 ? '' : 's'} ${names.map((n) => `"${n}"`).join(', ')}`
const both = (collections: string[], assistants: string[]) => [collections.length ? `the ${named('collection', collections)}` : '', assistants.length ? `the chat ${named('assistant', assistants)}` : ''].filter(Boolean).join(' and ')
const ended = (why: string) => `${why.replace(/[.\s]+$/, '')}.`

/** What writing the workflow again would do to the files of the folder. */
export function planWords(files: { path: string; status: 'new' | 'changed' | 'kept' | 'removed' }[]): string {
  const of = (...wanted: string[]) => files.filter((f) => wanted.includes(f.status)).map((f) => f.path).join(', ')
  const [write, away, kept] = [of('new', 'changed'), of('removed'), of('kept')]
  return `This would write ${write || 'nothing'}${away ? `, take away ${away}` : ''}${kept ? `, and keep your edits in ${kept}` : ''}. No other file changes.`
}

/** One line for each thing the setup did or left, without its notes. Empty when it did and left nothing. */
export function setupLines(s: DocumentsChat): string[] {
  const changed = s.assistants.changed ?? []
  const made = both(s.collections.made, s.assistants.made)
  const there = both(s.collections.there, s.assistants.there.filter((n) => !changed.includes(n)))
  return [
    made && `Made ${made}.`,
    there && `Already there: ${there}.`,
    changed.length ? `Changed the chat ${named('assistant', changed)}.` : '',
    ...s.collections.notMade.map((x) => `Not made: the collection "${x.name}": ${ended(x.why)}`),
    ...s.assistants.waiting.map((x) => `Waiting: the chat assistant "${x.name}": ${ended(x.why)}`),
  ].filter(Boolean)
}

/** The assistants that are waiting and that the lines of the setup do not name already. */
export function otherWaiting(waiting: WaitingAssistant[] | undefined, s: DocumentsChat | undefined): WaitingAssistant[] {
  const said = new Set(s?.assistants.waiting.map((x) => x.name))
  return (waiting ?? []).filter((x) => !said.has(x.name))
}

/** Whether something of the setup is not as it should be yet, so a person has to look. */
export const needsLooking = (s: DocumentsChat | undefined, waiting: WaitingAssistant[]) =>
  !!(waiting.length || s?.assistants.waiting.length || s?.collections.notMade.length || s?.toConfirm?.length)

const ofTest = (w: WaitingAssistant) => w.why === 'a test run makes no assistant'
/** Whether the console could make one of these now, for a workflow that is live: a test left it, and a screen asks. */
export const canMakeNow = (waiting: WaitingAssistant[]) => waiting.some(ofTest)

/** The assistants a test run or a try left waiting, with what makes them. */
export function testWaitingWords(waiting: WaitingAssistant[], fromFolder: boolean): string | undefined {
  const said = waitingWords(waiting) && draftWaitingWords(waiting)
  return said && (fromFolder && canMakeNow(waiting) ? `${said} Deploy as draft makes an assistant of the folder.` : said)
}
