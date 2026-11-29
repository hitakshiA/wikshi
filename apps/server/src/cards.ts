import { AsyncLocalStorage } from 'node:async_hooks'
import type { Card, HomeView, PlanStep } from '@wikshi/shared'
import { sql } from './db.ts'
import { getSettings } from './settings.ts'
import { sendToUser, onClientMessage, onDeviceReady, send, connectionsOf, allConnections, type Conn } from './ws/hub.ts'
import { executePlan } from './execute.ts'
import { learnFromEdit, learnFromChoice } from './agent/learn.ts'
import { log } from './log.ts'
import { isLive } from './agent/origin.ts'
import { summaries, PERIOD } from './agent/homeSummary.ts'
import { sentTo, originalText } from './google/gmail.ts'
import { nextMeetingHero } from './agent/calendarCards.ts'
import { fmtSlot } from './google/calendar.ts'

interface Alt { label: string; text: string; plan?: PlanStep[]; quote?: string; readback?: string; primaryLabel?: string; guard?: string }

interface Row {
  id: string
  userId: string
  type: string
  status: string
  priority: number
  payload: Card & { extra?: { alternatives?: Alt[]; at?: string } }
  plan: PlanStep[]
  createdAt: Date
  dedupeKey?: string | null
}

// ---- one card per spoken request -------------------------------------------------------------
// Everything Wikshi prepares while answering one request ("email Raj the deck, hold Thursday and add
// a task") is held back and becomes ONE card when the turn ends: one look, one tap, steps run in order.
// Display cards (briefs, packs, reminders) are made directly: they aren't actions and callers need their id.
type Staged = { userId: string; dedupeKey: string; card: Omit<Card, 'id' | 'createdAt'>; plan: PlanStep[]; extra: Record<string, unknown> & { auto?: boolean } }
const turnStage = new AsyncLocalStorage<Staged[]>()
const DISPLAY = /^(brief|morning|eod|pack|reminder|catchup|screener|bundle):/
/** Runs fn with card staging on; returns what it staged (call flushStaged with it when the turn ends). */
export async function stagedTurn<T>(fn: () => Promise<T>): Promise<{ out: T; staged: Staged[] }> {
  const staged: Staged[] = []
  const out = await turnStage.run(staged, fn)
  return { out, staged }
}
/** "Send it" in the same breath: write what this turn has staged so far now, so it can be approved. */
export async function flushStageNow(): Promise<string | undefined> {
  const st = turnStage.getStore()
  if (!st?.length) return undefined
  const items = st.splice(0)
  const id = await turnStage.exit(() => flushStaged(items))
  return id && !String(id).startsWith('staged:') ? String(id) : undefined
}

/** Writes what a turn staged: one card as it was made, several merged into one card that does them all. */
export async function flushStaged(staged: Staged[], joinTo?: string) {
  if (!staged.length) return undefined
  // added to a card that is still waiting: that card's steps first, then the new ones, as one card
  if (joinTo) {
    const [prev] = await sql<{ userId: string; status: string; dedupeKey: string; payload: Row['payload']; plan: PlanStep[] }[]>`
      select user_id, status, dedupe_key, payload, plan from cards where id = ${joinTo}`
    if (prev && ['ready', 'shown'].includes(prev.status)) {
      await sql`update cards set status = 'dismissed' where id = ${joinTo}`
      const { id: _i, createdAt: _c, extra: _e, ...card } = prev.payload as Row['payload'] & { id?: string; createdAt?: string }
      const was: Staged = { userId: prev.userId, dedupeKey: prev.dedupeKey, card: card as Staged['card'], plan: prev.plan, extra: {} }
      // a card that already merged several steps contributes them one line each
      const parts: Staged[] = prev.payload.type === 'cross_app' && prev.plan.length > 1
        ? prev.plan.map((st, i) => ({ ...was, dedupeKey: `${prev.dedupeKey}#${i}`, card: { ...was.card, privacyLine: (prev.payload.draft ?? '').split('\n')[i]?.replace(/^\d+\. [^·]+ · /, '') ?? was.card.title }, plan: [st] }))
        : [was]
      staged = [...parts, ...staged.map(s => ({ ...s, extra: { ...s.extra, auto: false } }))]
    }
  }
  // only things the user asked for that need no confirmation (a reminder, a task, a follow-up): just do them
  if (staged.every(s => s.extra.auto)) {
    for (const s of staged) {
      const { auto: _a, ...extra } = s.extra
      const id = await upsertCard(s.userId, s.dedupeKey, s.card, s.plan, extra)
      if (id && !id.startsWith('staged:')) {
        await executePlan(s.userId, id, s.plan).catch(err => log.warn({ err: String(err) }, 'auto step failed'))
        // done already: there's no card for the lens to open
        if (lastTouched.get(s.userId)?.id === id) lastTouched.delete(s.userId)
      }
    }
    return undefined
  }
  if (staged.length === 1) { const s = staged[0]!; return upsertCard(s.userId, s.dedupeKey, s.card, s.plan, s.extra) }
  const userId = staged[0]!.userId
  // the email goes first, so a follow-up in the same request follows that email
  const ordered = [...staged.filter(s => s.plan.some(p => p.kind === 'gmail.send')), ...staged.filter(s => !s.plan.some(p => p.kind === 'gmail.send'))]
  staged = ordered
  const plan = staged.flatMap(s => s.plan)
  const people = [...new Set(staged.flatMap(s => (s.card.readback ?? '').match(/[\w.+-]+@[\w.-]+/g) ?? []))]
  const risk = staged.some(s => s.card.risk === 'high') ? 'high' : staged.some(s => s.card.risk === 'med') ? 'med' : 'low'
  const lines = staged.map(s => `${appOfStep(s.plan[0]!)} · ${(s.card.privacyLine || s.card.title).replace(/ · (confirm|send)$/i, '')}`)
  const key = `turn:${staged.map(s => s.dedupeKey).join('|').slice(0, 120)}`
  return upsertCard(userId, key, {
    type: 'cross_app', priority: Math.max(...staged.map(s => s.card.priority)), risk,
    privacyLine: `${staged.length} steps · ${lines[0]}`.slice(0, 80), title: `${staged.length} steps · ${lines[0]}`.slice(0, 40),
    quote: 'one tap does all of it, in this order', draft: lines.map((l, i) => `${i + 1}. ${l}`).join('\n'),
    readback: people.length ? `to ${people.join(', ')}` : 'in your apps',
    primary: { id: 'do', label: `do all ${staged.length}` }, variants: [], voiceEditable: false, confidence: Math.min(...staged.map(s => s.card.confidence)),
    ...(staged.find(s => s.card.personEmail)?.card.personEmail ? { personEmail: staged.find(s => s.card.personEmail)!.card.personEmail } : {}),
    sources: staged.flatMap(s => s.card.sources ?? []).slice(0, 6),
  }, plan)
}

const STEP_APP: Record<string, string> = { gmail: 'Gmail', calendar: 'Calendar', drive: 'Drive', docs: 'Docs', sheets: 'Sheets', slides: 'Slides', tasks: 'Tasks', people: 'Contacts', contacts: 'Contacts', notion: 'Notion', reminder: 'Reminder', followup: 'Follow-up' }
function appOfStep(st: PlanStep) {
  if (st.kind === 'api.call') return STEP_APP[st.service] ?? st.service
  if (st.kind === 'notion.createTask') return 'Tasks'
  return STEP_APP[st.kind.split('.')[0]!] ?? 'Wikshi'
}

