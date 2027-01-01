import { bytes, text } from 'virtual:repo-files'
import { Buffer } from '../node/buffer.ts'
import { load, REPO } from '../node/fs.ts'

/** Puts the shipped files in place. The samples read theirs while they are being loaded, so this comes before any of the server. */
load(Object.entries(text).map(([f, s]) => [`${REPO}/${f}`, Buffer.from(s, 'utf8')]))
load(Object.entries(bytes).map(([f, s]) => [`${REPO}/${f}`, Buffer.from(s, 'base64')]))
