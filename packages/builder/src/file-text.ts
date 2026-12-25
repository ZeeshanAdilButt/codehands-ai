import { readFileSync, writeFileSync } from 'node:fs'

/**
 * The files of a client folder are carried as text. A sheet or a PDF among a blueprint's samples is not text: read as
 * such and written back it is broken. Those are carried as base64, and only these two functions know it.
 */
const BINARY = /\.(xlsx|docx|pdf|png|jpe?g|zip)$/i

export const readFileText = (file: string): string => readFileSync(file, BINARY.test(file) ? 'base64' : 'utf8')
export const writeFileText = (file: string, content: string): void => writeFileSync(file, content, BINARY.test(file) ? 'base64' : 'utf8')