export async function upsertCard(
  userId: string,
  dedupeKey: string,
  card: Omit<Card, 'id' | 'createdAt'>,
  plan: PlanStep[],
  extra: Record<string, unknown> = {},
) {
  const stage = turnStage.getStore()
  if (stage && !DISPLAY.test(dedupeKey) && plan.length) {
    // the same card again in this turn (the agent corrected itself) replaces the earlier one
    const i = stage.findIndex(s => s.dedupeKey === dedupeKey)
    const item = { userId, dedupeKey, card, plan, extra }
    if (i >= 0) stage[i] = item; else stage.push(item)
    return `staged:${dedupeKey}`
  }
  // prepared from what Wikshi read (mail, docs), not asked for: anything that would reach someone
  // the user has never written to gets flagged, and needs a second tap
  if (!isLive()) {
    // the warning goes on the version that would do it: a brief isn't flagged for its "running late" email
    const guard = await guardOf(userId, plan, [])
    if (guard) card = { ...card, risk: 'high', guard, claims: [`check: ${guard}`, card.claims].filter(Boolean).join(' · ') }
    const alts = (extra.alternatives as Alt[] | undefined) ?? []
    if (alts.length) {
      const guarded = await Promise.all(alts.map(async a => {
        const g = a.plan?.length ? await guardOf(userId, a.plan, []) : undefined
        return g ? { ...a, guard: g, readback: [`check: ${g}`, a.readback].filter(Boolean).join(' · ') } : a
      }))
      extra = { ...extra, alternatives: guarded }
    }
  }
  // the screener: from someone the user never wrote to, a prepared reply waits on one "new people" card
  let status = 'ready'
  if (!isLive() && card.type !== 'screener') {
    const { screenVerdict } = await import('./agent/screener.ts')
    const sv = await screenVerdict(userId, card, plan).catch(() => undefined)
    if (sv === 'drop') return undefined // they were screened out
    if (sv === 'held') status = 'held'
  }
  // one live card per thread: a card that already ran is history, so a new need
  // on the same thread gets a new card instead of overwriting what was sent
  const [prev] = await sql<{ id: string; status: string }[]>`
    select id, status from cards where user_id = ${userId} and dedupe_key = ${dedupeKey}`
  if (prev && (prev.status === 'executing' || prev.status === 'approved')) return prev.id // mid-send: leave it alone
  // a card that ran, expired or was dismissed is history: a new need gets a new card (and never inherits
  // the old one's finished steps, which the executor would skip as "already done")
  if (prev && (prev.status === 'executed' || prev.status === 'expired' || prev.status === 'dismissed')) {
    await sql`update cards set dedupe_key = ${`${dedupeKey}#done:${prev.id}`} where id = ${prev.id}`
  }
  const [row] = await sql<{ id: string }[]>`
    insert into cards (user_id, type, priority, risk, dedupe_key, payload, plan, confidence, status)
    values (${userId}, ${card.type}, ${card.priority}, ${card.risk}, ${dedupeKey},
            ${sql.json({ ...card, extra } as never)}, ${sql.json(plan as never)}, ${card.confidence}, ${status})
    on conflict (user_id, dedupe_key) do update set
      type = excluded.type, priority = excluded.priority, risk = excluded.risk,
      payload = excluded.payload, plan = excluded.plan, confidence = excluded.confidence,
      status = case when cards.status in ('shown','snoozed') then cards.status else excluded.status end
    returning id`
  if (status === 'held') void import('./agent/screener.ts').then(m => m.refreshScreener(userId)).catch(err => log.warn({ err: String(err) }, 'screener failed'))
  void refreshHome(userId)
  // only a card made while the wearer is talking: background work (new mail triaged mid-sentence)
  // must never become "the card you just asked for"
  if (row?.id && isLive()) lastTouched.set(userId, { id: row.id, at: Date.now() })
  return row?.id
}
/** The card most recently queued or updated per user (the voice turn opens it on the lens). */
export const lastTouched = new Map<string, { id: string; at: number }>()

async function queue(userId: string) {
  return sql<Row[]>`
    select id, user_id, type, status, priority, payload, plan, created_at from cards
    where user_id = ${userId} and status in ('ready','shown')
      and (snoozed_until is null or snoozed_until < now())
      and (expires_at is null or expires_at > now())
    order by priority desc, created_at asc limit 20`
}

