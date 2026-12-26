import { describe, expect, it } from 'vitest'
import { asAttachment } from '../web/src/attach.ts'

describe('a file added to the input of a try', () => {
  it('becomes an attachment with its text, typed by its name', () => {
    expect(asAttachment('po-1042.txt', 'PO-1042')).toEqual({ filename: 'po-1042.txt', contentType: 'text/plain', data: 'PO-1042' })
    expect(asAttachment('Lines.CSV', 'a,b')?.contentType).toBe('text/csv')
    expect(asAttachment('order.htm', '<p>')?.contentType).toBe('text/html')
  })
  it('is refused when its content is not text', () => {
    expect(asAttachment('order.pdf', '%PDF')).toBeUndefined()
    expect(asAttachment('order', 'x')).toBeUndefined()
  })
})
