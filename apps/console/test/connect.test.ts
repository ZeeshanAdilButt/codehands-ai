import { describe, expect, it } from 'vitest'
import { gmailArrived, startGmailConnect } from '../web/src/connect'

describe('starting the Gmail sign-in from the Connections screen', () => {
  it('asks for the address as JSON through the API client, then goes there', async () => {
    const asked: string[] = []
    const gone: string[] = []
    await startGmailConnect(async (p) => (asked.push(p), { url: 'https://accounts.example.test/o?x=1' }), (u) => void gone.push(u))
    expect(asked).toEqual(['/v1/oauth/google/email/start?format=json&redirect=%2F%23%2Fconnections'])
    expect(gone).toEqual(['https://accounts.example.test/o?x=1'])
  })

  it('goes nowhere when the server refuses, and lets the reason through', async () => {
    const gone: string[] = []
    await expect(startGmailConnect(async () => { throw new Error('sign-in with google is not set up') }, (u) => void gone.push(u))).rejects.toThrow('not set up')
    expect(gone).toEqual([])
  })

  it('knows when the sign-in finished in the other browser: the email source appeared', () => {
    expect(gmailArrived([])).toBe(false)
    expect(gmailArrived([{ name: 'slack', enabled: true }])).toBe(false)
    expect(gmailArrived([{ name: 'email', enabled: false }])).toBe(false)
    expect(gmailArrived([{ name: 'email', enabled: true }])).toBe(true)
  })
})
