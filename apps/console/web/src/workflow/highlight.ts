/**
 * Colours for the files of a workflow: TypeScript, JSON, YAML and Markdown. It reads the whole text once and gives lines
 * of plain pieces, so the page draws text and never markup. A piece it does not know stays plain; nothing is ever lost:
 * the pieces of a line joined together are the line.
 */
export type Mark = '' | 'comment' | 'string' | 'number' | 'word' | 'key' | 'title'
export interface Piece { mark: Mark; text: string }
export type Lang = 'code' | 'yaml' | 'markdown' | 'plain'

export function langOf(path: string): Lang {
  const ext = /\.([a-z]+)$/i.exec(path)?.[1].toLowerCase()
  if (ext === 'ts' || ext === 'tsx' || ext === 'js' || ext === 'mjs' || ext === 'json') return 'code'
  if (ext === 'yaml' || ext === 'yml') return 'yaml'
  return ext === 'md' ? 'markdown' : 'plain'
}

const WORDS = 'as async await break case catch class const continue default delete do else export extends false finally for from function if import in instanceof interface let new null of return satisfies static switch this throw true try type typeof undefined var void while yield'
const CODE = new RegExp(
  [
    String.raw`(?<comment>\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$))`,
    String.raw`(?<key>"(?:\\.|[^"\\\n])*"(?=\s*:))`,
    '(?<string>\'(?:\\\\.|[^\'\\\\\\n])*\'?|"(?:\\\\.|[^"\\\\\\n])*"?|`(?:\\\\[\\s\\S]|[^`\\\\])*`?)',
    // a pattern such as /['"]/ stands only where a value can start, else the slash divides
    String.raw`(?<=(?:^|[(,=:[!&|?{};]|return|=>)[ \t]*)(?<pattern>\/(?![*/ ])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*)`,
    String.raw`(?<number>\b\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?\b)`,
    `(?<word>(?<![.\\w$])(?:${WORDS.split(' ').join('|')})(?![\\w$]))`,
  ].join('|'),
  'gm',
)

function code(text: string): Piece[] {
  const out: Piece[] = []
  let at = 0
  for (const m of text.matchAll(CODE)) {
    if (m.index > at) out.push({ mark: '', text: text.slice(at, m.index) })
    const g = m.groups!
    out.push({ mark: g.comment !== undefined ? 'comment' : g.key !== undefined ? 'key' : g.number !== undefined ? 'number' : g.word !== undefined ? 'word' : 'string', text: m[0] })
    at = m.index + m[0].length
  }
  if (at < text.length) out.push({ mark: '', text: text.slice(at) })
  return out
}

/** Cuts pieces where a line ends. */
function toLines(pieces: Piece[]): Piece[][] {
  const lines: Piece[][] = [[]]
  for (const p of pieces) {
    p.text.split('\n').forEach((part, i) => {
      if (i) lines.push([])
      if (part) lines[lines.length - 1].push({ mark: p.mark, text: part })
    })
  }
  return lines
}

const indentOf = (line: string) => /^ */.exec(line)![0].length

function yamlValue(s: string): Piece[] {
  const out: Piece[] = []
  // the space before it makes a # a comment
  const m = /^(\s*(?:"(?:\\.|[^"\\])*"|'(?:''|[^'])*'|(?:(?!\s#).)*))(\s+#.*|#.*)?$/.exec(s)
  const value = m ? m[1] : s
  const lead = /^\s*/.exec(value)![0]
  const body = value.slice(lead.length)
  if (lead) out.push({ mark: '', text: lead })
  if (body) out.push({ mark: /^-?\d[\d_]*(\.\d+)?\s*$/.test(body) ? 'number' : /^(true|false|null|~)\s*$/.test(body) ? 'word' : 'string', text: body })
  if (m?.[2]) out.push({ mark: 'comment', text: m[2] })
  return out
}

function yaml(text: string): Piece[][] {
  let block = -1
  return text.split('\n').map((line) => {
    if (block >= 0) {
      if (!line.trim() || indentOf(line) > block) return line ? [{ mark: 'string' as Mark, text: line }] : []
      block = -1
    }
    if (/^\s*#/.test(line)) return [{ mark: 'comment', text: line }]
    const m = /^(\s*(?:- +)*)((?:"[^"]*"|'[^']*'|[^\s#:'"{}[\],][^:#{}[\]]*?)\s*:)(?=\s|$)(.*)$/.exec(line)
    const dash = m ? null : /^(\s*(?:- +)+)(.*)$/.exec(line)
    const rest = m ? m[3] : dash ? dash[2] : line
    // the text below belongs to it while it is further in than the key itself (`- text: |` counts from `text`)
    if (/(^|\s)[|>][+-]?\d?\s*(#.*)?$/.test(rest)) block = m ? m[1].length : indentOf(line)
    if (m) return [...(m[1] ? [{ mark: '' as Mark, text: m[1] }] : []), { mark: 'key', text: m[2] }, ...yamlValue(rest)]
    return [...(dash ? [{ mark: '' as Mark, text: dash[1] }] : []), ...yamlValue(rest)]
  })
}

function markdown(text: string): Piece[][] {
  let fence = false
  return text.split('\n').map((line) => {
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence
      return [{ mark: 'comment', text: line }]
    }
    if (!line) return []
    if (fence) return [{ mark: 'string', text: line }]
    if (/^#{1,6} /.test(line)) return [{ mark: 'title', text: line }]
    // `code` and the {{fields}} a prompt is filled with
    return line.split(/(`[^`]+`|\{\{[^}]*\}\})/).filter(Boolean).map((t) => ({ mark: /^(`|\{\{)/.test(t) && t.length > 2 ? 'key' as Mark : '' as Mark, text: t }))
  })
}

export function highlight(text: string, lang: Lang): Piece[][] {
  const clean = text.replace(/\r\n?/g, '\n').replace(/\n$/, '')
  if (lang === 'code') return toLines(code(clean))
  if (lang === 'yaml') return yaml(clean)
  if (lang === 'markdown') return markdown(clean)
  return clean.split('\n').map((l) => (l ? [{ mark: '', text: l }] : []))
}
