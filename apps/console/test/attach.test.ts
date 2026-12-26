import { describe, expect, it } from 'vitest'
import { asAttachment } from '../web/src/attach.ts'

const bytes = (s: string) => new TextEncoder().encode(s)

describe('a file added to the input of a try', () => {
  it('becomes an attachment with its text, typed by its name', () => {
    expect(asAttachment('po-1042.txt', bytes('PO-1042'))).toEqual({ filename: 'po-1042.txt', contentType: 'text/plain', data: 'PO-1042' })
    expect(asAttachment('Lines.CSV', bytes('a,b'))?.contentType).toBe('text/csv')
    expect(asAttachment('order.htm', bytes('<p>'))?.contentType).toBe('text/html')
  })
  it('keeps every byte of a file that is not text', () => {
    const all = Uint8Array.from({ length: 70_000 }, (_, i) => i % 256)
    const a = asAttachment('order.PDF', all)!
    expect(a).toMatchObject({ filename: 'order.PDF', contentType: 'application/pdf', encoding: 'base64' })
    expect(Buffer.from(a.data, 'base64').equals(Buffer.from(all))).toBe(true)
  })
  it('is refused when no workflow can read it', () => {
    expect(asAttachment('order.exe', bytes('x'))).toBeUndefined()
    expect(asAttachment('order', bytes('x'))).toBeUndefined()
  })
})
