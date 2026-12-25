import { spawn } from 'node:child_process'
import { join } from 'node:path'

/** Presses Windows + H once, as a keyboard would: Windows then types what is said into the box that has the cursor. A second press ends it. */
const PRESS = `
$k = Add-Type -PassThru -Name Keys -Namespace CodeHands -MemberDefinition '[DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);'
$k::keybd_event(0x5B, 0, 1, [UIntPtr]::Zero)
$k::keybd_event(0x48, 0, 0, [UIntPtr]::Zero)
$k::keybd_event(0x48, 0, 2, [UIntPtr]::Zero)
$k::keybd_event(0x5B, 0, 3, [UIntPtr]::Zero)
`

export const voiceTypingCommand = (systemRoot = process.env.SystemRoot ?? 'C:\\Windows') => ({
  exe: join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  args: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(PRESS, 'utf16le').toString('base64')],
})

/** Turns the voice typing of Windows on or off. False when that could not be done; the page then says which keys to press. */
export function toggleVoiceTyping(o: { platform?: NodeJS.Platform; run?: typeof spawn } = {}): Promise<boolean> {
  if ((o.platform ?? process.platform) !== 'win32') return Promise.resolve(false)
  const { exe, args } = voiceTypingCommand()
  return new Promise((done) => {
    try {
      const p = (o.run ?? spawn)(exe, args, { windowsHide: true, stdio: 'ignore', timeout: 15_000 })
      p.once('error', () => done(false))
      p.once('exit', (code) => done(code === 0))
    } catch {
      done(false)
    }
  })
}
