import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import http from 'node:http'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.data': 'application/octet-stream' }
export const dist = fileURLToPath(new URL('../dist', import.meta.url))

/** The rules of dist/_headers as Cloudflare and Netlify read them: a path, then its headers, each on a line that starts with spaces. */
function headerRules(dist) {
  const rules = []
  for (const line of readFileSync(join(dist, '_headers'), 'utf8').split('\n')) {
    if (line.startsWith('/')) rules.push({ parts: line.trim().split('*'), headers: [] })
    else if (line.trim()) rules.at(-1).headers.push(line.trim().split(/: (.*)/).slice(0, 2))
  }
  return rules
}

/** A plain file server for the built folder, on this computer only. `headers: false` is a host that knows nothing about _headers. */
export async function serve({ port = 0, headers = true, directory = dist } = {}) {
  const rules = headers ? headerRules(directory) : []
  const srv = http.createServer((req, res) => {
    const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replaceAll('\\', '/')
    const file = join(directory, path === '/' ? 'index.html' : path)
    if (!file.startsWith(directory) || !existsSync(file) || !statSync(file).isFile()) return res.writeHead(404).end('Not found')
    res.setHeader('content-type', TYPES[extname(file)] ?? 'application/octet-stream')
    for (const { parts: [start, end], headers } of rules) {
      const fits = end === undefined ? path === start : path.startsWith(start) && path.endsWith(end)
      if (fits) for (const [k, v] of headers) res.setHeader(k, v)
    }
    createReadStream(file).pipe(res)
  })
  await new Promise((ok) => srv.listen(port, '127.0.0.1', ok))
  return { url: `http://127.0.0.1:${srv.address().port}/`, close: () => new Promise((ok) => (srv.closeAllConnections(), srv.close(ok))) }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log((await serve({ port: Number(process.argv[2] ?? 8790) })).url)
