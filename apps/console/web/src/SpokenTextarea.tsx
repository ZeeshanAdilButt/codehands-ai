import { useEffect, useRef, useState, type ReactNode, type TextareaHTMLAttributes } from 'react'
import { desktopShell } from './desktop-shell'
import { Button, Textarea } from './ui'
import { joinSpoken, listen, voiceWay, type RecognitionClass } from './voice'

const recognition = () => {
  const w = window as unknown as { SpeechRecognition?: RecognitionClass; webkitSpeechRecognition?: RecognitionClass }
  return w.SpeechRecognition ?? w.webkitSpeechRecognition
}

type Props = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange'> & { value: string; onText: (v: string) => void; /** Listening ends while this is true, for example while an answer is sent. */ busy?: boolean; /** Stands at the end of the row under the box, beside Speak. */ end?: ReactNode }

/** A text box that can also be filled by speaking. What was said is ordinary text: read it, change it, then send it. */
export function SpokenTextarea({ value, onText, busy, end, ...rest }: Props) {
  const Rec = recognition()
  const way = voiceWay({ desktop: !!desktopShell(), recognition: !!Rec, windows: /windows/i.test(navigator.userAgent) })
  const box = useRef<HTMLDivElement>(null)
  const session = useRef<ReturnType<typeof listen> | undefined>(undefined)
  const now = useRef({ value, onText })
  now.current = { value, onText }
  const [on, setOn] = useState(false)
  const [hearing, setHearing] = useState('')
  const [note, setNote] = useState('')

  useEffect(() => () => session.current?.drop(), [])
  useEffect(() => { if (busy) session.current?.drop() }, [busy])

  const press = () => {
    if (on) return session.current?.stop()
    setNote('')
    if (way === 'windows' || !Rec) {
      const t = box.current?.querySelector('textarea')
      t?.focus()
      t?.setSelectionRange(t.value.length, t.value.length)
      const keys = () => setNote('Press Windows + H and speak. Windows types what you say into this box.')
      const start = desktopShell()?.voiceTyping
      if (!start) return keys()
      setNote('Starting the microphone...')
      return void start().then((ok) => (ok ? setNote('Speak now. Windows types what you say here. Press Speak again to stop.') : keys()), keys)
    }
    setOn(true)
    session.current = listen(Rec, {
      lang: navigator.language || 'en-US',
      onText: (said) => {
        const text = joinSpoken(now.current.value, said)
        // two results can come before the page is drawn again
        now.current.value = text
        now.current.onText(text)
      },
      onHearing: setHearing,
      onEnd: (error) => { setOn(false); setHearing(''); setNote(error ?? '') },
    })
  }

  return (
    <div className="spoken" ref={box}>
      <Textarea {...rest} value={value} onChange={(e) => onText(e.target.value)} />
      {(way !== 'none' || end) && (
        <div className="spoken-row">
          {way !== 'none' && <Button size="sm" className="ai-action" type="button" icon={on ? 'stop' : 'mic'} disabled={busy} aria-pressed={on} onClick={press}>{on ? 'Stop' : 'Speak'}</Button>}
          <span className="small muted" role="status">{on ? hearing || 'Listening. Your browser may send the sound to its own speech service.' : note}</span>
          {end}
        </div>
      )}
    </div>
  )
}
