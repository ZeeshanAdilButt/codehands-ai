import net from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { openImapSession } from '@ap/connectors'

/** A small IMAP server that says what the real client needs to open a mailbox, and lets a test break the connection. */
async function server(o: { selectFails?: boolean } = {}) {
  const sockets: net.Socket[] = []
  const closed: Promise<void>[] = []
  const srv = net.createServer((s) => {
    sockets.push(s)
    closed.push(new Promise((r) => s.once('close', () => r())))
    s.on('error', () => {})
    s.write('* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN] ready\r\n')
    let buf = ''
    let authTag = ''
    s.on('data', (d) => {
      buf += d.toString()
      let i: number
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 2)
        const [tag, cmd = ''] = line.split(' ')
        if (authTag) { s.write(`${authTag} OK [CAPABILITY IMAP4rev1] ok\r\n`); authTag = ''; continue }
        const c = cmd.toUpperCase()
        if (c === 'AUTHENTICATE') { authTag = tag; s.write('+ \r\n') }
        else if (c === 'SELECT') s.write(o.selectFails ? `${tag} NO no such mailbox\r\n` : `* 3 EXISTS\r\n* OK [UIDVALIDITY 7] ok\r\n* OK [UIDNEXT 4] ok\r\n${tag} OK [READ-WRITE] done\r\n`)
        else if (c === 'ID') s.write(`* ID NIL\r\n${tag} OK\r\n`)
        else s.write(`${tag} OK\r\n`)
      }
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as net.AddressInfo).port
  return { port, sockets, closed, stop: () => { for (const s of sockets) s.destroy(); srv.close() } }
}

let stop: (() => void) | undefined
afterEach(() => stop?.())
const settings = (port: number) => ({ host: '127.0.0.1', port, secure: false, user: 'u', password: 'p' })

describe('a real IMAP session', () => {
  it('reads the mailbox it opened', async () => {
    const s = await server()
    stop = s.stop
    const session = await openImapSession(settings(s.port))
    expect(await session.uidValidity()).toBe('7')
    await session.close()
  })

  it('stays alive and reports an error when the connection is reset while it is open', async () => {
    const s = await server()
    stop = s.stop
    const session = await openImapSession(settings(s.port))
    s.sockets[0].resetAndDestroy()
    // without a listener for the connection error, this reset is an uncaught exception that ends the process
    await expect(session.fetchAfter(0, 10)).rejects.toThrow()
    await expect(session.close()).resolves.toBeUndefined()
  })

  it('does not leave the connection open when the mailbox cannot be opened', async () => {
    const s = await server({ selectFails: true })
    stop = s.stop
    await expect(openImapSession(settings(s.port))).rejects.toThrow()
    // the server sees the socket close; before, it stayed open until the process ended
    await Promise.race([Promise.all(s.closed), new Promise((_, no) => setTimeout(() => no(new Error('the connection is still open')), 3000))])
  })
})
