/** Answering by voice: which way this browser offers, and the listening itself. No page code here, so it can be tested without one. */

/** The part of the browser's speech recognition that is used. */
export interface Recognition {
  lang: string
  continuous: boolean
  interimResults: boolean
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null
  onerror: ((e: { error: string }) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}
export type RecognitionClass = new () => Recognition

/**
 * `record`: the browser turns speech into text. `windows`: Windows types what is said (Windows + H). `none`: nothing is offered.
 * The desktop window has the browser's class but no speech service behind it, so it always gets the Windows way.
 */
export function voiceWay(o: { desktop: boolean; recognition: boolean; windows: boolean }): 'record' | 'windows' | 'none' {
  if (o.recognition && !o.desktop) return 'record'
  return o.windows ? 'windows' : 'none'
}

/** What was said goes after what is already in the box. */
export function joinSpoken(before: string, said: string): string {
  const add = said.trim()
  if (!add) return before
  return !before || /\s$/.test(before) ? before + add : `${before} ${add}`
}

/** Why listening stopped, in plain words. Silence and our own stop are no errors. */
export function voiceError(code: string): string | undefined {
  if (code === 'aborted' || code === 'no-speech') return undefined
  if (code === 'not-allowed' || code === 'service-not-allowed') return 'The browser may not use the microphone. Allow it in the address bar, then try again.'
  if (code === 'audio-capture') return 'No microphone was found.'
  if (code === 'network') return 'The speech service of your browser could not be reached.'
  if (code === 'language-not-supported') return 'Your browser cannot turn speech in this language into text.'
  return 'The browser could not turn speech into text.'
}

let current: Recognition | undefined

/** Starts listening and ends any other box that was listening. The answer ends it: `stop` keeps the last words, `drop` does not. */
export function listen(Rec: RecognitionClass, o: { lang: string; onText: (said: string) => void; onHearing: (words: string) => void; onEnd: (error?: string) => void }): { stop: () => void; drop: () => void } {
  current?.stop()
  const r = new Rec()
  let error: string | undefined
  let over = false
  const end = (why?: string) => {
    if (over) return
    over = true
    if (current === r) current = undefined
    o.onEnd(why)
  }
  r.lang = o.lang
  r.continuous = true
  r.interimResults = true
  r.onresult = (e) => {
    if (over) return
    let hearing = ''
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const said = e.results[i]![0]!.transcript
      if (e.results[i]!.isFinal) o.onText(said)
      else hearing += said
    }
    o.onHearing(hearing.trim())
  }
  r.onerror = (e) => { error = voiceError(e.error) }
  r.onend = () => end(error)
  current = r
  try {
    r.start()
  } catch {
    end(voiceError('unknown'))
  }
  return { stop: () => r.stop(), drop: () => { end(); r.abort() } }
}