const ago = (iso: string) => {
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000))
  return m < 2 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`
}
/** Links are for the email, not a 576 px lens: show them as a short arrow. */
const forLens = (text: string) => text.replace(/\s*https?:\/\/\S+/g, ' ↗')

export function toCard(r: Row): Card {
  const { extra, ...c } = r.payload
  // age is computed at display time so it never goes stale
  const title = extra?.at ? `${c.title} · ${ago(extra.at)}` : c.title
  return { ...c, title, kindLabel: kindLabelOf(r), voiceHint: voiceHintOf(r), ...(c.draft ? { draft: forLens(c.draft) } : {}), id: r.id, createdAt: r.createdAt.toISOString() }
}


/** What kind of card this is, in a word or two, for the top line ("brief", "reply", "invite"). */
function kindLabelOf(r: Row): string {
  const k = r.plan[0]?.kind ?? (r.payload.extra?.alternatives ?? []).find(a => a.plan?.length)?.plan?.[0]?.kind ?? ''
  switch (r.type) {
    case 'reply': return r.plan.some(s => s.kind === 'gmail.send' && !s.threadId) ? 'new email' : 'reply'
    case 'nudge': return 'follow up'
    case 'owe': return 'you owe'
    case 'comment': return 'doc comment'
    case 'schedule': return 'meeting time'
    case 'rsvp': return 'invite'
    case 'conflict': return 'clash'
    case 'brief': return r.payload.moment === 'pre' ? 'brief' : 'day brief'
    case 'reminder': return 'reminder'
    case 'fyi': return 'FYI'
    case 'cross_app': return 'several apps'
    case 'followup_pack': return 'after meeting'
    case 'catchup': return 'while you were in'
    case 'screener': return 'new people'
  }
  if (k.startsWith('notion.')) return 'notion'
  if (k.startsWith('sheets.')) return 'sheet'
  if (k.startsWith('docs.')) return 'doc'
  if (k === 'contacts.save') return 'contact'
  if (k.startsWith('calendar.')) return 'calendar'
  if (k.startsWith('drive.')) return 'drive'
  if (k.startsWith('tasks.')) return 'task'
  return 'to do'
}
/** The person a card is for or from, by first name, when there is one. */
function personOf(r: Row): string | undefined {
  const p = r.payload.privacyLine ?? ''
  const who = p.match(/^(.+?)\s+(?:is waiting|wants to meet|owes you|replied)/i)?.[1]
  if (who && !who.includes('@')) return who
  const e = r.payload.personEmail
  return e && !/^(e2e|qa)[-.]/i.test(e) ? e.split('@')[0]!.split(/[._+-]/)[0] : undefined
}

/**
 * What holding to talk does on this card, in two or three words: voice is how anything on the lens
 * gets changed, so every card says what voice changes about *it*.
 */
function voiceHintOf(r: Row): string {
  const k = r.plan[0]?.kind ?? ''
  switch (r.type) {
    case 'reply': case 'nudge': case 'owe': case 'comment': return 'hold edit'
    case 'schedule': return 'hold retime'
    case 'rsvp': return 'hold note'
    case 'conflict': return 'hold move'
    case 'brief': return 'hold ask'
    case 'reminder': return 'hold snooze'
    case 'fyi': return 'hold keep'
    case 'cross_app': return 'hold change'
    case 'followup_pack': return 'hold change'
    case 'catchup': return 'hold ask'
    case 'screener': return 'hold answer'
  }
  if (k.startsWith('sheets.') || k === 'notion.updateRow') return 'hold change'
  if (k === 'notion.append' || k.startsWith('docs.') || k === 'notion.meetingNote' || k === 'gmail.send' || k === 'gmail.draft') return 'hold edit'
  return 'hold change'
}

/** The email a card came from: the thread its plan answers, else the one its key or text names. */
async function threadOf(r: Row): Promise<string | null> {
  for (const st of r.plan as Array<Record<string, unknown>>) {
    if (typeof st.threadId === 'string' && st.threadId) return st.threadId
    if (Array.isArray(st.threadIds) && st.threadIds.length === 1) return String(st.threadIds[0])
  }
  const [t] = await sql<{ gmailThreadId: string }[]>`select gmail_thread_id from threads where user_id = ${r.userId}
    and (${r.dedupeKey ?? ''} like '%' || gmail_thread_id || '%' or ${JSON.stringify(r.payload)} like '%' || gmail_thread_id || '%') order by last_at desc limit 1`
  return t?.gmailThreadId ?? null
}
async function sendOriginal(conn: Conn, userId: string, cardId: string) {
  const [r] = await sql<Row[]>`select * from cards where id = ${cardId} and user_id = ${userId}`
  if (!r) return
  const [u] = await sql<{ email: string; tz: string }[]>`select email, tz from users where id = ${userId}`
  const tid = await threadOf(r)
  const o = tid ? await originalText(userId, tid, u?.email ?? '').catch(() => null) : null
  // nothing to open (a clash, a reminder): the card's own facts, said plainly
  if (!o) return send(conn, { t: 'original', cardId, from: kindLabelOf(r), when: '', subject: r.payload.title, text: [r.payload.quote, r.payload.privacyLine, r.payload.draft].filter(Boolean).join('\n\n') || 'There is no email behind this card.', more: 0 })
  const when = new Intl.DateTimeFormat('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit', timeZone: u?.tz ?? 'UTC' }).format(new Date(o.at))
  send(conn, { t: 'original', cardId, from: o.from, when, subject: o.subject, text: o.text, more: o.more })
}

// ---- per-device view state --------------------------------------------------
interface View { screen: 'home' | 'card' | 'undo'; cardId?: string; variant: number; undoTimer?: NodeJS.Timeout; confirmed?: string; kind?: string; run?: { start: number; done: number } }
const views = new Map<string, View>() // deviceId → view
const viewOf = (c: Conn) => views.get(c.deviceId) ?? views.set(c.deviceId, { screen: 'home', variant: 0 }).get(c.deviceId)!

function greeting(tz = 'UTC') {
  const now = new Date()
  const h = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hour12: false, timeZone: tz }).format(now))
  const hm = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: tz }).format(now)
  const part = h < 5 ? 'late night' : h < 12 ? 'good morning' : h < 17 ? 'good afternoon' : 'good evening'
  return `${part} · ${hm}`
}

export async function homeView(userId: string, fresh = false, note?: string): Promise<HomeView> {
  const q = await queue(userId)
  const [u] = await sql<{ tz: string; isDemo: boolean }[]>`select tz, is_demo from users where id = ${userId}`
  const suggestions: HomeView['suggestions'] = []
  // what's waiting, sorted into a few kinds you can pick from: each row says how many and who,
  // most urgent kind first. Tapping a row works through just that kind
  // each kind is a short tab ("Replies 6"); its summary (cached, written by the fast model) shows
  // when the cursor is on it. Until a summary exists the tab lists who's in it
  const groups = groupQueue(q)
  const written = summaries(userId, groups.map(g => ({ id: g.id, name: g.name, items: g.items.map(r => ({
    what: kindLabelOf(r), who: personOf(r), does: `${r.payload.primary.label}${r.payload.quote ? `; they asked: ${r.payload.quote}` : ''}`, gist: r.payload.draft,
  })) })), () => void refreshHome(userId), fresh)
  for (const k of groups) suggestions.push({ id: `kind:${k.id}`, label: k.tab, summary: written[k.id] ?? k.label })
  let hero: HomeView['hero'] = await nextMeetingHero(userId, u?.tz ?? 'UTC').catch(() => undefined)
  // first run: say what's happening instead of an empty Home
  let clear = false
  let setup: HomeView['setup']
  if (!q.length) {
    const [st] = await sql`select 1 from sync_state where user_id = ${userId} and source = 'gmail'`
    const [p] = await sql<{ n: number }[]>`select count(*)::int as n from threads where user_id = ${userId} and analyzed_at is null`
    if (!st) setup = { title: 'Getting set up', body: 'Reading your last two weeks of mail.\nFirst cards in a minute or two.\nMeanwhile, hold and ask me anything.' }
    else if (p?.n) setup = { title: `Reading ${p.n} email${p.n === 1 ? '' : 's'}`, body: 'What needs you becomes a card here,\nwith a reply ready. The rest I keep\nout of your way.' }
    // dark cockpit: nothing needs you, so the lens says so and little else
    else clear = true
  }
  // demo mode is someone else's (made-up) world: say so on the lens
  return { greeting: `${u?.isDemo ? 'guest · ' : ''}${greeting(u?.tz)}`, ...(hero ? { hero } : {}), suggestions: suggestions.slice(0, 4), waiting: q.length, ...(clear ? { clear } : {}), ...(note ? { note } : {}), ...(setup ? { setup } : {}) }
}

// the home greeting carries the time: keep it current on every connected lens
setInterval(() => {
  void (async () => {
    const { connectedUsers } = await import('./ws/hub.ts')
    for (const id of connectedUsers()) await refreshHome(id).catch(() => {})
  })()
}, 60_000).unref()

export async function refreshHome(userId: string) {
  const view = await homeView(userId)
  sendToUser(userId, { t: 'home', view })
}

/** Privacy view (C23) is a per-user setting, on the phone. */
async function privacyOn(userId: string) {
  const [u] = await sql<{ settings: { privacyView?: boolean } }[]>`select settings from users where id = ${userId}`
  return u?.settings?.privacyView === true
}

/** The queue the wearer is working through: the tab picked on Home, else everything. */
async function viewQueue(conn: Conn, userId: string) {
  const v = viewOf(conn)
  const all = await queue(userId)
  return v.kind && v.kind !== 'all' ? all.filter(r => kindOf(r.type) === v.kind) : all
}

async function showCard(conn: Conn, userId: string, cardId?: string) {
  const v = viewOf(conn)
  const all = await queue(userId)
  // working through one kind (picked on Home): only that kind, until it's done
  const q = v.kind && v.kind !== 'all' && !cardId ? all.filter(r => kindOf(r.type) === v.kind) : all
  let idx = cardId ? q.findIndex(r => r.id === cardId) : 0
  // a named card further down than the queue's first 20 still opens
  if (cardId && idx < 0) {
    const named = await cardRow(cardId)
    if (named && ['ready', 'shown'].includes(named.status)) { q.unshift(named); idx = 0 } else idx = 0
  }
  const r = q[idx]
  if (!r) {
    const run = v.run
    v.screen = 'home'; v.cardId = undefined; v.kind = undefined; v.run = undefined
    send(conn, { t: 'card.clear' })
    send(conn, { t: 'avatar', state: 'happy' })
    // the end of a run: what was decided and how fast, on Home (all clear when nothing else waits)
    const note = run && run.done > 0 ? `${run.done} decided in ${clock(Date.now() - run.start)}` : undefined
    send(conn, { t: 'home', view: await homeView(userId, false, note) })
    return
  }
  v.screen = 'card'; v.cardId = r.id; v.variant = 0
  await sql`update cards set status = 'shown', shown_at = coalesce(shown_at, now()) where id = ${r.id} and status = 'ready'`
  send(conn, { t: 'avatar', state: 'needs' })
  send(conn, { t: 'card.show', card: { ...toCard(r), privacy: await privacyOn(userId), option: optionOf(r, 0) }, position: { index: idx + 1, total: q.length }, ...runOf(v) })
}

/** Working through a tab from Home: how many decided so far, and since when. */
function runOf(v: View) {
  return v.run ? { run: { done: v.run.done, since: v.run.start } } : {}
}

/** "2 of 4 · yes, holds": which option the lens is showing (variant 0 is Wikshi's suggestion). */
export function optionOf(r: Row, variant: number) {
  const alts = r.payload.extra?.alternatives ?? []
  const label = variant === 0 ? 'suggested' : variant <= alts.length ? alts[variant - 1]!.label : 'not now'
  return { index: variant + 1, count: alts.length + 2, label }
}

/** Variant 0 = the main draft; 1..n = alternatives; n+1 = skip. */
async function showVariant(conn: Conn, r: Row, variant: number, edited?: string) {
  const alts = r.payload.extra?.alternatives ?? []
  const card = toCard(r)
  const alt = variant > 0 ? alts[variant - 1] : undefined
  if (alt) {
    card.draft = alt.text
    if (alt.quote) card.quote = alt.quote
    if (alt.readback) card.readback = alt.readback
    card.primary = { id: 'do', label: alt.primaryLabel ?? card.primary.label }
  }
  if (variant === alts.length + 1) {
    const m = await currentMeeting(r.userId)
    card.draft = m ? `Not now: this comes back when ${m.title} ends (${m.ends}), and the next one shows.` : 'Not now: this card waits a few hours and the next one shows.'
    card.primary = { id: 'skip', label: m ? 'after this meeting' : 'skip it' }
  }
  const q = await viewQueue(conn, r.userId)
  if (card.draft) card.draft = forLens(card.draft)
  card.option = optionOf(r, variant)
  if (edited) card.edited = edited
  send(conn, { t: 'card.show', card, position: { index: q.findIndex(x => x.id === r.id) + 1, total: Math.max(q.length, 1) }, ...runOf(viewOf(conn)) })
}

async function cardRow(id: string) {
  const [r] = await sql<Row[]>`select id, user_id, type, status, priority, payload, plan, created_at from cards where id = ${id}`
  return r
}

async function approve(conn: Conn, userId: string, r: Row, variant: number) {
  const alts = r.payload.extra?.alternatives ?? []
  if (variant === alts.length + 1) {
    // in a meeting, "not now" means "after this meeting": it comes back at the breakpoint
    const m = await currentMeeting(userId)
    await sql`update cards set status = 'snoozed', snoozed_until = ${m ? new Date(m.endAt.getTime() + 60_000) : new Date(Date.now() + 3 * 3600e3)} where id = ${r.id}`
    await showCard(conn, userId)
    return
  }
  const alt = variant > 0 ? alts[variant - 1] : undefined
  const plan = alt?.plan ?? r.plan.map(s => ((s.kind === 'gmail.send' || s.kind === 'gmail.draft') && alt ? { ...s, body: alt.text } : s))
  const edited = variant > 0
  const v = viewOf(conn)
  // a card that would share with, invite or email someone new, prepared from something Wikshi read
  // (not asked for): the first tap only asks; a second, deliberate tap does it
  const guard = alt ? alt.guard : r.payload.guard
  if (guard && plan.length && v.confirmed !== r.id) {
    v.confirmed = r.id
    const card = toCard(r)
    card.primary = { id: 'confirm', label: `tap again: ${guard}` }
    card.option = optionOf(r, variant)
    const q = await viewQueue(conn, userId)
    send(conn, { t: 'card.show', card, position: { index: q.findIndex(x => x.id === r.id) + 1, total: Math.max(q.length, 1) }, ...runOf(v) })
    return
  }
  v.confirmed = undefined
  if (!plan.length) {
    // nothing to run (a brief's "got it"): done, next card, no undo window
    await sql`update cards set status = 'executed', decided_at = now() where id = ${r.id}`
    // "while you were in": tapping it works through everything that came in, one card after another
    if (r.type === 'catchup') { v.kind = 'all'; v.run = { start: Date.now(), done: 0 } }
    send(conn, { t: 'avatar', state: 'nod' })
    await showCard(conn, userId)
    return
  }
  v.screen = 'undo'
  const who = (r.payload.personEmail ?? '').split('@')[0]
  const k = plan[0]?.kind ?? ''
  const label = r.type === 'cross_app' ? 'working across apps…' : r.type === 'reminder' ? 'got it…'
    : k === 'contacts.save' ? 'saving to Contacts…' : k.startsWith('notion.') ? 'updating Notion…' : k.startsWith('docs.') ? 'writing the doc…'
    : k.startsWith('sheets.') ? 'updating the sheet…' : k.startsWith('tasks.') ? 'updating your tasks…' : k === 'drive.saveAttachment' ? 'saving to Drive…' : plan.some(s => s.kind === 'gmail.send') ? `sending to ${who}…` : plan.some(s => s.kind === 'gmail.draft') ? 'saving to Drafts…' : plan.some(s => s.kind === 'calendar.rsvp') ? 'updating your calendar…' : 'doing it…'
  const undoMs = (await getSettings(userId)).undoSeconds * 1000
  send(conn, { t: 'undo.start', cardId: r.id, ms: undoMs, label })
  await sql`update cards set status = 'approved', decided_at = now() where id = ${r.id}`
  v.undoTimer = setTimeout(async () => {
    v.undoTimer = undefined
    send(conn, { t: 'avatar', state: 'think' })
    const res = await executePlan(userId, r.id, plan)
    await sql`insert into metrics_daily (user_id, day, decisions, sent_unedited, sent_edited, minutes_saved_est)
      values (${userId}, current_date, 1, ${edited ? 0 : 1}, ${edited ? 1 : 0}, 4)
      on conflict (user_id, day) do update set decisions = metrics_daily.decisions + 1,
        sent_unedited = metrics_daily.sent_unedited + ${edited ? 0 : 1},
        sent_edited = metrics_daily.sent_edited + ${edited ? 1 : 0},
        minutes_saved_est = metrics_daily.minutes_saved_est + 4`
    send(conn, { t: 'result', cardId: r.id, ok: res.ok, text: res.text })
    // C20: what this decision says about how the user writes
    if (res.ok && alt && plan.some(s => s.kind === 'gmail.send')) {
      if (alt.label === 'your edit') void learnFromEdit(userId, r.payload.personEmail, r.payload.draft ?? '', alt.text, r.id)
      else void learnFromChoice(userId, r.payload.personEmail, alt.label, r.id)
    }
    send(conn, { t: 'avatar', state: res.ok ? 'done' : 'alert' })
    // working through a tab (opened from Home): the next card of that kind follows, so a run of
    // decisions takes seconds. A tap only ever acts on the card id the lens reports showing, so a
    // second tap can't approve a card the wearer hasn't seen. Otherwise back to Home.
    const after = viewOf(conn)
    if (after.run && after.kind && res.ok) after.run.done++
    setTimeout(() => {
      const now = viewOf(conn)
      if (now.cardId !== r.id) return
      if (now.run && now.kind) void showCard(conn, userId)
      else void screenActions.goHome(conn)
    }, now_ms(after))
  }, undoMs)
}

/** A run moves faster: the result is read in a glance. */
const now_ms = (v: View) => (v.run ? 1400 : 2200)
const clock = (ms: number) => { const s = Math.round(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` }

