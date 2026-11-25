// Every string the app could put on the lens must be drawable by the G2 font:
// a glyph it lacks is dropped silently on the device. Scans the string and
// template-literal text in src/*.ts (comments, regexes and ${...} code are skipped).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { missingGlyphs } from '@maticsh/glasses'

const SRC = new URL('../src/', import.meta.url)

/** String literals and template text parts in TS source, with escapes decoded, and their lines. */
export function literals(src: string): { text: string; line: number }[] {
  const out: { text: string; line: number }[] = []
  let i = 0
  let prev = '' // last significant char, to tell a regex from a division
  const lineAt = (at: number) => src.slice(0, at).split('\n').length
  const escape = (): string => {
    const c = src[++i]!
    i++
    const map: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', '0': '\0' }
    if (c in map) return map[c]!
    if (c === 'x') { const h = src.slice(i, i + 2); i += 2; return String.fromCharCode(parseInt(h, 16)) }
    if (c === 'u') {
      if (src[i] === '{') { const end = src.indexOf('}', i); const h = src.slice(i + 1, end); i = end + 1; return String.fromCodePoint(parseInt(h, 16)) }
      const h = src.slice(i, i + 4); i += 4; return String.fromCharCode(parseInt(h, 16))
    }
    if (c === '\n') return '' // line continuation
    return c
  }
  const quoted = (q: string) => {
    const start = i++
    let s = ''
    while (i < src.length && src[i] !== q) s += src[i] === '\\' ? escape() : src[i++]
    i++
    out.push({ text: s, line: lineAt(start) })
  }
  const template = () => {
    let start = i++
    let s = ''
    while (i < src.length && src[i] !== '`') {
      if (src[i] === '\\') s += escape()
      else if (src[i] === '$' && src[i + 1] === '{') {
        out.push({ text: s, line: lineAt(start) })
        s = ''
        i += 2
        code('}')
        i++ // the closing }
        start = i
      } else s += src[i++]
    }
    i++
    out.push({ text: s, line: lineAt(start) })
  }
  const regex = () => {
    i++
    let cls = false
    while (i < src.length) {
      const c = src[i]!
      if (c === '\\') { i += 2; continue }
      if (c === '[') cls = true
      else if (c === ']') cls = false
      else if (c === '/' && !cls) break
      i++
    }
    i++
    while (/[a-z]/i.test(src[i] ?? '')) i++
  }
  // Scan code until an unmatched `close` (for ${...}) or the end.
  function code(close?: string) {
    let depth = 0
    while (i < src.length) {
      const c = src[i]!
      const n = src[i + 1]
      if (c === '/' && n === '/') { i = src.indexOf('\n', i); if (i < 0) i = src.length; continue }
      if (c === '/' && n === '*') { i = src.indexOf('*/', i + 2) + 2; continue }
      if (/\s/.test(c)) { i++; continue }
      if (c === "'" || c === '"') { quoted(c); prev = 'a'; continue }
      if (c === '`') { template(); prev = 'a'; continue }
      if (c === '/' && (prev === '' || '(,=:[!&|?{};+-*%<>~^'.includes(prev) || /\b(return|typeof|case|in|of)$/.test(src.slice(Math.max(0, i - 8), i).trimEnd()))) {
        regex(); prev = 'a'; continue
      }
      if (c === '{') depth++
      if (c === '}') { if (close && depth === 0) return; depth-- }
      prev = c
      i++
    }
  }
  code()
  return out
}

test('the literal scanner finds strings and template text, and skips comments, regexes and code', () => {
  const found = literals("// 'no'\nconst a = 'one' + \"t\\u0077o\" /* 'no' */\nx.replace(/'no'/g, `th${'four'}ree`) / 2")
  assert.deepEqual(found.map(f => f.text), ['one', 'two', 'th', 'four', 'ree'])
})

test('every string in src/*.ts has glyphs the G2 font can draw', () => {
  const bad: string[] = []
  for (const file of readdirSync(SRC).filter(f => f.endsWith('.ts') && !f.endsWith('.d.ts'))) {
    for (const { text, line } of literals(readFileSync(new URL(file, SRC), 'utf8'))) {
      const missing = missingGlyphs(text)
      if (missing.length) bad.push(`src/${file}:${line} ${JSON.stringify(text)} lacks ${missing.map(g => JSON.stringify(g)).join(' ')}`)
    }
  }
  assert.deepEqual(bad, [])
})

test('the scan reaches the lens strings, and would catch a glyph the font lacks', () => {
  const ui = literals(readFileSync(new URL('ui.ts', SRC), 'utf8')).map(f => f.text)
  for (const s of ['undo', 'hold to ask more', 'thinking…', '▌']) assert.ok(ui.includes(s), s)
  assert.deepEqual(missingGlyphs(literals("put('hint', '✓ done')")[1]!.text), ['✓'])
})
