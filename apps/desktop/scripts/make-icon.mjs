// Draws the Code Hands AI icon (a dark rounded square with a bolt). Run it to write assets/icon.png and assets/icon.ico;
// the Store package asks iconPng() for its other sizes. No dependencies.
import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const S = 4 // supersampling
// the logo's shapes on its 32 x 32 grid (apps/console/web/src/App.tsx)
const bolt = [[18, 5], [8, 18], [15, 18], [14, 27], [24, 14], [17, 14]]
const inPoly = (x, y, p) => {
  let c = false
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const [xi, yi] = p[i], [xj, yj] = p[j]
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c
  }
  return c
}
const inRound = (x, y, r) => {
  const dx = Math.max(Math.abs(x - 16) - (16 - r), 0), dy = Math.max(Math.abs(y - 16) - (16 - r), 0)
  return dx * dx + dy * dy <= r * r
}
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]) }

/** The icon as a PNG of N by N pixels. */
export function iconPng(N) {
  const rgba = Buffer.alloc(N * N * 4)
  for (let py = 0; py < N; py++) for (let px = 0; px < N; px++) {
    let bg = 0, fg = 0
    for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
      const x = ((px + (sx + 0.5) / S) / N) * 32, y = ((py + (sy + 0.5) / S) / N) * 32
      if (inRound(x, y, 8)) { bg++; if (inPoly(x, y, bolt)) fg++ }
    }
    const n = S * S, o = (py * N + px) * 4
    const a = bg / n, f = bg ? fg / bg : 0
    const ink = 26, paper = 247
    rgba[o] = rgba[o + 1] = rgba[o + 2] = Math.round(ink + (paper - ink) * f)
    rgba[o + 3] = Math.round(a * 255)
  }
  const raw = Buffer.alloc((N * 4 + 1) * N)
  for (let y = 0; y < N; y++) { raw[y * (N * 4 + 1)] = 0; rgba.copy(raw, y * (N * 4 + 1) + 1, y * N * 4, (y + 1) * N * 4) }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(N, 0); ihdr.writeUInt32BE(N, 4); ihdr[8] = 8; ihdr[9] = 6
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const png = iconPng(256)
  // an .ico may hold a PNG image: one 256 x 256 entry (width and height 0 mean 256)
  const head = Buffer.alloc(22); head.writeUInt16LE(1, 2); head.writeUInt16LE(1, 4); head[6] = 0; head[7] = 0; head.writeUInt16LE(1, 10); head.writeUInt16LE(32, 12); head.writeUInt32LE(png.length, 14); head.writeUInt32LE(22, 18)
  mkdirSync(join(here, '..', 'assets'), { recursive: true })
  writeFileSync(join(here, '..', 'assets', 'icon.png'), png)
  writeFileSync(join(here, '..', 'assets', 'icon.ico'), Buffer.concat([head, png]))
  console.log('icon written', png.length, 'bytes')
}