async function undo(conn: Conn, userId: string) {
  const v = viewOf(conn)
  if (!v.undoTimer || !v.cardId) return
  clearTimeout(v.undoTimer)
  v.undoTimer = undefined
  await sql`update cards set status = 'shown', decided_at = null where id = ${v.cardId}`
  await sql`insert into audit_log (user_id, actor, action, card_id) values (${userId}, 'user', 'undo', ${v.cardId})`
  send(conn, { t: 'toast', text: 'undone' })
  // back to the very version that was about to go (your edit, slot B…), not the first suggestion
  const kept = v.variant
  const r = await cardRow(v.cardId)
  if (!r) return showCard(conn, userId)
  v.screen = 'card'
  v.variant = kept
  await showVariant(conn, r, kept)
}

onDeviceReady(async conn => {
  if (!conn.userId) return
  views.set(conn.deviceId, { screen: 'home', variant: 0 })
  const [u] = await sql<{ settings: { avatar?: string } }[]>`select settings from users where id = ${conn.userId}`
  const [d] = await sql<{ label: string | null }[]>`select label from devices where id = ${conn.deviceId}`
  const web = d?.label === 'web'
  if (!u?.settings?.avatar && !web) {
    // first startup: the glasses walk the user through picking a companion
    send(conn, { t: 'onboard', step: 'avatar' })
    return
  }
  // the web lens skips the picker (it shows the default until one is chosen on the glasses or in settings)
  send(conn, { t: 'avatar.set', id: u?.settings?.avatar ?? 'wikshi' })
  send(conn, { t: 'avatar', state: 'idle' })
  // the glasses just came on: Home's summaries are rewritten for what's waiting now
  send(conn, { t: 'home', view: await homeView(conn.userId, true) })
})

