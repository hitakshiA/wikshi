import { z } from 'zod'
import { structured } from './llm.ts'
import { searchFiles, fileText } from '../google/drive.ts'
import { readSheet } from '../google/workspace.ts'
import { callNotion } from '../notion/mcp.ts'
import { notionConnected } from '../notion/notion.ts'
import { log } from '../log.ts'
import { progress } from './progress.ts'

// Answers from your own files. When an email asks for something the thread itself doesn't
// say ("what's our runway?", "where is the Northwind deal?"), the facts live in the user's
// Sheets, Docs and Notion. This finds the few files that answer it, reads them, and hands
// the drafter their text with the file names, so a reply can carry the real figures and the
// lens can say where each one came from. Nothing is guessed: no files, no figures.

export interface Grounding {
  /** the files' text, tagged by name and app, for the drafter */
  text: string
  sources: { name: string; app: 'Sheets' | 'Docs' | 'Drive' | 'Notion'; id: string; link?: string }[]
  /** a sheet worth sharing (view-only) with the person who asked for its numbers */
  share?: { id: string; name: string; link: string }
}

const Need = z.object({
  needs: z.boolean().describe('true only if answering well needs facts from the user\'s own files that the thread does not contain (figures, status of a deal or project, dates, plans)'),
  drive: z.array(z.string()).describe('≤ 2 short Drive searches, words likely in a file name or its text, e.g. "finance runway", "board deck"'),
  notion: z.array(z.string()).describe('≤ 2 short Notion searches, 1-3 distinctive words, e.g. "Northwind"'),
  numbers: z.boolean().describe('they asked for figures (money, runway, metrics) that a spreadsheet would hold'),
})

const SHEET = 'application/vnd.google-apps.spreadsheet'

export async function lookupFacts(userId: string, ask: string, thread: string): Promise<Grounding | null> {
  const need = await structured({
    userId, model: 'fast', effort: 'low', maxTokens: 400,
    system: 'You decide whether an email reply needs facts from the user\'s own files, and what to search for. Most replies don\'t. needs=true ONLY when the sender asks a question whose answer is a fact about the user\'s business that would be written down somewhere: a figure (money, runway, revenue, a metric), the status of a named deal or project, a date in a plan. needs=false when they ask the user to decide, approve, sign off, confirm, choose, give a number only the user can decide (a headcount), schedule, or say thanks; and when the thread already answers it.',
    input: `What they ask: ${ask}\n\n<thread>\n${thread.slice(-3000)}\n</thread>`,
    schema: Need,
  }).catch(() => null)
  if (!need?.needs) return null

  const sources: Grounding['sources'] = []
  const parts: string[] = []
  let share: Grounding['share']

  // Drive: the best sheet or doc per search
  const seen = new Set<string>()
  for (const q of need.drive.slice(0, 2)) {
    const files = await searchFiles(userId, q, 4).catch(() => [])
    const f = files.find(x => !seen.has(x.id) && (x.mimeType === SHEET || x.mimeType.includes('document') || x.mimeType.startsWith('text/')))
    if (!f) continue
    seen.add(f.id)
    const isSheet = f.mimeType === SHEET
    progress(userId, `reading ${f.name.slice(0, 30)} · ${isSheet ? 'Sheets' : 'Docs'}`)
    const body = await (isSheet ? readSheet(userId, f.id) : fileText(userId, f.id, 3000)).catch(() => '')
    if (!body) continue
    const app = isSheet ? 'Sheets' as const : 'Docs' as const
    sources.push({ name: f.name, app, id: f.id, link: f.link })
    parts.push(`<file name="${f.name}" app="${app}">\n${String(body).slice(0, 3500)}\n</file>`)
    if (isSheet && need.numbers && !share && f.link) share = { id: f.id, name: f.name, link: f.link }
  }

  // Notion: the best page per search
  if (need.notion.length && (await notionConnected(userId).catch(() => false))) {
    for (const q of need.notion.slice(0, 2)) {
      try {
        const res = JSON.parse(await callNotion(userId, 'notion-search', { query: q, page_size: 3 })) as { results?: { id?: string; title?: string; url?: string }[] }
        const hit = (res.results ?? []).find(r => r.id && !seen.has(r.id))
        if (!hit?.id) continue
        seen.add(hit.id)
        progress(userId, `reading ${(hit.title ?? 'a page').slice(0, 30)} · Notion`)
        const page = await callNotion(userId, 'notion-fetch', { id: hit.url ?? hit.id })
        sources.push({ name: hit.title ?? 'Notion page', app: 'Notion', id: hit.id, ...(hit.url ? { link: hit.url } : {}) })
        parts.push(`<file name="${hit.title ?? 'Notion page'}" app="Notion">\n${page.slice(0, 3500)}\n</file>`)
      } catch (err) { log.debug({ err: String(err) }, 'notion lookup failed') }
    }
  }
  if (!parts.length) return null
  log.info({ userId, files: sources.map(s => `${s.app}:${s.name}`) }, 'reply grounded in the user\'s files')
  return { text: parts.join('\n'), sources, ...(share ? { share } : {}) }
}

/** "from Finance plan (Sheets) · Northwind deal (Notion)": shown on the card. */
export const sourcesLine = (g: Grounding, used?: string[]) => {
  const keep = used?.length ? g.sources.filter(s => used.some(u => u.toLowerCase().includes(s.name.toLowerCase().slice(0, 12)) || s.name.toLowerCase().includes(u.toLowerCase().slice(0, 12)))) : []
  return keep.length ? `from ${keep.map(s => `${s.name.slice(0, 22)} (${s.app})`).join(' · ')}` : ''
}
