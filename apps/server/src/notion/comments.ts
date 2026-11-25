import { z } from 'zod'
import type { Card, PlanStep } from '@wikshi/shared'
import { sql } from '../db.ts'
import { callNotion, notionBusiness, notionResting } from './mcp.ts'
import { notionConnected } from './notion.ts'
import { getSettings } from '../settings.ts'
import { structured } from '../agent/llm.ts'
import { upsertCard } from '../cards.ts'
import { log } from '../log.ts'

// Notion comments that need the user (N1): open discussions on pages they work
// in, where the last word isn't theirs. Each becomes a card: reply, reply and
// resolve, a 👍 to say "seen" (N14), or a task.

export interface Discussion { id: string; pageId: string; pageTitle: string; pageUrl: string; quoted: string; lastCommentId: string; author: string; text: string; at: string; resolved: boolean; mine: boolean }

/** Parses notion-get-comments output into discussions. */
export function parseDiscussions(raw: string, page: { id: string; title: string; url: string }): Discussion[] {
  let text = raw
  try { text = (JSON.parse(raw) as { text?: string }).text ?? raw } catch { /* */ }
  const out: Discussion[] = []
  const attr = (s: string, k: string) => s.match(new RegExp(`${k}="([^"]*)"`))?.[1] ?? ''
  const dec = (s: string) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
  for (const d of text.matchAll(/<discussion ([^>]*)>([\s\S]*?)<\/discussion>/g)) {
    const comments = [...d[2]!.matchAll(/<comment ([^>]*)>([\s\S]*?)<\/comment>/g)]
    const last = comments.at(-1)
    if (!last) continue
    const who = attr(last[1]!, 'user-url').split('/').pop() ?? ''
    out.push({
      id: attr(d[1]!, 'id'), pageId: page.id, pageTitle: page.title, pageUrl: page.url, quoted: dec(attr(d[1]!, 'text-context')),
      lastCommentId: attr(last[1]!, 'id'), author: who.includes('@') ? who.split('@')[0]! : 'someone', text: dec(last[2]!.replace(/<[^>]+>/g, '').trim()),
      at: attr(last[1]!, 'datetime'), resolved: attr(d[1]!, 'resolved') === 'true', mine: attr(last[1]!, 'by-you') === 'true',
    })
  }
  return out
}

const lastScan = new Map<string, number>()

/** Open discussions (last word not the user's) on recently active pages. */
export async function openNotionComments(userId: string, limit = 15): Promise<Discussion[]> {
  const recent = JSON.parse(await callNotion(userId, 'notion-list-recent-pages', { limit })) as { results?: { type: string; url: string; title: string }[] }
  const out: Discussion[] = []
  for (const p of (recent.results ?? []).filter(r => r.type === 'page')) {
    const id = p.url.match(/([0-9a-f]{32})/)?.[1]
    if (!id) continue
    const raw = await callNotion(userId, 'notion-get-comments', { page_id: id }).catch(() => '')
    out.push(...parseDiscussions(raw, { id, title: p.title, url: p.url }).filter(d => !d.resolved && !d.mine))
  }
  return out
}

const Reply = z.object({
  reply: z.string().describe('a short reply in the user\'s voice, ≤ 40 words; if it needs a decision or facts the user hasn\'t given, a holding reply ("Looking into it, back to you today")'),
  alternative: z.string().describe('a different useful reply (e.g. the definite answer, or a decline)'),
  altLabel: z.string().describe('2-3 word label for the alternative'),
  task: z.string().describe('the action this asks of the user, as a short imperative task title'),
})

