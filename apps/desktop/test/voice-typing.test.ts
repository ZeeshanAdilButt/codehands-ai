import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { toggleVoiceTyping, voiceTypingCommand } from '../src/voice-typing.ts'

const ending = (how: (p: EventEmitter) => void) => (() => {
  const p = new EventEmitter()
  setImmediate(() => how(p))
  return p
}) as never

describe('the voice typing of Windows', () => {
  it('presses Windows + H and lets both keys go again', () => {
    const { exe, args } = voiceTypingCommand('C:\\Windows')
    expect(exe).toMatch(/powershell\.exe$/)
    const script = Buffer.from(args.at(-1)!, 'base64').toString('utf16le')
    // 0x5B is the Windows key, 0x48 is H; flag 2 lets a key go
    expect([...script.matchAll(/keybd_event\((0x\w+), 0, (\d)/g)].map((m) => [m[1], (Number(m[2]) & 2) ? 'up' : 'down'])).toEqual([['0x5B', 'down'], ['0x48', 'down'], ['0x48', 'up'], ['0x5B', 'up']])
  })
  it('says whether it worked, so the page can name the keys instead', async () => {
    expect(await toggleVoiceTyping({ platform: 'win32', run: ending((p) => p.emit('exit', 0)) })).toBe(true)
    expect(await toggleVoiceTyping({ platform: 'win32', run: ending((p) => p.emit('exit', 1)) })).toBe(false)
    expect(await toggleVoiceTyping({ platform: 'win32', run: ending((p) => p.emit('error', new Error('blocked'))) })).toBe(false)
    expect(await toggleVoiceTyping({ platform: 'linux' })).toBe(false)
  })
})
