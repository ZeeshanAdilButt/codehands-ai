// Draws the Code Hands AI icon (a yellow rounded square with the elephant). Run it to write icon.png, icon.ico and tray.png in assets;
// the Store package asks iconPng() for its other sizes. No dependencies.
import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const S = 8 // supersampling
// the logo's shapes on its 256 x 256 grid, the same as site/public/icon.svg
const TILE = [255, 228, 92], MARK = [11, 11, 12]
const near = (x, y, cx, cy, r) => (x - cx) ** 2 + (y - cy) ** 2 <= r * r
const inTile = (x, y, r) => near(Math.max(Math.abs(x - 128) - (128 - r), 0), Math.max(Math.abs(y - 128) - (128 - r), 0), 0, 0, r)
const inElephant = (x, y) => {
  if (x < 34 || x > 222 || y < 48) return false
  if (y < 131 && !near(x, y, Math.min(Math.max(x, 117), 139), 131, 83)) return false // the round back
  if (x <= 152 && y >= 80 && near(x, y, 152, 80, 56)) return false // the ear
  if (x > 75 && x < 115 && (y > 184 || near(x, y, 95, 184, 20))) return false // between the legs
  if (x > 156 && x < 182 && (y > 163 || near(x, y, 169, 163, 13))) return false // between the leg and the trunk
  return x >= 182 ? y <= 187 || near(x, y, 202, 187, 20) : y <= 207
}
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]) }

/** The icon as a PNG of N by N pixels. At small sizes the elephant fills more of the square, so it stays readable. */
export function iconPng(N) {
  const size = N <= 32 ? 1.1 : 0.86
  const rgba = Buffer.alloc(N * N * 4)
  for (let py = 0; py < N; py++) for (let px = 0; px < N; px++) {
    let bg = 0, fg = 0
    for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
      const x = ((px + (sx + 0.5) / S) / N) * 256, y = ((py + (sy + 0.5) / S) / N) * 256
      if (inTile(x, y, 56)) { bg++; if (inElephant((x - 128) / size + 128, (y - 128) / size + 127.5)) fg++ }
    }
    const o = (py * N + px) * 4, f = bg ? fg / bg : 0
    for (let c = 0; c < 3; c++) rgba[o + c] = Math.round(TILE[c] + (MARK[c] - TILE[c]) * f)
    rgba[o + 3] = Math.round((bg / (S * S)) * 255)
  }
  const raw = Buffer.alloc((N * 4 + 1) * N)
  for (let y = 0; y < N; y++) { raw[y * (N * 4 + 1)] = 0; rgba.copy(raw, y * (N * 4 + 1) + 1, y * N * 4, (y + 1) * N * 4) }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(N, 0); ihdr.writeUInt32BE(N, 4); ihdr[8] = 8; ihdr[9] = 6
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  // an .ico may hold PNG images: one entry for each size (width and height 0 mean 256)
  const sizes = [16, 24, 32, 48, 64, 128, 256], pngs = sizes.map(iconPng), png = pngs.at(-1)
  const head = Buffer.alloc(6 + 16 * sizes.length)
  head.writeUInt16LE(1, 2); head.writeUInt16LE(sizes.length, 4)
  let at = head.length
  sizes.forEach((n, i) => {
    const o = 6 + 16 * i
    head[o] = head[o + 1] = n % 256
    head.writeUInt16LE(1, o + 4); head.writeUInt16LE(32, o + 6); head.writeUInt32LE(pngs[i].length, o + 8); head.writeUInt32LE(at, o + 12)
    at += pngs[i].length
  })
  mkdirSync(join(here, '..', 'assets'), { recursive: true })
  writeFileSync(join(here, '..', 'assets', 'icon.png'), png)
  writeFileSync(join(here, '..', 'assets', 'tray.png'), iconPng(32))
  writeFileSync(join(here, '..', 'assets', 'icon.ico'), Buffer.concat([head, ...pngs]))
  console.log('icon written', png.length, 'bytes')
}
