import { describe, expect, it } from 'vitest'
import { joinSpoken, listen, voiceError, voiceWay, type Recognition } from '../web/src/voice.ts'

const said = (...parts: [string, boolean][]) => ({ resultIndex: 0, results: parts.map(([transcript, isFinal]) => Object.assign([{ transcript }], { isFinal })) })

const made: Fake[] = []
class Fake implements Recognition {
  lang = ''
  continuous = false
  interimResults = false
  onresult: Recognition['onresult'] = null
  onerror: Recognition['onerror'] = null
  onend: Recognition['onend'] = null
  calls: string[] = []
  constructor() { made.push(this) }
  start() { this.calls.push('start') }
  stop() { this.calls.push('stop'); this.onend?.() }
  abort() { this.calls.push('abort'); this.onend?.() }
}
const open = () => {
  const log: unknown[] = []
  const session = listen(Fake, { lang: 'en-US', onText: (t) => log.push(['text', t]), onHearing: (t) => log.push(['hearing', t]), onEnd: (e) => log.push(['end', e]) })
  return { log, session, rec: made.at(-1)! }
}

describe('answering by voice', () => {
  it('records in a browser that can, and uses the voice typing of Windows in the desktop window', () => {
    expect(voiceWay({ desktop: false, recognition: true, windows: true })).toBe('record')
    expect(voiceWay({ desktop: true, recognition: true, windows: true })).toBe('windows')
    expect(voiceWay({ desktop: false, recognition: false, windows: true })).toBe('windows')
    expect(voiceWay({ desktop: false, recognition: false, windows: false })).toBe('none')
  })
  it('adds what was said after what is there', () => {
    expect([joinSpoken('', ' We use Gmail '), joinSpoken('We use Gmail.', 'And Zendesk'), joinSpoken('One\n', 'two'), joinSpoken('Kept', ' ')]).toEqual(['We use Gmail', 'We use Gmail. And Zendesk', 'One\ntwo', 'Kept'])
  })
  it('gives finished words as text and the rest only as a preview', () => {
    const { log, rec } = open()
    rec.onresult!(said(['We use Gmail', true], [' and Zen', false]))
    expect(log).toEqual([['text', 'We use Gmail'], ['hearing', 'and Zen']])
  })
  it('stops the box that was listening when another starts', () => {
    const first = open()
    const second = open()
    expect(first.rec.calls).toEqual(['start', 'stop'])
    expect(first.log).toEqual([['end', undefined]])
    expect(second.log).toEqual([])
    second.session.stop()
    expect(second.log).toEqual([['end', undefined]])
  })
  it('writes nothing after it was dropped', () => {
    const { log, session, rec } = open()
    session.drop()
    rec.onresult!(said(['too late', true]))
    expect(log).toEqual([['end', undefined]])
  })
  it('says why it cannot listen, and is quiet about silence', () => {
    const { log, rec } = open()
    rec.onerror!({ error: 'not-allowed' })
    rec.onend!()
    expect(log).toEqual([['end', 'The browser may not use the microphone. Allow it in the address bar, then try again.']])
    expect([voiceError('no-speech'), voiceError('aborted')]).toEqual([undefined, undefined])
  })
})