/** Worker: cards for Notion comments that need the user (every 10 minutes at most). */
export async function prepareNotionCommentCards(userId: string) {
  // the first scan waits a full interval after the server starts (restarts must not burn Notion's allowance)
  if (!lastScan.has(userId)) { lastScan.set(userId, Date.now()); return }
  if ((lastScan.get(userId) ?? 0) > Date.now() - 30 * 60_000 || notionResting(userId)) return
  lastScan.set(userId, Date.now())
  if (!(await getSettings(userId)).notionComments || !(await notionConnected(userId))) return
  const business = await notionBusiness(userId) // resolve and 👍 need Notion Business
  const open = await openNotionComments(userId, 8).catch(err => { log.warn({ err: String(err) }, 'notion comments scan failed'); return [] })
  for (const d of open.slice(0, 5)) {
    const key = `ncomment:${d.id}:${d.lastCommentId}`
    const [have] = await sql`select 1 from cards where user_id = ${userId} and dedupe_key = ${key}`
    if (have) continue
    const r = await structured({ userId, model: 'fast', effort: 'low', system: 'You draft replies to comments in a Notion page, for the page owner.',
      input: `Page: ${d.pageTitle}\nQuoted text: "${d.quoted}"\n${d.author} commented: ${d.text}`, schema: Reply, maxTokens: 800 })
    const reply = (text: string, resolve: boolean): PlanStep[] => [{ kind: 'notion.comment', pageId: d.pageId, discussionId: d.id, text }, ...(resolve ? [{ kind: 'notion.resolve' as const, discussionId: d.id }] : [])]
    const card: Omit<Card, 'id' | 'createdAt'> = {
      type: 'comment', priority: 58, risk: 'low', privacyLine: `${d.author} commented · reply`, title: `notion · ${d.pageTitle.toLowerCase().slice(0, 22)} · ${d.author}`,
      quote: `"${d.text.slice(0, 120)}"${d.quoted ? ` on "${d.quoted.slice(0, 40)}"` : ''}`, draft: r.reply, readback: `reply in Notion · ${d.pageTitle}`,
      primary: { id: 'reply', label: 'reply' }, variants: [],
      voiceEditable: true, confidence: 0.6, sources: [{ kind: 'notion', id: d.pageUrl, title: d.pageTitle }],
    }
    const alts = [
      ...(business ? [{ label: 'reply + resolve', text: r.reply, plan: reply(r.reply, true), primaryLabel: 'reply + resolve' }] : []),
      { label: r.altLabel, text: r.alternative, plan: reply(r.alternative, false) },
      ...(business ? [{ label: '👍 seen', text: `👍 on ${d.author}'s comment, no reply`, plan: [{ kind: 'notion.react', commentId: d.lastCommentId, emoji: '👍' }] as PlanStep[], primaryLabel: '👍', readback: 'a 👍 on the comment' }] : []),
      { label: 'task', text: r.task, plan: [{ kind: 'notion.createTask', title: r.task, relationUrl: d.pageUrl }] as PlanStep[], primaryLabel: 'file task', readback: 'to your task list' },
    ]
    card.variants = alts.map((a, i) => ({ id: `alt${i}`, label: a.label }))
    await upsertCard(userId, key, card, reply(r.reply, false), { alternatives: alts })
  }
}

/** Reads back whether my reply is the last word in the discussion (verify). */
export async function discussionHasMyReply(userId: string, pageId: string, discussionId: string, text: string) {
  const raw = await callNotion(userId, 'notion-get-comments', { page_id: pageId, include_resolved: true })
  const d = parseDiscussions(raw, { id: pageId, title: '', url: '' }).find(x => x.id === discussionId)
  return !!d && d.mine && d.text.replace(/\s+/g, ' ').includes(text.replace(/\s+/g, ' ').slice(0, 60))
}
export async function discussionResolved(userId: string, pageId: string | undefined, discussionId: string) {
  const page = pageId ?? discussionId.replace('discussion://', '').split('/')[0]!
  const raw = await callNotion(userId, 'notion-get-comments', { page_id: page, include_resolved: true })
  return parseDiscussions(raw, { id: page, title: '', url: '' }).find(x => x.id === discussionId)?.resolved === true
}