// while glasses are on, Home's summaries are rewritten every 15 minutes (if what's waiting changed)
setInterval(() => {
  const users = new Set(allConnections().map(c => c.userId).filter((u): u is string => !!u))
  for (const u of users) void homeView(u, true).then(view => sendToUser(u, { t: 'home', view })).catch(() => {})
}, PERIOD).unref()

onClientMessage(async (conn, msg) => {
  if (msg.t === 'avatar.choose' && conn.userId) {
    const id = msg.id.slice(0, 40)
    await sql`update users set settings = jsonb_set(settings, '{avatar}', to_jsonb(${id}::text)) where id = ${conn.userId}`
    await sql`insert into audit_log (user_id, actor, action, target) values (${conn.userId}, 'user', 'avatar.chosen', ${id})`
    sendToUser(conn.userId, { t: 'avatar.set', id })
    send(conn, { t: 'home', view: await homeView(conn.userId) })
    return
  }
  if (msg.t === 'original' && conn.userId) return void (await sendOriginal(conn, conn.userId, msg.cardId))
  if (msg.t !== 'gesture' || !conn.userId) return
  const userId = conn.userId
  const v = viewOf(conn)
  log.debug({ g: msg.g, screen: v.screen }, 'gesture')

  if (v.screen === 'undo') {
    if (msg.g === 'tap') await undo(conn, userId)
    return
  }
  if (msg.g === 'double' && msg.screen !== 'answer') { v.kind = undefined; v.run = undefined }
  if (msg.g === 'double') {
    // leaving an answer you asked about a card: back to that card, not Home
    if (msg.screen === 'answer' && v.cardId) {
      const r = await cardRow(v.cardId)
      if (r && ['ready', 'shown'].includes(r.status)) { await showVariant(conn, r, v.variant); return }
    }
    v.screen = 'home'; v.cardId = undefined
    send(conn, { t: 'card.clear' })
    send(conn, { t: 'home', view: await homeView(userId) })
    return
  }
  if (v.screen === 'home') {
    if (msg.g === 'tap') {
      const id = msg.suggestionId ?? 'queue'
      v.kind = id.startsWith('kind:') ? id.slice(5) : undefined
      v.run = v.kind ? { start: Date.now(), done: 0 } : undefined
      await showCard(conn, userId)
    }
    return
  }
  if (v.screen === 'card' && v.cardId) {
    const r = await cardRow(v.cardId)
    if (!r) return showCard(conn, userId)
    const n = (r.payload.extra?.alternatives?.length ?? 0) + 2 // draft + alts + skip
    // versions stop at the ends instead of wrapping: counting swipes must never land back on the main action
    if (msg.g === 'down') { if (v.variant < n - 1) { v.variant++; await showVariant(conn, r, v.variant) } }
    else if (msg.g === 'up') { if (v.variant > 0) { v.variant--; await showVariant(conn, r, v.variant) } }
    else if (msg.g === 'tap') {
      // the lens may lag (or another device moved on): act only on exactly what this wearer is looking at
      const seen = msg.screen === 'card' && msg.cardId === r.id && (msg.option === undefined || msg.option === v.variant + 1)
      if (!seen) { log.info({ card: r.id, seenCard: msg.cardId, seenOption: msg.option, variant: v.variant }, 'tap on a stale lens: re-showing, not acting'); return showVariant(conn, r, v.variant) }
      await approve(conn, userId, r, v.variant)
    }
  }
})

