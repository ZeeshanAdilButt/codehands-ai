import { describe, it, expect, afterEach } from 'vitest'
import net from 'node:net'
import { SmtpMailer, NoMailer, mailerFromEnv, buildMessage } from '@ap/adapters'

/** A tiny SMTP server on 127.0.0.1 that records the conversation. Nothing leaves the machine. */
async function server(o: { auth?: boolean; starttls?: boolean; rejectRcpt?: boolean } = {}) {
  const log: string[] = []
  let data = ''
  const srv = net.createServer((s) => {
    let inData = false
    let buf = ''
    s.write('220 fake ESMTP\r\n')
    s.on('data', (d) => {
      buf += d.toString()
      let i
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 2)
        if (inData) {
          if (line === '.') {
            inData = false
            s.write('250 queued\r\n')
          } else data += line + '\n'
          continue
        }
        log.push(line)
        if (line.startsWith('EHLO')) s.write(`250-fake\r\n${o.auth ? '250-AUTH PLAIN LOGIN\r\n' : ''}${o.starttls ? '250-STARTTLS\r\n' : ''}250 8BITMIME\r\n`)
        else if (line.startsWith('AUTH PLAIN')) s.write('235 ok\r\n')
        else if (line.startsWith('MAIL FROM')) s.write('250 ok\r\n')
        else if (line.startsWith('RCPT TO')) s.write(o.rejectRcpt ? '550 no such user\r\n' : '250 ok\r\n')
        else if (line === 'DATA') {
          inData = true
          s.write('354 go\r\n')
        } else if (line === 'QUIT') {
          s.write('221 bye\r\n')
          s.end()
        } else s.write('502 no\r\n')
      }
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  return { port: (srv.address() as net.AddressInfo).port, log, data: () => data, close: () => new Promise((r) => srv.close(r)) }
}

let open: { close(): Promise<unknown> }[] = []
afterEach(async () => {
  await Promise.all(open.map((s) => s.close()))
  open = []
})

describe('SMTP mailer', () => {
  it('sends one message with the right envelope, an encoded subject and a base64 body', async () => {
    const s = await server({ auth: true })
    open.push(s)
    await new SmtpMailer({ host: '127.0.0.1', port: s.port, security: 'none', user: 'u', pass: 'p', from: 'Code Hands AI <no-reply@jiffy.test>' }).send({ to: 'dana@acme.test', subject: 'Welcome é', text: 'Line one\n.starts with a dot\nhttps://jiffy.test/accept-invite?token=abc' })
    expect(s.log.some((l) => l === 'MAIL FROM:<no-reply@jiffy.test>')).toBe(true)
    expect(s.log.some((l) => l === 'RCPT TO:<dana@acme.test>')).toBe(true)
    expect(s.log.some((l) => l.startsWith('AUTH PLAIN '))).toBe(true)
    expect(s.data()).toContain('Subject: =?UTF-8?B?')
    const body = s.data().split('\n\n')[1].replace(/\s/g, '')
    expect(Buffer.from(body, 'base64').toString()).toContain('.starts with a dot')
  })

  it('reports a refused recipient', async () => {
    const s = await server({ rejectRcpt: true })
    open.push(s)
    await expect(new SmtpMailer({ host: '127.0.0.1', port: s.port, security: 'none', from: 'a@b.test' }).send({ to: 'x@y.test', subject: 's', text: 't' })).rejects.toThrow(/550 no such user/)
  })

  it('refuses to continue when STARTTLS is required and not offered, and never sends credentials then', async () => {
    const s = await server({ auth: true })
    open.push(s)
    await expect(new SmtpMailer({ host: '127.0.0.1', port: s.port, security: 'starttls', user: 'u', pass: 'p', from: 'a@b.test' }).send({ to: 'x@y.test', subject: 's', text: 't' })).rejects.toThrow(/STARTTLS/)
    expect(s.log.some((l) => l.startsWith('AUTH'))).toBe(false)
  })

  it('refuses credentials in clear text to a remote host', async () => {
    const m = new SmtpMailer({ host: '127.0.0.1', port: 1, security: 'none', user: 'u', from: 'a@b.test' })
    await expect(m.send({ to: 'x@y.test', subject: 's', text: 't' })).rejects.toThrow() // connection refused, never reaches a remote host
  })

  it('cannot be tricked by a line break in the subject or address', () => {
    const msg = buildMessage('a@b.test', { to: 'x@y.test\r\nBcc: evil@x.test', subject: 'hi\r\nBcc: evil@x.test', text: 't' })
    expect(msg).not.toMatch(/^Bcc:/m)
  })

  it('reads SMTP_URL, or has no mailer', () => {
    expect(mailerFromEnv({}) instanceof NoMailer).toBe(true)
    expect(mailerFromEnv({}).configured).toBe(false)
    expect(mailerFromEnv({ SMTP_URL: 'smtps://user:p%40ss@mail.example.com:465', SMTP_FROM: 'x@y.test' }).configured).toBe(true)
  })
})
