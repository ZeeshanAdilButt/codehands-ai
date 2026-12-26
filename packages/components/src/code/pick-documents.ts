import { z } from 'zod'
import { exit } from '@ap/core'
import { defineComponent } from '../define.ts'
import { AttachmentRef } from '../schemas.ts'

/** What mail programs attach by themselves: signatures, meeting invitations, business cards. */
const NOT_A_DOCUMENT = /^(application\/(pkcs7|x-pkcs7|pgp)|text\/(calendar|vcard|x-vcard))/i
/**
 * A quantity next to something shaped like a product code: "4 boxes of NW-FIX-M10", "12 x AB-100".
 * It is read on the text of an email that anyone can send, in the process of the worker, so it must take time in proportion to the
 * length of the text. Two things kept it from that: a number was tried from every place inside a run such as "1,1,1,1" (now it starts
 * at its first digit and holds one "," or "." between digits, so "Qty.10" still starts at the 1), and two `\s*` with a word that may be missing between them
 * could share a long run of spaces in many ways (the spaces after the word are part of the word).
 */
const ORDER_LINE = String.raw`(?<!\d[.,]?)\b\d(?:[.,]?\d)*[.,]*\s*(?:(?:x|pcs|pieces|box(?:es)?|rolls?|m|metres?|meters?)\s*)?(?:of\s+)?[A-Z]{2,}(?:-[A-Z0-9]+)+\b`

/**
 * Lists the documents of an email, so an order that was typed into the email is read like one that was attached. With
 * attachments the email text is not a document of its own: it would be read as the same order a second time.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/pick-documents',
  description: 'The documents of an email: its attachments, or the email text itself when it holds order lines and nothing is attached. With no document at all it leaves through `none`.',
  config: z.object({
    /** What an order line in the text of an email looks like, as a regular expression. */
    line: z.string().default(ORDER_LINE).refine((s) => { try { return !!new RegExp(s) } catch { return false } }, 'is not a regular expression that can be read'),
  }),
  ports: ['default', 'none'],
  input: z.object({ attachments: z.array(AttachmentRef).default([]), body: z.string().default('') }),
  output: z.object({
    documents: z.array(z.object({ filename: z.string(), contentType: z.string(), ref: z.string().optional(), text: z.string().optional() })),
    /** Why there is none, for the person who gets the email instead. */
    why: z.string().optional(),
  }),
  async run({ input, config }) {
    const files = input.attachments.filter((a) => !NOT_A_DOCUMENT.test(a.contentType))
    if (files.length) return exit('default', { documents: files })
    if (new RegExp(config.line, 'i').test(input.body)) return exit('default', { documents: [{ filename: 'the email itself', contentType: 'text/plain', text: input.body }] })
    return exit('none', { documents: [], why: 'Nothing is attached, and the email itself names no quantity and product' })
  },
})