// ---- actions the voice agent can take on the user's screen ------------------------
export const screenActions = {
  /** A plain-text picture of what the user is looking at, for the voice agent. */
  async context(conn: Conn) {
    const userId = conn.userId!
    const v = viewOf(conn)
    const q = await queue(userId)
    const lines: string[] = []
    lines.push(`Screen: ${v.screen}`)
    if (v.screen === 'card' && v.cardId) {
      const r = await cardRow(v.cardId)
      if (r) {
        const alts = r.payload.extra?.alternatives ?? []
        const current = v.variant === 0 ? 'main draft' : v.variant <= alts.length ? alts[v.variant - 1]!.label : 'skip'
        lines.push(`Open card (${r.type}) id=${r.id}: ${r.payload.title}`)
        if (r.payload.quote) lines.push(`  ask: ${r.payload.quote}`)
        lines.push(`  main draft: ${r.payload.draft ?? ''}`)
        alts.forEach(a => lines.push(`  option "${a.label}": ${a.text}`))
        lines.push(`  currently showing: ${current}; primary action: ${r.payload.primary.label}`)
        if (r.payload.readback) lines.push(`  ${r.payload.readback}`)
      }
    }
    lines.push(`Voice on this screen: ${voiceHelp(v.screen, v.cardId ? (await cardRow(v.cardId))?.type : undefined)}`)
    lines.push(`Queue (${q.length} waiting):`)
    q.forEach((r, i) => lines.push(`  ${i + 1}. [${r.type}] id=${r.id} ${r.payload.title}: ${r.payload.privacyLine}`))
    return lines.join('\n')
  },
  async openQueue(conn: Conn, cardId?: string) { await showCard(conn, conn.userId!, cardId) },
  /**
   * A moment takes over the lens: shows the card on every device of the user
   * that is sitting on Home (never over a card or a conversation). Returns how
   * many devices showed it.
   */
  async takeover(userId: string, cardId: string) {
    let n = 0
    for (const conn of connectionsOf(userId)) {
      if (conn.ws.readyState !== conn.ws.OPEN || viewOf(conn).screen !== 'home') continue
      await showCard(conn, userId, cardId)
      n++
    }
    return n
  },
  async goHome(conn: Conn) {
    const v = viewOf(conn)
    v.screen = 'home'; v.cardId = undefined; v.run = undefined
    send(conn, { t: 'card.clear' })
    send(conn, { t: 'home', view: await homeView(conn.userId!) })
  },
  /** Shows the option whose label matches (e.g. "slot B", "warmer", "decline"). */
  async chooseOption(conn: Conn, label: string) {
    const v = viewOf(conn)
    if (!v.cardId) return false
    const r = await cardRow(v.cardId)
    if (!r) return false
    const alts = r.payload.extra?.alternatives ?? []
    const want = label.toLowerCase()
    const i = /main|original|first|draft/.test(want) ? 0 : alts.findIndex(a => a.label.toLowerCase().includes(want) || want.includes(a.label.toLowerCase())) + 1
    if (i < 0) return false
    v.variant = i
    await showVariant(conn, r, i)
    return true
  },
  /** Replaces the shown draft with new text (kept as a "your edit" option). */
  async editDraft(conn: Conn, text: string, note?: string, start?: string) {
    const v = viewOf(conn)
    if (!v.cardId) return false
    const r = await cardRow(v.cardId)
    if (!r) return false
    const all = r.payload.extra?.alternatives ?? []
    // every voice edit can be taken back: keep what the draft said before it
    const before = v.variant === 0 ? r.payload.draft ?? '' : v.variant <= all.length ? all[v.variant - 1]!.text : ''
    const history = [...((r.payload.extra as { edits?: { text: string; variant: number; alts?: Alt[] }[] } | undefined)?.edits ?? []), { text: before, variant: v.variant, alts: all }].slice(-8)
    // the edit builds on whatever option is showing (e.g. slot B), keeping its plan
    const base = v.variant > 0 ? all[v.variant - 1] : undefined
    const basePlan = base?.plan ?? r.plan
    const alts = all.filter(a => a.label !== 'your edit')
    // a new meeting time moves the hold with the email (same length), and the button says the new time
    const at = start ? new Date(start) : undefined
    const moved = at && !Number.isNaN(at.getTime()) ? at : undefined
    const [{ tz } = { tz: 'UTC' }] = moved ? await sql<{ tz: string }[]>`select tz from users where id = ${r.userId}` : []
    const retime = (st: PlanStep): PlanStep => {
      if (!moved || st.kind !== 'calendar.hold') return st
      const len = new Date(st.end).getTime() - new Date(st.start).getTime()
      return { ...st, start: moved.toISOString(), end: new Date(moved.getTime() + len).toISOString() }
    }
    const baseLabel = base?.primaryLabel ?? r.payload.primary?.label
    const edited: Alt = {
      label: 'your edit', text,
      plan: basePlan.map(st => retime(st.kind === 'gmail.send' || st.kind === 'gmail.draft' ? { ...st, body: text } : st.kind === 'docs.append' ? { ...st, text } : st.kind === 'notion.append' ? { ...st, markdown: text } : st.kind === 'notion.meetingNote' ? { ...st, content: text } : st)),
      ...(base?.quote ? { quote: base.quote } : {}),
      ...(base?.readback ? { readback: base.readback } : {}),
      ...(moved && baseLabel?.startsWith('send + invite') ? { primaryLabel: `send + invite ${fmtSlot(moved, tz)}` } : base?.primaryLabel ? { primaryLabel: base.primaryLabel } : {}),
    }
    // options that extend the edited text (e.g. "with the sheet" = draft + link) carry the edit too
    const carried = alts.map(a => before && a.text.startsWith(before) && a.text !== before
      ? { ...a, text: text + a.text.slice(before.length), plan: a.plan?.map(st => (st.kind === 'gmail.send' || st.kind === 'gmail.draft') && typeof st.body === 'string' && st.body.startsWith(before) ? { ...st, body: text + st.body.slice(before.length) } : st) }
      : a)
    // the edit comes first, so one swipe from it reaches the next version
    const nextPayload = { ...r.payload, extra: { ...r.payload.extra, alternatives: [edited, ...carried], edits: history } }
    await sql`update cards set payload = ${sql.json(nextPayload as never)} where id = ${r.id}`
    const fresh = (await cardRow(r.id))!
    v.variant = 1
    await showVariant(conn, fresh, v.variant, note || 'your edit')
    return true
  },
  /** The card on this device's lens, if one is open. */
  async shownCard(conn: Conn) {
    const v = viewOf(conn)
    return v.cardId ? (await cardRow(v.cardId)) ?? null : null
  },
  /** FYI bundle: take one sender out of "archive all", and show the bundle without them. */
  async keepFromBundle(conn: Conn, sender: string) {
    const v = viewOf(conn)
    const r = v.cardId ? await cardRow(v.cardId) : undefined
    if (!r || r.type !== 'fyi') return 'the FYI bundle is not open'
    const want = sender.toLowerCase()
    const lines = (r.payload.draft ?? '').split('\n')
    const keep = lines.filter(l => l.toLowerCase().startsWith(want) || l.toLowerCase().split(':')[0]!.includes(want))
    if (!keep.length) return `no sender like "${sender}" in the bundle`
    const step = r.plan.find(st => st.kind === 'gmail.archive')
    if (step?.kind !== 'gmail.archive') return 'nothing to archive'
    // which threads are theirs: match the sender's name against each thread's From
    const threads = await sql<{ gmailThreadId: string; lastFrom: string | null }[]>`select gmail_thread_id, last_from from threads where user_id = ${r.userId} and gmail_thread_id = any(${step.threadIds})`
    const theirs = new Set(threads.filter(t => (t.lastFrom ?? '').toLowerCase().includes(want)).map(t => t.gmailThreadId))
    const left = step.threadIds.filter(id => !theirs.has(id))
    const draft = lines.filter(l => !keep.includes(l)).join('\n')
    const payload = { ...r.payload, draft, title: `fyi · ${left.length} emails`, privacyLine: `${left.length} FYI emails` }
    await sql`update cards set payload = ${sql.json(payload as never)}, plan = ${sql.json([{ kind: 'gmail.archive', threadIds: left }] as never)} where id = ${r.id}`
    await showVariant(conn, (await cardRow(r.id))!, 0, `kept ${keep[0]!.split(':')[0]}`)
    return `kept ${keep[0]!.split(':')[0]} (${theirs.size} email${theirs.size === 1 ? '' : 's'}); ${left.length} still to archive`
  },
  /** "Undo that" on a card: back to what the draft said before the last voice edit. */
  async revertEdit(conn: Conn) {
    const v = viewOf(conn)
    if (!v.cardId) return 'no card is open'
    const r = await cardRow(v.cardId)
    if (!r) return 'no card is open'
    const extra = r.payload.extra as { alternatives?: Alt[]; edits?: { text: string; variant: number; alts?: Alt[] }[] } | undefined
    const edits = [...(extra?.edits ?? [])]
    const last = edits.pop()
    if (!last) return 'nothing to take back on this card'
    if (last.alts) { // newer edits keep every option as it was: put them all back exactly
      const back = { ...r.payload, extra: { ...r.payload.extra, alternatives: last.alts, edits } }
      await sql`update cards set payload = ${sql.json(back as never)} where id = ${r.id}`
      v.variant = Math.min(last.variant, last.alts.length)
      await showVariant(conn, (await cardRow(r.id))!, v.variant, 'back to before')
      return 'back to the previous wording (not sent)'
    }
    const alts = (extra?.alternatives ?? []).filter(a => a.label !== 'your edit')
    // the edit was made on top of some version: go back to it, and to its earlier wording if that was an edit too
    const wasEdit = last.variant > alts.length
    const restored: Alt[] = wasEdit ? [...alts, { ...(extra?.alternatives ?? []).find(a => a.label === 'your edit')!, text: last.text, plan: ((extra?.alternatives ?? []).find(a => a.label === 'your edit')?.plan ?? r.plan).map(st => (st.kind === 'gmail.send' || st.kind === 'gmail.draft' ? { ...st, body: last.text } : st)) }] : alts
    const nextPayload = { ...r.payload, extra: { ...r.payload.extra, alternatives: restored, edits } }
    await sql`update cards set payload = ${sql.json(nextPayload as never)} where id = ${r.id}`
    const fresh = (await cardRow(r.id))!
    v.variant = wasEdit ? restored.length : Math.min(last.variant, restored.length)
    await showVariant(conn, fresh, v.variant, 'back to before')
    return 'back to the previous wording (not sent)'
  },
  /** Runs a card by voice, but only the exact card (and version) that was named: never "whatever is open". */
  async approve(conn: Conn, cardId: string | undefined, expect?: string): Promise<string> {
    const v = viewOf(conn)
    // "yes, do it" with no id: the card on the lens
    if (!cardId || !(await cardRow(cardId).catch(() => null))) cardId = v.cardId ?? lastTouched.get(conn.userId!)?.id
    if (!cardId) return 'not run: no card is open. Open it first (open_card).'
    const r = await cardRow(cardId)
    if (!r || r.userId !== conn.userId || !['ready', 'shown'].includes(r.status)) return 'not run: that card is not waiting any more'
    if (v.cardId !== cardId) {
      // bring it up first so what runs is what the wearer can see
      await showCard(conn, conn.userId!, cardId)
      return `not run yet: that card wasn't on the lens, it is now. Read its recipient and gist back and ask again.`
    }
    const alts = r.payload.extra?.alternatives ?? []
    const shown = v.variant === 0 ? 'main draft' : v.variant <= alts.length ? alts[v.variant - 1]!.label : 'skip'
    if (expect && !shown.toLowerCase().includes(expect.toLowerCase()) && !(expect === 'main' && v.variant === 0)) {
      return `not run: the lens shows the "${shown}" version, not "${expect}". Use choose_option first.`
    }
    // the user's setting (on by default): only a tap sends. Voice gets the exact version ready on the lens
    if ((await getSettings(conn.userId!)).tapToSend) {
      await showVariant(conn, r, v.variant, 'ready: tap to do it')
      return `ready on the lens, not run (the user's setting: only a tap sends). Say it plainly, e.g. "It's on your lens. Tap to ${r.payload.primary.label}." Don't call it a failure.`
    }
    // a card that reaches someone new needs a tap on the glasses: a voice "yes" isn't enough
    const vAlt = v.variant > 0 ? alts[v.variant - 1] : undefined
    const guard = vAlt ? vAlt.guard : r.payload.guard
    if (guard) {
      await approve(conn, conn.userId!, r, v.variant)
      return `not run: this would reach someone the user has never written to (${guard}). Tell them it needs a tap on the glasses to confirm.`
    }
    await approve(conn, conn.userId!, r, v.variant)
    return `running "${r.payload.title}" (${shown}) with a 5 s undo`
  },
  async skip(conn: Conn, hours = 3, afterMeeting = false) {
    const v = viewOf(conn)
    if (!v.cardId) return false
    const m = afterMeeting ? await currentMeeting(conn.userId!) : null
    await sql`update cards set status = 'snoozed', snoozed_until = ${m ? new Date(m.endAt.getTime() + 60_000) : new Date(Date.now() + hours * 3600e3)} where id = ${v.cardId}`
    await showCard(conn, conn.userId!)
    return true
  },
  async undo(conn: Conn) { await undo(conn, conn.userId!) },
  view: (conn: Conn) => viewOf(conn),
}

const known = new Map<string, { ok: boolean; at: number }>()
/** "new person: x@y.com" if any plan (main or alternatives) would share with, invite or email someone the user never wrote to. */
async function guardOf(userId: string, plan: PlanStep[], alts: { plan?: PlanStep[] }[]) {
  const [me] = await sql<{ email: string }[]>`select email from users where id = ${userId}`
  const mine = me?.email.toLowerCase() ?? ''
  const reach = new Set<string>()
  for (const step of [...plan, ...alts.flatMap(a => a.plan ?? [])]) {
    if (step.kind === 'drive.grant') reach.add(step.email)
    if (step.kind === 'gmail.send' && !step.threadId) for (const e of [...step.to, ...(step.cc ?? [])]) reach.add(e)
    if (step.kind === 'calendar.hold') for (const e of step.attendees) reach.add(e)
    if (step.kind === 'docs.create') for (const e of step.shareWith ?? []) reach.add(e)
    if (step.kind === 'api.call') {
      const b = (step.body ?? {}) as { attendees?: { email?: string }[]; emailAddress?: string; type?: string }
      for (const a of b.attendees ?? []) if (a.email) reach.add(a.email)
      if (b.emailAddress && b.type !== 'domain') reach.add(b.emailAddress)
    }
  }
  for (const raw of reach) {
    const e = raw.toLowerCase()
    if (!e || e === mine) continue
    const hit = known.get(`${userId}:${e}`)
    let ok = hit && Date.now() - hit.at < 10 * 60e3 ? hit.ok : undefined
    if (ok === undefined) {
      ok = (await sentTo(userId, e, 1).catch(() => [] as string[])).length > 0
      known.set(`${userId}:${e}`, { ok, at: Date.now() })
    }
    if (!ok) return `first time to ${e.length > 26 ? `${e.slice(0, 24)}…` : e}`
  }
  return undefined
}

/** What a wearer can say on a screen: the agent uses it to answer "what can I say?" and to read intent. */
function voiceHelp(screen: string, type?: string) {
  if (screen === 'undo') return '"stop" / "wait" (undo), "actually make it warmer" (undo, then edit)'
  if (screen !== 'card') return '"what\'s waiting for me?", "what am I waiting on?", "remember that…", "open Maya\'s", "am I free Thursday afternoon?", "what came in overnight?", "move my 3pm to 4", "remind me at 5 to…", "email Raj that…", "undo that" (the last action)'
  switch (type) {
    case 'reply': case 'nudge': case 'owe': case 'comment': return '"make it warmer/shorter", "say Thursday instead", "add that…", "use the decline one", "read it back", "undo that" (the last edit), "send it", "not now", "quiet them"'
    case 'schedule': return '"offer Thursday instead", "let them pick", "make it 45 minutes", "send it"'
    case 'rsvp': return '"accept but say I\'ll be late", "decline, I\'m travelling", "maybe"'
    case 'brief': return '"what do they want?", "what do I owe her?", "open the doc", "I\'m running late"'
    case 'reminder': return '"done", "snooze 20 minutes", "remind me at 6 instead"'
    case 'fyi': return '"keep the Stripe one", "archive all", "what\'s in the Notion one?"'
    case 'cross_app': return '"make the meeting 4 pm", "drop the task", "also cc Priya", "do all of it"'
    default: return '"change it to…", "not now", "do it", "undo that"'
  }
}

// ---- Home: what's waiting, by kind ---------------------------------------------------------
const KINDS: { id: string; name: string; short: string; types: string[] }[] = [
  { id: 'replies', name: 'Replies', short: 'Replies', types: ['reply', 'nudge', 'owe', 'comment'] },
  { id: 'meetings', name: 'Meetings', short: 'Meetings', types: ['rsvp', 'schedule', 'conflict', 'brief', 'followup_pack', 'travel', 'catchup'] },
  { id: 'reminders', name: 'Reminders', short: 'Reminders', types: ['reminder'] },
  { id: 'work', name: 'Docs & tasks', short: 'Tasks', types: ['agent_question', 'cross_app', 'capture_confirm', 'relationship', 'access'] },
  { id: 'fyi', name: 'FYI', short: 'FYI', types: ['fyi'] },
  { id: 'new', name: 'New people', short: 'New people', types: ['screener'] },
]
const kindOf = (type: string) => KINDS.find(k => k.types.includes(type))?.id ?? 'work'

/** "Replies · 5 · Maya, Raj, Ritu": one row per kind that has something, most urgent first. */
function groupQueue(q: Row[]) {
  // who (or what) each card is about, in a word or two: "Maya", "Raj", "Brightline page"
  const first = (r: Row) => {
    const p = r.payload.privacyLine ?? ''
    const who = p.match(/^(.+?)\s+(?:is waiting|wants to meet|owes you|replied)/i)?.[1] ?? p.match(/\bto\s+([A-Z][\w-]+)/)?.[1]
    if (who && who.length <= 16 && !who.includes('@')) return who
    const email = r.payload.personEmail
    if (email && !/^(e2e|qa)[-.]/i.test(email)) return email.split('@')[0]!.split(/[._+-]/)[0]!
    // no person: the thing itself, from the title after its kind ("notion · brightline page")
    const thing = (r.payload.title ?? '').split(' · ').slice(1).join(' · ').replace(/^\d+\s+apps?\s*·?\s*/, '').trim()
    return thing ? (thing.length > 16 ? `${thing.slice(0, 15)}…` : thing) : ''
  }
  const rows = KINDS.map(k => ({ k, items: q.filter(r => k.types.includes(r.type)) })).filter(x => x.items.length)
  rows.sort((a, b) => Math.max(...b.items.map(r => r.priority)) - Math.max(...a.items.map(r => r.priority)))
  return rows.map(({ k, items }) => {
    if (k.id === 'fyi') {
      const n = items.reduce((t, r) => t + Number((r.payload.title ?? '').match(/(\d+) emails/)?.[1] ?? 1), 0)
      return { id: k.id, name: k.name, tab: `FYI ${n}`, items, label: `${n} emails to clear in one tap.` }
    }
    const names = [...new Set(items.map(first).filter(Boolean))].slice(0, 3)
    const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1)
    return { id: k.id, name: k.name, tab: `${k.short} ${items.length}`, items, label: names.length ? `${names.map(cap).join(', ')}${items.length > names.length ? ` and ${items.length - names.length} more` : ''}.` : `${items.length} waiting.` }
  })
}

// ---- breakpoints: "while you were in" ---------------------------------------------------------
// Interruptions cost least at natural breaks (Iqbal & Bailey); a race engineer saves the call for
// the straight. During a meeting nothing takes over the lens; the moment it ends, one card says
// what came in, and a tap works through it.

/** The timed meeting running now, if any, with when it ends in the user's time zone. */
export async function currentMeeting(userId: string) {
  const [e] = await sql<{ title: string | null; endAt: Date; tz: string }[]>`
    select e.title, e.end_at, u.tz from events e join users u on u.id = e.user_id
    where e.user_id = ${userId} and e.status is distinct from 'cancelled' and coalesce(e.my_response, 'accepted') <> 'declined'
      and e.start_at <= now() and e.end_at > now() and e.end_at - e.start_at < interval '8 hours'
    order by e.end_at limit 1`
  if (!e) return null
  const ends = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: e.tz || 'UTC' }).format(e.endAt)
  return { title: e.title ?? 'the meeting', endAt: e.endAt, ends }
}

/** A meeting with other people just ended and things came in during it: one card, at the breakpoint. */
export async function prepareCatchup(userId: string) {
  await sql`update cards set status = 'expired' where user_id = ${userId} and type = 'catchup' and status in ('ready','shown') and created_at < now() - interval '40 minutes'`
  if (await currentMeeting(userId)) return // still in one (or the next began): wait for that break
  const [m] = await sql<{ gcalEventId: string; title: string | null; startAt: Date }[]>`
    select e.gcal_event_id, e.title, e.start_at from events e
    where e.user_id = ${userId} and e.status is distinct from 'cancelled' and coalesce(e.my_response, 'accepted') <> 'declined'
      and e.end_at <= now() and e.end_at > now() - interval '20 minutes' and e.end_at - e.start_at between interval '10 minutes' and interval '8 hours'
      and jsonb_array_length(e.attendees) > 1
      and not exists (select 1 from cards c where c.user_id = e.user_id and c.dedupe_key = 'catchup:' || e.gcal_event_id)
    order by e.end_at desc limit 1`
  if (!m) return
  const came = (await queue(userId)).filter(r => r.createdAt >= m.startAt && !['catchup', 'brief'].includes(r.type))
  if (!came.length) return // nothing came in: say nothing (dark cockpit)
  const line = (r: Row) => {
    const who = personOf(r)
    const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1)
    if (r.type === 'fyi') return `${(r.payload.title ?? '').match(/(\d+) emails/)?.[1] ?? 'some'} newsletters to clear`
    const gist = (r.payload.quote ?? '').replace(/^["“]|["”]$/g, '').trim()
    return who ? `${cap(who)} · ${gist ? gist.slice(0, 36) : kindLabelOf(r)}` : `${kindLabelOf(r)} · ${(r.payload.privacyLine ?? '').slice(0, 30)}`
  }
  const lines = came.slice(0, 4).map(line)
  if (came.length > 4) lines.push(`and ${came.length - 4} more`)
  const title = (m.title ?? 'meeting').toLowerCase()
  const id = await upsertCard(userId, `catchup:${m.gcalEventId}`, {
    type: 'catchup',
    priority: 200, // the breakpoint summary sits above everything it summarises
    risk: 'low',
    privacyLine: `${came.length} things came in during ${m.title ?? 'the meeting'}`,
    title: title,
    quote: `${came.length} ${came.length === 1 ? 'thing' : 'things'} came in during ${m.title ?? 'the meeting'}`,
    draft: lines.join('\n'),
    primary: { id: 'ok', label: 'go through them' },
    variants: [],
    voiceEditable: false,
    confidence: 1,
    sources: [],
  }, [])
  if (!id) return
  log.info({ userId, meeting: m.title, n: came.length }, 'while you were in: card ready')
  // a breakpoint, not an interruption: it shows on any lens sitting on Home, without using the budget
  await screenActions.takeover(userId, id)
}

// checked often for whoever has glasses on, so the card lands within seconds of the meeting ending
setInterval(() => {
  void (async () => {
    const { connectedUsers } = await import('./ws/hub.ts')
    for (const id of connectedUsers()) await prepareCatchup(id).catch(err => log.warn({ err: String(err) }, 'catch-up failed'))
  })()
}, 20_000).unref()


// ---- the phone's Today page: the same queue, grouped the way the lens groups it ---------------
export interface DashGroup { id: string; name: string; count: number; items: { id: string; who: string; what: string; line: string; from: string }[] }
/** What's on the lens now, by tab, a few lines each: who, what kind, the ask, and where its facts came from. */
export async function dashboardQueue(userId: string): Promise<DashGroup[]> {
  const q = await queue(userId)
  return groupQueue(q).map(g => ({
    id: g.id, name: g.name,
    count: g.id === 'fyi' ? Number(g.tab.match(/\d+/)?.[0] ?? g.items.length) : g.items.length,
    items: g.items.slice(0, 4).map(r => ({
      id: r.id,
      who: personOf(r) ?? (r.payload.title ?? '').split(' · ').slice(-1)[0] ?? '',
      what: kindLabelOf(r),
      line: unquote(r.payload.quote ?? r.payload.draft ?? r.payload.privacyLine ?? '').split('\n')[0]!.slice(0, 140),
      // only the files the facts came from ("Finance plan 2026 (Sheets)"), not the other checks on the line
      from: (r.payload.claims ?? '').startsWith('from ') ? r.payload.claims!.slice(5).split(' · ').filter(x => /\((Sheets|Docs|Slides|Drive|Notion)\)$/.test(x)).join(' · ') : '',
    })),
  }))
}
const unquote = (s: string) => s.replace(/^["“]|["”]$/g, '')
