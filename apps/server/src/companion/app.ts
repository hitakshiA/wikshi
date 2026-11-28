import { cancelScheduled } from '../google/later.ts'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { listMemories, forget } from '../agent/memory.ts'
import type { PlanStep } from '@wikshi/shared'
import { sql } from '../db.ts'
import { open } from '../crypto.ts'
import { esc, page, companion } from './html.ts'
import { DEFAULT_AVATAR } from '@wikshi/shared'
import { icon, serviceOf, GOOGLE_G } from './icons.ts'
import { SETTINGS, SECTIONS, VOICES, getSettings, setSettings, type SettingDef } from '../settings.ts'
import { sessionUser } from './routes.ts'
import { executePlan } from '../execute.ts'
import { REVERSIBLE, reverseExecution } from '../reverse.ts'
import { deleteEvent, fmtSlot } from '../google/calendar.ts'
import { openReminders, cancelReminder } from '../agent/reminders.ts'
import { revoke } from '../google/drive.ts'
import { trashPage, notionConnected, taskTarget, findTaskLists, writeRow, removeFromPage, removeFileFromPage, notesTarget, findNotesDatabases, type TaskTarget, type NotesTarget } from '../notion/notion.ts'
import { disconnectNotion, callNotion } from '../notion/mcp.ts'
import { deleteGoogleTask, trashDoc, labelThreads, writeSheetCells, clearRange, detachFromEvent, removeFromDoc, completeGoogleTask, deleteContact } from '../google/workspace.ts'
import { planOf, isLocal } from '../plans/plans.ts'
import { brainKindOf, type BrainKind } from '../agent/brain.ts'
const BRAIN_LABEL: Record<BrainKind, string> = { wikshi: 'Anthropic API key', claude: 'Claude on this computer', openrouter: 'OpenRouter', chatgpt: 'ChatGPT' }
import { DEFAULT_BUDGET } from '../agent/briefs.ts'
import { refreshHome, dashboardQueue } from '../cards.ts'
import { decideScreen } from '../agent/screener.ts'
import { newEvenToken, evenTokenInfo, removeEvenToken, evenAgentUrl } from '../evenAgent.ts'
import { log } from '../log.ts'

// The phone companion (plan §9): today's numbers, settings (interruption
// budget, privacy view), the activity log with undo where it's possible,
// high-risk approvals, the voice cheat sheet, privacy and deleting your data.

const SESSION_COOKIE = 'wk_s'
type Me = NonNullable<Awaited<ReturnType<typeof sessionUser>>>

async function me(req: FastifyRequest, reply: FastifyReply): Promise<Me | null> {
  const u = await sessionUser(req.cookies[SESSION_COOKIE])
  if (!u) { void reply.redirect('/pair'); return null }
  ;(reply as FastifyReply & { wkUser?: Me }).wkUser = u // the header's account menu
  return u
}
const html = (reply: FastifyReply, title: string, body: string, nav = '/app', wide = false) => {
  const u = (reply as FastifyReply & { wkUser?: Me }).wkUser
  return reply.type('text/html').send(page(title, body, { nav, wide: true, css: APP_CSS + (wide ? '.wrap { max-width: 1040px }' : ''), ...(u ? { user: { name: u.name, email: u.email, guest: u.isDemo } } : {}) }))
}

const APP_CSS = `
/* Today: one fixed screen. On a laptop the page never scrolls; long lists scroll inside their panel */
.wrap:has(> .dash) { max-width: 1440px; padding-top: var(--space-md); padding-bottom: var(--space-md) }
.dash { display: flex; flex-direction: column; gap: var(--space-md) }
.dhead { display: flex; align-items: center; gap: var(--space-md); min-width: 0 }
.dhead .oba { flex: none }
.dh-t { flex: 1; min-width: 12rem; display: flex; flex-direction: column; gap: 1px }
.dh-t small { font: 500 var(--t-xs)/1.3 var(--f-ui); color: var(--ink-3) }
.dh-t h1 { font-size: var(--t-lg); line-height: 1.15 }
.dh-t p { font-size: var(--t-xs); color: var(--ink-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: none }
.btn.warn { background: var(--warn-soft); color: var(--warn); box-shadow: none; flex: none }
.stats { display: flex; background: var(--surface); border-radius: var(--r-md); box-shadow: inset 0 0 0 1px var(--line); flex: none }
.stat { display: flex; flex-direction: column; padding: 8px 16px; min-width: 0 }
.stat + .stat { border-left: 1px solid var(--line) }
.stat small { font: 500 11px/1.3 var(--f-ui); color: var(--ink-3); white-space: nowrap }
.stat b { font: 600 var(--t-md)/1.25 var(--f-ui); color: var(--ink); font-variant-numeric: tabular-nums; white-space: nowrap }
.stat span { font-size: 11px; color: var(--ink-3); white-space: nowrap }
.dgrid { display: grid; grid-template-columns: minmax(0, 1.25fr) minmax(0, 1fr) minmax(0, 1fr); gap: var(--space-md); align-items: stretch }
.dgrid .col { display: flex; flex-direction: column; gap: var(--space-md); min-width: 0; min-height: 0 }
.dp { background: var(--surface); border-radius: var(--r-md); box-shadow: inset 0 0 0 1px var(--line); overflow: hidden; min-width: 0; min-height: 0; display: flex; flex-direction: column; flex: 0 1 auto }
.dp.grow { flex: 1 1 0 }
.dp > .pbody { overflow-y: auto; min-height: 0; flex: 1 1 auto; scrollbar-width: thin; scrollbar-color: var(--line-2) transparent }
.ph { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-md); padding: 10px 16px 8px; flex: none; border-bottom: 1px solid var(--line) }
.ph h2 { font: 600 var(--t-sm)/1.3 var(--f-ui); letter-spacing: 0; white-space: nowrap }
.ph small, .ph a { font-size: var(--t-xs); color: var(--ink-3); text-align: right; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0 }
.ph a { color: var(--accent-text) }
.pbody { display: flex; flex-direction: column }
.pg + .pg { border-top: 1px solid var(--line) }
.pg-h { display: flex; justify-content: space-between; gap: var(--space-md); padding: 8px 16px 2px; font-size: var(--t-xs); color: var(--ink-3) }
.pg-h b { font-weight: 600; color: var(--ink-2) }
.pg-h span { font-variant-numeric: tabular-nums }
.pr { display: grid; grid-template-columns: 6.5rem minmax(0, 1fr) auto; gap: var(--space-sm); align-items: baseline; padding: 6px 16px; font-size: var(--t-xs); line-height: 1.45; border-top: 1px solid var(--line) }
.pbody > .pr:first-child, .pg-h + .pr { border-top: 0 }
.pr .who { color: var(--ink); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap }
.pr .what { color: var(--ink-2); min-width: 0; display: flex; flex-direction: column; gap: 1px }
.pr .what b { color: var(--ink); font-weight: 600 }
.pr .what small, .pr .when { font-size: 11px; color: var(--ink-3); white-space: nowrap }
.pr .what small { white-space: normal }
.pr .when.late { color: var(--warn) }
.pr.more { color: var(--ink-3); font-size: 11px; padding-top: 0; border-top: 0 }
.pr.dmeet { grid-template-columns: 3rem minmax(0, 1fr) auto }
.pr.dmeet time { font-variant-numeric: tabular-nums; color: var(--ink-2) }
.pr.dmeet.past { opacity: .6 }
.pr.dmeet.live time { color: var(--accent-text); font-weight: 600 }
.pr.act { grid-template-columns: 18px minmax(0, 1fr) auto; align-items: center }
.pr.conn { grid-template-columns: auto minmax(0, 1fr) auto; align-items: center }
.pr.dperson { grid-template-columns: 6.5rem minmax(0, 1fr); align-items: center }
.pr.dperson .acts { grid-column: 1 / -1; display: flex; gap: 6px }
.pr .tag { justify-self: end; padding: 4px 8px; font-size: 11px }
.pr .btn.sm { min-height: 30px; padding: 0 12px; font-size: var(--t-xs) }
.pempty { padding: 10px 16px 12px; font-size: var(--t-xs); max-width: none }
.gs { display: flex; align-items: center; gap: var(--space-md); padding: 8px 8px 8px 16px; background: var(--surface); border-radius: var(--r-md); box-shadow: inset 0 0 0 1px var(--line); min-width: 0; flex: none }
.gs > b { font: 600 var(--t-sm)/1.2 var(--f-ui); white-space: nowrap } .gs > b span { color: var(--ink-3); font-weight: 400; margin-left: 4px }
.gs ol { display: flex; gap: 6px; list-style: none; margin: 0; padding: 0; flex: none }
.gs li { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px 4px 5px; border-radius: 99px; background: var(--sunk); font: 500 var(--t-xs)/1.2 var(--f-ui); color: var(--ink-3); white-space: nowrap }
.gs li i { display: grid; place-items: center; width: 16px; height: 16px; border-radius: 50%; box-shadow: inset 0 0 0 1.5px var(--line-2); font: 700 10px/1 var(--f-ui); font-style: normal; color: var(--accent-text) }
.gs li.done i { background: var(--accent-soft); box-shadow: none }
.gs li.now { background: var(--accent-soft); color: var(--accent-text) } .gs li.now i { box-shadow: inset 0 0 0 1.5px var(--accent) }
.gs p { flex: 1; min-width: 0; font-size: var(--t-xs); color: var(--ink-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: none }
.gs .btn { flex: none }
@media (max-width: 999px) { .gs { flex-wrap: wrap } .gs ol { flex-wrap: wrap } .gs p { white-space: normal; flex-basis: 100% } }
/* the fixed screen: laptops and up */
@media (min-width: 1000px) and (min-height: 620px) {
  body:has(.dash) { height: 100dvh; overflow: hidden }
  body:has(.dash) .shell { height: 100dvh; min-height: 0 }
  body:has(.dash) .shell > main { flex: 1 1 0; min-height: 0; display: flex; flex-direction: column }
  body:has(.dash) .foot { display: none }
  body:has(.dash) .top { padding-top: 10px; padding-bottom: 10px }
  body:has(.dash) .guestbar { padding: 6px 12px }
  .dash { flex: 1 1 0; min-height: 0 }
  .dgrid { flex: 1 1 0; min-height: 0 }
}
/* below that, the same panels simply stack and the page scrolls */
@media (max-width: 999px), (max-height: 619px) {
  .dhead { flex-wrap: wrap } .stats { order: 3; width: 100% } .stat { flex: 1 }
  .dgrid { grid-template-columns: minmax(0, 1fr) }
  .dp > .pbody { max-height: 28rem }
}
@media (max-width: 560px) {
  .stats { flex-wrap: wrap } .stat { flex: 1 1 45% } .stat:nth-child(3) { border-left: 0 } .stat:nth-child(n+3) { border-top: 1px solid var(--line) }
  .pr { grid-template-columns: minmax(0, 1fr) auto } .pr .who { grid-column: 1 / -1 }
  .pr.more > span:first-child { display: none }
  .dhead .btn { width: 100% }
}
.setup .step { gap: var(--space-md); align-items: center }
.setup .step > span:nth-child(2) { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px }
.setup .step small { color: var(--ink-3); font-size: var(--t-sm) }
.setup .tick { flex: none; width: 22px; height: 22px; border-radius: 50%; box-shadow: inset 0 0 0 1.5px var(--line-2, var(--line)); display: grid; place-items: center; font: 700 12px/1 var(--f-ui); color: var(--accent-text) }
.setup .step.done .tick { background: var(--accent-soft); box-shadow: none }
.setup .step.done b { color: var(--ink-3); font-weight: 500 }
.empty { padding: var(--space-md) 0; max-width: 60ch }
.settings { display: grid; grid-template-columns: 13rem minmax(0, 1fr); gap: var(--space-2xl); align-items: start }
.snav { position: sticky; top: var(--space-lg); display: flex; flex-direction: column; gap: 2px }
.snav a { padding: 8px 12px; border-radius: var(--r-sm); color: var(--ink-2); text-decoration: none; font: 500 var(--t-sm)/1.3 var(--f-ui) }
.snav a:hover { background: var(--sunk); color: var(--ink) }
.sbody { display: flex; flex-direction: column; gap: var(--space-2xl); min-width: 0 }
.sgroup { scroll-margin-top: var(--space-lg); display: flex; flex-direction: column; gap: var(--space-sm) }
.sh h2 { font-size: var(--t-lg) } .sh p { font-size: var(--t-sm); color: var(--ink-3); margin-top: 2px }
.spanel { background: var(--surface); border-radius: var(--r-lg); box-shadow: inset 0 0 0 1px var(--line); overflow: hidden }
.srow { display: flex; align-items: center; gap: var(--space-md); padding: 14px 20px; color: inherit; text-decoration: none; border-top: 1px solid var(--line); transition: background .15s var(--ease) }
.spanel > :first-child { border-top: 0 }
.srow:hover { background: var(--sunk) }
.srow .lead { flex: none; display: inline-flex; gap: 6px; align-items: center; min-width: 26px }
.srow .sl { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px }
.srow .sl b { font-weight: 600; color: var(--ink) } .srow .sl small { color: var(--ink-3); font-size: var(--t-sm) }
.srow .sv { flex: none; max-width: 45%; text-align: right; color: var(--ink-2); font-size: var(--t-sm); white-space: nowrap; overflow: hidden; text-overflow: ellipsis }
.srow .chev { flex: none; color: var(--ink-3) }
.srow.danger .sl b { color: var(--warn) }
.profile { display: flex; align-items: center; gap: var(--space-md); padding: 18px 20px }
.profile .pi { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px } .profile .pi b { font: 400 var(--t-lg)/1.2 var(--f-display) }
.profile .pi small { overflow: hidden; text-overflow: ellipsis }
.btn.sm { min-height: 40px; padding: 0 16px; font-size: var(--t-sm) }
.form-panel { padding: 0 20px } .form-panel label.set:last-of-type, .form-panel fieldset:last-of-type { border-bottom: 0 }
.savebar { position: sticky; bottom: 0; display: flex; justify-content: flex-end; gap: var(--space-sm); padding: var(--space-md) 0; background: linear-gradient(transparent, var(--bg) 30%) }
@media (max-width: 860px) {
  .settings { grid-template-columns: minmax(0, 1fr); gap: var(--space-lg) }
  .snav { position: static; flex-direction: row; overflow-x: auto; scrollbar-width: none; gap: 4px; margin: 0 -4px }
  .snav a { white-space: nowrap; background: var(--sunk) }
  .srow { padding: 14px 16px } .srow .sv { max-width: 38% }
}
@media (max-width: 480px) { .srow .sv { display: none } }
.hello { display: flex; align-items: center; gap: var(--space-lg); margin-bottom: var(--space-lg) }

.today { font: 400 var(--t-xl)/1.25 var(--f-display); color: var(--ink); margin: var(--space-md) 0 var(--space-xl); max-width: 26ch }
.today em { font-style: normal; color: var(--accent-text) }
.section { margin-top: var(--space-2xl); display: flex; flex-direction: column; gap: var(--space-sm) }
.section > h2 { font-size: var(--t-lg) }
.page-head { display: flex; flex-direction: column; gap: var(--space-xs); margin-bottom: var(--space-lg) }
.wrap { max-width: 760px }
form.inline { display: inline; flex: none } .row:has(> form.inline) { flex-wrap: nowrap; align-items: center } .row:has(> form.inline) small { overflow-wrap: anywhere } form.inline .btn { min-height: 38px; padding: 0 14px; font-size: var(--t-sm); margin-top: 8px }
.cheat { display: grid; grid-template-columns: 9rem 1fr; gap: var(--space-xs) var(--space-lg); padding: var(--space-md) 0; border-bottom: 1px solid var(--line) }
.svcs { display: inline-flex; align-items: center; gap: 8px } .svcs .svc { flex: none }
.item.act { flex-direction: row; justify-content: flex-start; align-items: flex-start; gap: var(--space-sm) } .act > div { flex: 1 } .act > .svc, .act > .nosvc { margin-top: 3px; flex: none; width: 20px; height: 20px; color: var(--ink-2) } .act > div { display: flex; flex-direction: column; gap: 4px; min-width: 0 }
.item > .tag, .act b .tag { align-self: flex-start; margin-left: 6px; vertical-align: 2px }
.item > .tag { margin-left: 0 }
.section > h2 { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-md) }
.section > h2 small { font: 400 var(--t-sm) var(--f-ui); color: var(--ink-3) }
.lens-group { padding: var(--space-md) 0; border-bottom: 1px solid var(--line); display: flex; flex-direction: column; gap: var(--space-xs) }
.lens-group > b { font-weight: 600; display: flex; justify-content: space-between; gap: var(--space-md) }
.lens-group > b span { color: var(--ink-3); font-weight: 400; font-size: var(--t-sm) }
.lens-item { display: grid; grid-template-columns: minmax(6rem, 9rem) 1fr; gap: 2px var(--space-md); font-size: var(--t-sm) }
.lens-item .who { color: var(--ink); font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap }
.lens-item .what { color: var(--ink-2); min-width: 0 }
.lens-item .from { grid-column: 2; color: var(--accent-text); font-size: var(--t-xs) }
.person { display: flex; justify-content: space-between; align-items: center; gap: var(--space-md); padding: var(--space-md) 0; border-bottom: 1px solid var(--line) }
.person > div { display: flex; flex-direction: column; gap: 2px; min-width: 0 }
.person .acts { display: flex; gap: var(--space-xs); flex: none }
.person .acts .btn { min-height: 44px; padding: 0 16px; font-size: var(--t-sm) }
.meet { display: grid; grid-template-columns: 4.5rem 1fr auto; gap: var(--space-md); align-items: baseline; padding: var(--space-md) 0; border-bottom: 1px solid var(--line) }
.meet time { font-variant-numeric: tabular-nums; color: var(--ink-2) }
.meet small { display: block }
.apps { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap }
@media (max-width: 560px) {
  .section > h2 { flex-direction: column; align-items: flex-start; gap: 4px }
  .lens-item { grid-template-columns: 1fr } .lens-item .from { grid-column: 1 }
  .person { flex-wrap: wrap } .meet { grid-template-columns: 3.75rem 1fr } .meet > .tag { grid-column: 2; justify-self: start }
}
fieldset.set.choices { border: 0; border-bottom: 1px solid var(--line); margin: 0; padding: var(--space-md) 0; display: block; min-width: 0 } fieldset.set.choices legend { padding: 0; margin-bottom: 10px }
.ticks { display: flex; flex-wrap: wrap; gap: 8px 18px } .ticks label { display: inline-flex; align-items: center; gap: 8px; font-weight: 400 }
input[type=checkbox], input[type=radio] { accent-color: var(--accent) }
label.set.wide { flex-wrap: wrap } label.set.wide textarea { width: 100%; font: inherit; padding: 8px; border-radius: 10px; border: 1px solid var(--line); background: var(--bg); color: var(--ink) }
label.set input[type=number] { width: 5.5em } label.set input[type=text] { width: 14em; max-width: 100% } label.set input, label.set select { font: inherit; padding: 6px 8px; border-radius: 10px; border: 1px solid var(--line); background: var(--bg); color: var(--ink) }
label.set input[type=checkbox] { width: 22px; height: 22px; accent-color: var(--accent) }
.cheat b { font-weight: 600 } .cheat span { color: var(--ink-2) }
@media (max-width: 560px) { .cheat { grid-template-columns: 1fr } }
`

/** What a finished step was, in plain words. */
/** "Today 14:29", "Yesterday 09:05", "Mon 23 Nov 18:40", in the user's time zone */
function when(d: Date, tz: string) {
  const day = (x: Date) => x.toLocaleDateString('en-CA', { timeZone: tz })
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: tz })
  const now = new Date()
  if (day(d) === day(now)) return `Today ${time}`
  if (day(d) === day(new Date(now.getTime() - 86400e3))) return `Yesterday ${time}`
  return `${d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: tz })} ${time}`
}

const cap = (x: string) => x.charAt(0).toUpperCase() + x.slice(1)
/** Learned notes are written about "the user"; the page talks to them. */
const toYou = (t: string) => t.replace(/\bthe user's\b/gi, 'your').replace(/\bthe user\b/gi, 'you').replace(/\byou has\b/g, 'you have').replace(/\byou is\b/g, 'you are')

function describe(kind: string, req: Record<string, any>, tz = 'UTC') {
  switch (kind) {
    case 'sender.screen': { const n = (req.emails ?? []).length; return req.verdict === 'in' ? `Let ${n === 1 ? req.emails[0] : `${n} new people`} in` : `Screened out ${n === 1 ? req.emails[0] : `${n} new people`}` }
    case 'gmail.send': { const n = (req.files ?? []).length + (req.driveFiles ?? []).length; return `Sent "${req.subject ?? ''}" to ${(req.to ?? []).join(', ')}${n ? ` with ${n} file${n === 1 ? '' : 's'}` : ''}` }
    case 'calendar.update': return `Changed "${req.title}": ${[req.add?.length ? `added ${req.add.join(', ')}` : '', req.remove?.length ? `removed ${req.remove.join(', ')}` : '', req.meet ? 'added a Meet link' : '', req.rename ? `renamed to "${req.rename}"` : '', req.location != null ? `place: ${req.location || 'none'}` : ''].filter(Boolean).join(', ')}`
    case 'api.call': return String(req.summary ?? `${req.service} ${req.method}`)
    case 'notion.call': return String(req.summary ?? 'Updated Notion')
    case 'gmail.sendLater': return `Scheduled "${req.subject ?? ''}" to ${(req.to ?? []).join(', ')} for ${fmtSlot(new Date(req.at), tz)}`
    case 'gmail.snooze': return `Snoozed "${req.subject}" until ${fmtSlot(new Date(req.until), tz)}`
    case 'gmail.unsubscribe': return `Unsubscribed from ${req.sender}`
    case 'calendar.ooo': return `Out of office: ${req.title}${req.declineExisting ? ' (meetings declined)' : ''}`
    case 'calendar.cancel': return `Cancelled "${req.title}"${req.note ? ` (“${req.note}”)` : ''}`
    case 'drive.copy': return `Made "${req.name}" from "${req.title}"`
    case 'drive.move': return `${req.name ? `Renamed "${req.title}" to "${req.name}"` : `Filed "${req.title}"`}${req.folder ? ` in ${req.folder}` : ''}`
    case 'drive.revoke': return req.who === 'link' ? `Turned off link sharing on "${req.title}"` : `Removed ${req.who}'s access to "${req.title}"`
    case 'slides.replace': return `Changed "${req.find}" to "${req.replace}" in "${req.title}"${req.slide ? ` (slide ${req.slide})` : ''}`
    case 'docs.replace': return `Changed "${req.find}" to "${req.replace}" in "${req.title}"`
    case 'calendar.rsvp': return `Answered an invite: ${req.response}${req.note ? ` (“${req.note}”)` : ''}`
    case 'calendar.hold': return `Booked "${req.title}" with ${(req.attendees ?? []).join(', ')}`
    case 'calendar.move': return 'Moved a meeting'
    case 'sheets.update': return `Updated "${req.title}": ${(req.cells ?? []).map((c: { column: string; before: string; after: string }) => `${c.column} ${c.before || '(empty)'} → ${c.after}`).join(', ')}`
    case 'notion.append': return `Added to the Notion page "${req.title}"`
    case 'notion.meetingNote': return `Made a Notion notes page: ${req.title}`
    case 'tasks.complete': return `Marked done: ${req.title}`
    case 'notion.comment': return `Replied to a Notion comment: "${String(req.text ?? '').slice(0, 60)}"`
    case 'notion.resolve': return 'Resolved a Notion discussion'
    case 'notion.react': return `Reacted ${req.emoji} to a Notion comment`
    case 'drive.saveAttachment': return `Saved "${req.name}" to Drive`
    case 'calendar.attach': return `Attached "${req.title}" to a meeting`
    case 'docs.append': return `Added text to "${req.title}"`
    case 'sheets.append': return `Added a row to "${req.title}"`
    case 'notion.updateRow': return `Updated ${req.rowTitle} in ${req.database}`
    case 'drive.grant': return `Shared a file with ${req.email} (${req.role})`
    case 'notion.createTask': return `Added a task: ${req.title}`
    case 'sender.quiet': return `Stopped ${req.email} from interrupting you`
    case 'contacts.save': return `Saved ${req.name} <${req.email}> to Contacts`
    case 'notion.fromTemplate': return `Made the Notion page "${req.title}" from ${req.templateName}`
    case 'notion.attachFile': return `Put "${req.name}" on the Notion page "${req.title}"`
    case 'followup.watch': return `Watching for an answer from ${req.personEmail}: ${req.what}`
    case 'reminder.set': return `Set a reminder: ${req.text}`
    case 'reminder.done': return 'Reminder done'
    case 'reminder.snooze': return `Reminder snoozed ${req.minutes} min`
    case 'commitment.update': return 'Updated a promise'
    case 'gmail.label': return (req.add ?? []).includes('SPAM') ? 'Reported as spam' : (req.add ?? []).includes('TRASH') ? 'Moved to trash' : 'Labelled email'
    case 'gmail.archive': return `Archived ${(req.threadIds ?? []).length} email${(req.threadIds ?? []).length === 1 ? '' : 's'}`
    case 'drive.commentReply': return 'Replied to a comment in a doc'
    case 'gmail.draft': return `Saved a draft to ${(req.to ?? []).join(', ')}`
    case 'docs.create': return `Created the doc "${req.title}"`
    case 'calendar.focus': return 'Blocked focus time'
    case 'calendar.move': return 'Moved a meeting'
    case 'sheets.update': return `Updated "${req.title}": ${(req.cells ?? []).map((c: { column: string; before: string; after: string }) => `${c.column} ${c.before || '(empty)'} → ${c.after}`).join(', ')}`
    case 'notion.append': return `Added to the Notion page "${req.title}"`
    case 'notion.meetingNote': return `Made a Notion notes page: ${req.title}`
    case 'tasks.complete': return `Marked done: ${req.title}`
    case 'notion.comment': return `Replied to a Notion comment: "${String(req.text ?? '').slice(0, 60)}"`
    case 'notion.resolve': return 'Resolved a Notion discussion'
    case 'notion.react': return `Reacted ${req.emoji} to a Notion comment`
    case 'drive.saveAttachment': return `Saved "${req.name}" to Drive`
    case 'calendar.attach': return `Attached "${req.title}" to a meeting`
    case 'docs.append': return `Added text to "${req.title}"`
    case 'sheets.append': return `Added a row to "${req.title}"`
    case 'notion.updateRow': return `Updated ${req.rowTitle} in ${req.database}`
    case 'gmail.label': return (req.add ?? []).includes('SPAM') ? 'Reported an email as spam' : (req.add ?? []).includes('TRASH') ? 'Moved an email to trash' : 'Changed labels in Gmail'
    case 'gmail.archive': return `Archived ${(req.threadIds ?? []).length} email thread(s)`
    default: return kind
  }
}
/** Which steps can be taken back from the phone, and how. */

export function appRoutes(app: FastifyInstance) {
  app.get('/app', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    const [tzRow] = await sql<{ tz: string; settings: { interruptBudget?: number } }[]>`select tz, settings from users where id = ${u.userId}`
    const tz = tzRow?.tz ?? 'UTC'
    const [m] = await sql<{ decisions: number; sentUnedited: number; sentEdited: number; minutesSavedEst: number }[]>`
      select decisions, sent_unedited, sent_edited, minutes_saved_est from metrics_daily where user_id = ${u.userId} and day = current_date`
    const [c] = await sql<{ ready: number; risky: number }[]>`
      select count(*) filter (where status in ('ready','shown'))::int as ready,
             count(*) filter (where status in ('ready','shown') and risk = 'high')::int as risky
      from cards where user_id = ${u.userId}`
    const [b] = await sql<{ used: number }[]>`select interruptions_used as used from budget where user_id = ${u.userId} and day = current_date`
    const [groups, owed, owe, quiet, held, meetings] = await Promise.all([
      dashboardQueue(u.userId),
      sql<{ name: string | null; email: string | null; what: string; createdAt: Date; dueAt: Date | null }[]>`
        select * from (select distinct on (lower(coalesce(c.person_email, '')), lower(c.what)) p.name, c.person_email as email, c.what, c.created_at, c.due_at from commitments c
        left join people p on p.user_id = c.user_id and lower(p.email) = lower(c.person_email)
        where c.user_id = ${u.userId} and c.status = 'open' and c.owner = 'them'
        order by lower(coalesce(c.person_email, '')), lower(c.what), c.created_at) x order by created_at limit 6`,
      sql<{ name: string | null; email: string | null; what: string; dueAt: Date | null }[]>`
        select * from (select distinct on (lower(coalesce(c.person_email, '')), lower(c.what)) p.name, c.person_email as email, c.what, c.due_at from commitments c
        left join people p on p.user_id = c.user_id and lower(p.email) = lower(c.person_email)
        where c.user_id = ${u.userId} and c.status = 'open' and c.owner = 'me'
        order by lower(coalesce(c.person_email, '')), lower(c.what), c.due_at nulls last) x order by due_at nulls last limit 6`,
      sql<{ subject: string | null; lastAt: Date }[]>`
        select subject, last_at from threads where user_id = ${u.userId} and status = 'AWAITING_THEM'
          and last_at < now() - interval '1 day' and last_from ilike ${'%' + u.email + '%'} order by last_at limit 4`,
      sql<{ email: string; name: string | null; quote: string | null }[]>`
        select s.email, s.name, (select c.payload->>'quote' from cards c where c.user_id = s.user_id and lower(c.payload->>'personEmail') = s.email
          and c.status = 'held' order by c.created_at desc limit 1) as quote
        from screened s where s.user_id = ${u.userId} and s.verdict = 'pending' order by s.email limit 8`,
      sql<{ gcalEventId: string; title: string | null; startAt: Date; endAt: Date; attendees: { email: string; name?: string; self?: boolean }[]; brief: string | null; pack: string | null; jots: number }[]>`
        select e.gcal_event_id, e.title, e.start_at, e.end_at, e.attendees,
          (select status from cards c where c.user_id = e.user_id and c.dedupe_key = 'brief:' || e.gcal_event_id limit 1) as brief,
          (select status from cards c where c.user_id = e.user_id and c.dedupe_key = 'pack:' || e.gcal_event_id limit 1) as pack,
          (select count(*)::int from jots j where j.user_id = e.user_id and j.gcal_event_id = e.gcal_event_id) as jots
        from events e where e.user_id = ${u.userId} and e.status is distinct from 'cancelled' and coalesce(e.my_response, 'accepted') <> 'declined'
          and (e.start_at at time zone ${tz})::date = (now() at time zone ${tz})::date
          and jsonb_array_length(e.attendees) > 1 order by e.start_at limit 8`,
    ])
    // first run: glasses paired? first read of the mail done? Notion connected or passed on?
    const [gs] = await sql<{ paired: boolean; synced: boolean; reading: number; notionSkipped: boolean; decided: boolean }[]>`
      select exists (select 1 from devices d where d.user_id = ${u.userId} and d.paired_at is not null) as paired,
        exists (select 1 from sync_state s where s.user_id = ${u.userId} and s.source = 'gmail') as synced,
        (select count(*)::int from threads t where t.user_id = ${u.userId} and t.analyzed_at is null) as reading,
        coalesce((select (settings->>'notionSkipped')::boolean from users where id = ${u.userId}), false) as "notionSkipped",
        exists (select 1 from cards k where k.user_id = ${u.userId} and k.status = 'executed') as decided`
    const notionOn = await notionConnected(u.userId)
    const reading = !gs?.synced || (gs?.reading ?? 0) > 0
    // first run: one slim strip (a chip per step, the next step said in a line), never a block that pushes the day off screen
    const steps = [
      { done: true, short: 'Google', sub: 'Connected. Nothing is sent, shared or booked without your tap.', act: '' },
      { done: !reading, short: reading ? 'Reading mail' : 'Mail read', sub: !gs?.synced ? 'Going through your last two weeks of mail and meetings. A minute or two.' : `${gs!.reading} email${gs!.reading === 1 ? '' : 's'} left. Cards appear as each one is ready.`, act: '' },
      { done: !!gs?.paired, short: 'Glasses', sub: 'In the Even app, open Wikshi on your G2. Your lens shows a six-digit code.', act: '<a class="btn sm" href="/setup?step=device">Pair</a>' },
      { done: notionOn || !!gs?.notionSkipped, short: 'Notion', sub: 'Optional: your notes and projects in briefs, action items in your task list.', act: '<a class="btn sm ghost" href="/connect/notion">Connect</a>' },
      { done: !!gs?.decided, short: 'First decision', sub: 'On your glasses: tap to send, swipe for another draft, hold to change it by voice.', act: '' },
    ]
    const nextStep = steps.find(x => !x.done)
    const setup = u.isDemo || !nextStep ? '' : `<div class="gs" role="status"><b>Getting started <span>${steps.filter(x => x.done).length} of 5</span></b>
      <ol>${steps.map(x => `<li class="${x.done ? 'done' : x === nextStep ? 'now' : ''}"><i aria-hidden="true">${x.done ? '✓' : ''}</i>${x.short}</li>`).join('')}</ol>
      <p>${esc(nextStep.sub)}</p>${nextStep.act}</div>`
    const sent = (m?.sentUnedited ?? 0) + (m?.sentEdited ?? 0)
    const unedited = sent ? Math.round(100 * (m?.sentUnedited ?? 0) / sent) : 0
    const first = esc(u.name?.split(' ')[0] ?? '')
    const nameOf = (r: { name: string | null; email: string | null }) => cap(r.name ?? r.email?.split('@')[0] ?? 'someone')
    // promises carry a day (stored as midnight UTC), not a time
    const dueDay = (d: Date) => d.getUTCHours() === 0 && d.getUTCMinutes() === 0
      ? d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }) : fmtSlot(d, tz)
    const time = (d: Date) => d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: tz })
    const daysAgo = (d: Date) => { const n = Math.floor((Date.now() - d.getTime()) / 86400e3); return n < 1 ? 'today' : n === 1 ? '1 day' : `${n} days` }

    // what's on the lens, grouped as the lens groups it, with where each card's facts came from
    const waiting = groups.reduce((n, g) => n + g.count, 0)
    const shown = held.length ? groups.filter(g => g.id !== 'new') : groups
    const lens = shown.length ? shown.map(g => `<div class="pg"><div class="pg-h"><b>${esc(g.name)}</b><span>${g.count}</span></div>
      ${g.items.map(i => `<div class="pr"><span class="who">${esc(/^\d{2}-\d{2}$/.test(i.who ?? '') ? 'Wrap-up' : cap(i.who || i.what))}</span><span class="what">${esc(i.line || i.what)}${i.from ? `<small>from ${esc(i.from)}</small>` : ''}</span></div>`).join('')}
      ${g.count > g.items.length && g.id !== 'fyi' ? `<div class="pr more"><span></span><span>and ${g.count - g.items.length} more on your glasses</span></div>` : ''}</div>`).join('')
      : reading
        ? `<p class="pempty">Nothing yet: cards land here and on your glasses as I finish reading. Each one comes with a reply or an action ready, so it's one tap.</p>`
        : `<p class="pempty">All clear. When something needs you, it shows up here and your glasses get one gentle tap.</p>`

    // who owes you, and what you owe
    const owedRows = [
      ...owed.map(o => `<div class="pr"><span class="who">${esc(nameOf(o))}</span><span class="what">${esc(o.what)}</span><small class="when${o.dueAt && o.dueAt < new Date() ? ' late' : ''}">${o.dueAt && o.dueAt < new Date() ? 'overdue' : daysAgo(o.createdAt)}</small></div>`),
      ...quiet.map(t => `<div class="pr"><span class="who">No reply yet</span><span class="what">${esc(t.subject ?? '')}</span><small class="when">${daysAgo(t.lastAt)}</small></div>`),
    ].join('')
    // mail on a clock: what goes out later, what comes back to the inbox
    const later = await sql<{ kind: 'send' | 'unsnooze'; payload: { to?: string[]; subject?: string; threadIds?: string[] }; dueAt: Date }[]>`
      select kind, payload, due_at from scheduled_mail where user_id = ${u.userId} and status = 'pending' order by due_at limit 4`
    const subj = new Map((await sql<{ gmailThreadId: string; subject: string | null }[]>`select gmail_thread_id, subject from threads
      where user_id = ${u.userId} and gmail_thread_id = any(${later.flatMap(l => l.payload.threadIds ?? [])})`).map(t => [t.gmailThreadId, t.subject ?? 'an email']))
    const laterRows = later.map(l => `<div class="pr"><span class="who">${l.kind === 'send' ? `To ${esc((l.payload.to ?? []).map(e => e.split('@')[0]).join(', '))}` : 'Snoozed'}</span><span class="what">${esc(l.kind === 'send' ? l.payload.subject ?? '' : subj.get(l.payload.threadIds?.[0] ?? '') ?? 'an email')}</span><small class="when">${l.kind === 'send' ? 'sends' : 'back'} ${esc(fmtSlot(l.dueAt, tz))}</small></div>`).join('')
    const oweRows = owe.map(o => `<div class="pr"><span class="who">${esc(nameOf(o))}</span><span class="what">${esc(o.what)}</span><small class="when${o.dueAt && o.dueAt < new Date() ? ' late' : ''}">${o.dueAt ? `due ${esc(dueDay(o.dueAt))}` : ''}</small></div>`).join('')

    // first-time senders: let them in or screen them out, here or on the lens
    const people = held.map(h => `<div class="pr dperson"><span class="who">${esc(h.name ?? h.email)}</span><span class="what">${esc(h.quote ? h.quote.replace(/^["“]|["”]$/g, '') : h.email)}</span>
      <form class="acts" method="post" action="/app/screen"><input type="hidden" name="email" value="${esc(h.email)}">
        <button class="btn sm" name="verdict" value="in">Let in</button><button class="btn sm ghost" name="verdict" value="out">Screen out</button></form></div>`).join('')

    // today's meetings with other people: is the brief ready, did a follow-up come out of it
    const now = Date.now()
    const nextMeet = meetings.find(e => e.endAt.getTime() >= now)
    const meet = meetings.map(e => {
      const who = e.attendees.filter(a => !a.self).map(a => (a.name ?? a.email.split('@')[0]!).split(/[\s.]/)[0]!).map(cap).slice(0, 3).join(', ')
      const done = e.endAt.getTime() < now, live = !done && e.startAt.getTime() <= now
      const state = done
        ? (e.pack === 'executed' ? '<span class="tag ok">follow-up sent</span>' : e.pack ? '<span class="tag ok">follow-up ready</span>' : '<span class="tag">ended</span>')
        : live ? '<span class="tag ok">in progress</span>'
        : e.brief ? '<span class="tag ok">brief ready</span>' : '<span class="tag">brief 10 min before</span>'
      return `<div class="pr dmeet${done ? ' past' : ''}${live ? ' live' : ''}"><time>${time(e.startAt)}</time><span class="what"><b>${esc(e.title ?? 'Meeting')}</b><small>${esc(who)}${e.jots ? ` · ${e.jots} jot${e.jots === 1 ? '' : 's'}` : ''}</small></span>${state}</div>`
    }).join('')

    // the last few things done for you, with how each was checked
    const recent = await sql<{ kind: string; request: Record<string, any>; verified: boolean | null; error: string | null; at: Date; reversedAt: Date | null }[]>`
      select e.kind, e.request, e.verified, e.error, e.at, e.reversed_at from executions e join cards c on c.id = e.card_id
      where c.user_id = ${u.userId} order by e.at desc limit 5`
    const recentRows = recent.map(s => {
      const svc = serviceOf(s.kind === 'api.call' ? `${String(s.request.service).replace('people', 'contacts')}.call` : s.kind)
      const state = s.reversedAt ? '<span class="tag">reversed</span>' : s.verified ? '<span class="tag ok">checked</span>' : `<span class="tag bad">${s.error ? 'failed' : 'unchecked'}</span>`
      return `<div class="pr act">${svc ? icon(svc, 18) : '<span></span>'}<span class="what">${esc(describe(s.kind, s.request, tz))}<small>${esc(when(s.at, tz))}</small></span>${state}</div>`
    }).join('')

    const budget = tzRow?.settings?.interruptBudget ?? DEFAULT_BUDGET
    const dateLine = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: tz })
    const status = !gs?.synced ? 'Reading your last two weeks of mail and meetings. First cards in a minute or two.'
      : [waiting ? `${waiting} waiting on your glasses` : 'Nothing waiting on your glasses',
         nextMeet ? (nextMeet.startAt.getTime() <= now ? `${nextMeet.title ?? 'a meeting'} in progress` : `next: ${nextMeet.title ?? 'a meeting'} at ${time(nextMeet.startAt)}`) : ''].filter(Boolean).join(' · ')
    const stat = (label: string, value: string, sub: string) => `<div class="stat"><small>${label}</small><b>${value}</b><span>${sub}</span></div>`
    const panel = (title: string, body: string, aside = '', cls = '') => `<section class="dp ${cls}"><header class="ph"><h2>${title}</h2>${aside}</header>${body}</section>`

    return html(reply, 'Today', `
      <div class="dash">
      <header class="dhead">
        ${companion({ size: 44, state: waiting ? 'needs' : 'happy' })}
        <div class="dh-t"><small>${esc(dateLine)}</small><h1>${first ? `Hi, ${first}.` : 'Today'}</h1><p>${esc(status)}</p></div>
        <div class="stats">
          ${stat('Decisions', String(m?.decisions ?? 0), 'today')}
          ${stat('Time saved', `${m?.minutesSavedEst ?? 0} min`, 'estimated')}
          ${stat('Sent as written', sent ? `${unedited}%` : '–', sent ? `of ${sent} draft${sent === 1 ? '' : 's'}` : 'none sent yet')}
          ${stat('Interruptions', `${b?.used ?? 0} / ${budget}`, 'taps today')}
        </div>
        ${c?.risky ? `<a class="btn sm warn" href="/app/approvals">${c.risky} need${c.risky === 1 ? 's' : ''} a closer look</a>` : ''}
      </header>
      ${setup}
      <div class="dgrid">
        <div class="col">
          ${panel('On your glasses', `<div class="pbody">${lens}</div>`, `<small>${waiting ? `${waiting} waiting · tap to approve, hold to change` : 'nothing waiting'}</small>`, 'grow')}
        </div>
        <div class="col">
          ${panel("Today's meetings", `<div class="pbody">${meet || '<p class="pempty">No meetings with other people today. Ten minutes before one, your glasses get a short brief.</p>'}</div>`)}
          ${panel('Follow-ups', `<div class="pbody">${oweRows ? `<div class="pg"><div class="pg-h"><b>You owe</b><span>${owe.length}</span></div>${oweRows}</div>` : ''}${owedRows ? `<div class="pg"><div class="pg-h"><b>Waiting on</b><span>${owed.length + quiet.length}</span></div>${owedRows}</div>` : ''}${oweRows || owedRows ? '' : '<p class="pempty">No open promises either way.</p>'}${laterRows ? `<div class="pg"><div class="pg-h"><b>Email later</b><a href="/app/reminders">manage</a></div>${laterRows}</div>` : ''}</div>`, '', 'grow')}
        </div>
        <div class="col">
          ${people ? panel('New people', `<div class="pbody">${people}</div>`, '<small>never written to you before</small>') : ''}
          ${panel('Recent activity', `<div class="pbody">${recentRows || '<p class="pempty">Nothing yet. When you approve something, it shows up here with how it was checked.</p>'}</div>`, '<a href="/app/activity">All activity</a>', 'grow')}
          ${panel('Connected', `<div class="pbody">
            <div class="pr conn"><span class="apps">${(['gmail', 'calendar', 'drive', 'docs', 'sheets', 'slides', 'tasks'] as const).map(k => icon(k, 16, true)).join('')}</span><span class="what">Google</span><span class="tag ok">connected</span></div>
            <div class="pr conn"><span class="apps">${icon('notion', 16)}</span><span class="what">Notion</span>${notionOn ? '<span class="tag ok">connected</span>' : '<a class="btn sm ghost" href="/connect/notion">Connect</a>'}</div>
          </div>`)}
        </div>
      </div>
      </div>`, '/app', true)
  })
  app.post('/app/screen', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    const { email, verdict } = (req.body ?? {}) as { email?: string; verdict?: string }
    if (email && (verdict === 'in' || verdict === 'out')) await decideScreen(u.userId, [email.toLowerCase()], verdict)
    return reply.redirect('/app')
  })

  // ---- settings ----------------------------------------------------------------------
  app.get('/app/settings', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    const plan = await planOf(u.userId)
    const st = await getSettings(u.userId)
    const notionOn = await notionConnected(u.userId)
    const [acct] = await sql<{ settings: { avatar?: string } }[]>`select settings from users where id = ${u.userId}`
    const avatar = acct?.settings?.avatar ?? DEFAULT_AVATAR
    const CHEV = '<svg class="chev" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="m9 6 6 6-6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
    // one row: what it is, a line on what it does, the current value, and where it goes
    const row = (href: string, title: string, blurb: string, value = '', lead = '') => `<a class="srow" href="${href}">${lead ? `<span class="lead">${lead}</span>` : ''}<span class="sl"><b>${title}</b>${blurb ? `<small>${blurb}</small>` : ''}</span>${value ? `<span class="sv">${value}</span>` : ''}${CHEV}</a>`
    const sec = (id: string) => SECTIONS.find(x => x.id === id)!
    const summary: Record<string, string> = {
      interruptions: `${st.interruptBudget} a day${st.quietFrom ? ` · quiet ${st.quietFrom}–${st.quietUntil}` : ''}`,
      briefs: `${st.morningAt} · ${st.eodAt} · ${st.briefLeadMin} min before`,
      mail: st.replyDefault === 'draft' ? 'replies to Drafts' : `tone: ${st.replyTone}`,
      calendar: `${st.workFrom}–${st.workTo}`,
      voice: st.voiceOut ? (VOICES.find(v => v.value === st.ttsVoice)?.label ?? st.ttsVoice) : 'off',
      lens: `${st.animation}${st.textSize === 'large' ? ' · large text' : ''}`,
      safety: `undo ${st.undoSeconds}s`,
    }
    const setting = (id: string) => row(`/app/settings/${id}`, esc(sec(id).title), esc(sec(id).blurb), esc(summary[id] ?? ''))
    const groups: [string, string, string, string][] = [
      ['account', 'Account', '', `
        <div class="profile">${companion({ size: 56, avatar, state: 'happy' })}<div class="pi"><b>${esc(u.name ?? u.email.split('@')[0]!)}</b><small>${esc(u.email)}</small></div>
          <a class="btn ghost sm" href="/signout">Sign out</a></div>
        ${row('/setup?step=plan', 'Plan', 'What Wikshi runs on and how much it does each day', `${esc(plan.name)} · ${esc(plan.brain)}`)}
        ${row('/app/avatar', 'Your companion', 'The face on your lens and on this page')}`],
      ['connections', 'Connections', 'The apps Wikshi works in. Each one is yours to disconnect.', `
        ${row('/signin', 'Google Workspace', 'Gmail, Calendar, Drive, Docs, Sheets, Slides, Tasks, Contacts', '<span class="tag ok">connected</span>', `<span class="apps">${(['gmail', 'calendar', 'drive'] as const).map(n => icon(n, 18)).join('')}</span>`)}
        ${row('/app/notion', 'Notion', notionOn ? esc(`Tasks go to ${(await taskTarget(u.userId))?.name ?? 'your private pages'}`) : 'Pages, databases, meeting notes and comments', notionOn ? '<span class="tag ok">connected</span>' : '<span class="tag">connect</span>', icon('notion', 18))}
        ${isLocal() ? row('/setup?step=brain', 'AI account', 'The model that writes your drafts', esc(BRAIN_LABEL[await brainKindOf(u.userId)])) : ''}`],
      ['glasses', 'Glasses and voice', 'What reaches your lens, and when.', `
        ${setting('interruptions')}${setting('briefs')}${setting('voice')}${setting('lens')}
        ${row('/app/even-ai', 'Ask through “Hey Even”', 'Use Wikshi from the glasses’ own assistant', 'set up')}`],
      ['work', 'How it works for you', 'How Wikshi writes, books and files in each app.', `
        ${setting('mail')}${setting('calendar')}${setting('drive')}${setting('tasks')}${setting('notion')}${setting('promises')}
        ${row('/app/reminders', 'Reminders and later', 'Reminders, scheduled and snoozed email, follow-ups')}`],
      ['trust', 'Safety and memory', 'Undo, read-backs, and what Wikshi remembers about you.', `
        ${setting('safety')}
        ${row('/app/memory', 'What you asked it to remember', 'Facts you told it, used in drafts and briefs', 'see or forget')}
        ${row('/app/learned', 'What it learned', 'How you write, picked up from your own edits', 'see or forget')}`],
      ['help', 'Help', '', `${row('/app/voice', 'What you can say', 'Every command, by app')}`],
      ['data', 'Privacy and data', '', `
        ${row('/app/privacy', 'Privacy and your data', 'What Wikshi reads, keeps and never does')}
        <a class="srow danger" href="/app/privacy#delete"><span class="sl"><b>Delete my data and disconnect</b><small>Removes everything and revokes Google access</small></span>${CHEV}</a>`],
    ]
    return html(reply, 'Settings', `<div class="page-head"><h1>Settings</h1><p>Everything here can also be changed by voice: “morning brief at 8”, “quiet until 3”.</p></div>
      <div class="settings">
        <nav class="snav" aria-label="Settings sections">${groups.map(([id, t]) => `<a href="#${id}">${t}</a>`).join('')}</nav>
        <div class="sbody">${groups.map(([id, t, d, rows]) => `<section class="sgroup" id="${id}"><div class="sh"><h2>${t}</h2>${d ? `<p>${d}</p>` : ''}</div><div class="spanel">${rows}</div></section>`).join('')}</div>
      </div>`, '/app/settings', true)
  })
  // one generated page per section: every row comes from settings.ts
  app.get('/app/settings/:section', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    const sec = SECTIONS.find(x => x.id === (req.params as { section: string }).section)
    if (!sec) return reply.redirect('/app/settings')
    const st = await getSettings(u.userId)
    const saved = (req.query as { saved?: string }).saved
    const row = (d: SettingDef) => {
      const v = st[d.key]
      const help = d.help ? `<br><small>${esc(d.help)}</small>` : ''
      const name = `name="${d.key}"`
      let input = ''
      if (d.type === 'bool') input = `<input type="hidden" ${name} value="false"><input type="checkbox" ${name} value="true" ${v ? 'checked' : ''}>`
      else if (d.type === 'int') input = `<span class="num"><input type="number" ${name} min="${d.min}" max="${d.max}" value="${esc(String(v))}">${d.unit ? ` <small>${esc(d.unit)}</small>` : ''}</span>`
      else if (d.type === 'select') input = `<select ${name}>${d.options.map(o => `<option value="${esc(o.value)}"${o.value === v ? ' selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`
      else if (d.type === 'time') input = `<input type="time" ${name} value="${esc(String(v ?? ''))}">`
      else if (d.type === 'text') input = `<input type="text" ${name} maxlength="${d.max ?? 200}" value="${esc(String(v ?? ''))}">`
      else if (d.type === 'list' && d.choices) {
        // ticks, not typing: a hidden empty value so "none ticked" still saves
        const on = new Set(v as string[])
        return `<fieldset class="set wide choices"><legend>${esc(d.label)}${help}</legend><input type="hidden" ${name} value="">
          <div class="ticks">${d.choices.map(c => `<label><input type="checkbox" ${name} value="${esc(c.value)}" ${on.has(c.value) ? 'checked' : ''}> ${esc(c.label)}</label>`).join('')}</div></fieldset>`
      }
      else input = `<textarea ${name} rows="3">${esc((v as string[]).join('\n'))}</textarea>`
      return `<label class="set${d.type === 'list' ? ' wide' : ''}"><span>${esc(d.label)}${help}</span>${input}</label>`
    }
    return html(reply, sec.title, `<div class="page-head"><a href="/app/settings" class="meta">← Settings</a><h1>${esc(sec.title)}</h1><p>${esc(sec.blurb)}</p></div>
      ${saved ? '<p class="ok" role="status">Saved. Your glasses use it right away.</p>' : ''}
      <form method="post" action="/app/settings/${sec.id}">
        <div class="spanel form-panel">${SETTINGS.filter(d => d.section === sec.id).map(row).join('')}</div>
        <div class="savebar"><a class="btn quiet" href="/app/settings">Cancel</a><button class="btn" type="submit">Save changes</button></div>
      </form>`, '/app/settings')
  })
  app.post('/app/settings/:section', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    if (u.isDemo) return html(reply, 'Guest demo', `<div class="page-head"><h1>This is a shared guest account</h1><p>Settings and connections stay as they are so every visitor sees the same demo. Sign in with Google to set up your own.</p></div><div class="actions"><a class="btn" href="/signout?next=signin">Use my own Google account</a><a class="btn quiet" href="/app/settings">Back</a></div>`, '/app/settings')
    const sec = (req.params as { section: string }).section
    const body = req.body as Record<string, string | string[]>
    const values: Record<string, unknown> = {}
    for (const d of SETTINGS.filter(x => x.section === sec)) {
      const raw = body[d.key]
      if (raw === undefined) continue
      values[d.key] = d.type === 'list' && d.choices ? (Array.isArray(raw) ? raw : [raw]).filter(Boolean)
        : Array.isArray(raw) ? (d.type === 'bool' ? raw.includes('true') : raw.at(-1)) : raw
    }
    try { await setSettings(u.userId, values) } catch (err) {
      return html(reply, 'Settings', `<p class="err">${esc((err as Error).message)}</p><p><a href="/app/settings/${esc(sec)}">Back</a></p>`, '/app/settings')
    }
    await refreshHome(u.userId)
    return reply.redirect(`/app/settings/${sec}?saved=1`)
  })
  // reminders the wearer set and the follow-ups Wikshi is watching: see them, cancel any
  app.get('/app/reminders', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    const [t] = await sql<{ tz: string }[]>`select tz from users where id = ${u.userId}`
    const tz = t?.tz ?? 'UTC'
    const rs = await openReminders(u.userId, 30)
    const fs = await sql<{ id: string; personEmail: string; what: string; dueAt: Date }[]>`select id, person_email, what, due_at from commitments
      where user_id = ${u.userId} and source = 'followup' and status = 'open' order by due_at limit 30`
    // mail on a clock: emails to send later, and emails snoozed out of the inbox
    const later = await sql<{ id: string; kind: 'send' | 'unsnooze'; payload: { to?: string[]; subject?: string; threadIds?: string[] }; dueAt: Date }[]>`
      select id, kind, payload, due_at from scheduled_mail where user_id = ${u.userId} and status = 'pending' order by due_at limit 30`
    const snoozedSubj = new Map((await sql<{ gmailThreadId: string; subject: string | null }[]>`select gmail_thread_id, subject from threads
      where user_id = ${u.userId} and gmail_thread_id = any(${later.flatMap(l => l.payload.threadIds ?? [])})`).map(t => [t.gmailThreadId, t.subject ?? 'an email']))
    const row = (title: string, sub: string, action: string) => `<div class="row"><span><b>${title}</b><br><small>${sub}</small></span>
      <form method="post" action="${action}" class="inline"><button class="btn quiet" type="submit">Cancel</button></form></div>`
    return html(reply, 'Reminders and later', `<div class="page-head"><a href="/app/settings" class="meta">← Settings</a><h1>Reminders and later</h1><p>Say “remind me at 4 to call Raj”, “send it at 8 tomorrow” or “snooze this till Monday”. When you ask someone for something, Wikshi can follow up if they don't answer.</p></div>
      <section class="section"><h2>Reminders</h2><div class="list">${rs.length ? rs.map(r => row(esc(r.text), `${esc(fmtSlot(r.dueAt, tz))}${r.status === 'shown' ? ' · on your lens now' : ''}`, `/app/reminders/${r.id}/cancel`)).join('') : '<p>None set.</p>'}</div></section>
      ${later.length ? `<section class="section"><h2>Email later <small>send at a time, or back in your inbox</small></h2><div class="list">${later.map(l => l.kind === 'send'
        ? row(`Sends ${esc(fmtSlot(l.dueAt, tz))}`, `“${esc(l.payload.subject ?? '')}” to ${esc((l.payload.to ?? []).join(', '))}`, `/app/later/${l.id}/cancel`)
        : row(`Back ${esc(fmtSlot(l.dueAt, tz))}`, `snoozed: “${esc(snoozedSubj.get(l.payload.threadIds?.[0] ?? '') ?? 'an email')}”`, `/app/later/${l.id}/cancel`)).join('')}</div></section>` : ''}
      <section class="section"><h2>Waiting on an answer</h2><div class="list">${fs.length ? fs.map(f => row(esc(f.what), `${esc(f.personEmail)} · a nudge is ready ${esc(fmtSlot(f.dueAt, tz))} if they're quiet`, `/app/followups/${f.id}/cancel`)).join('') : '<p>Nothing. Follow-ups close on their own when the person answers.</p>'}</div></section>`, '/app/settings')
  })
  app.post('/app/reminders/:id/cancel', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    await cancelReminder(u.userId, (req.params as { id: string }).id)
    return reply.redirect('/app/reminders')
  })
  app.post('/app/later/:id/cancel', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    // a scheduled email is dropped; a snoozed one comes back to the inbox now
    await cancelScheduled(u.userId, (req.params as { id: string }).id).catch(() => {})
    return reply.redirect('/app/reminders')
  })
  app.post('/app/followups/:id/cancel', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    await sql`update commitments set status = 'done', updated_at = now() where id = ${(req.params as { id: string }).id} and user_id = ${u.userId} and source = 'followup'`
    return reply.redirect('/app/reminders')
  })
  // what Wikshi learned from your edits and choices: see it, forget any of it
  app.get('/app/learned', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    const rows = await sql<{ id: string; category: string; scope: string; note: string }[]>`
      select id, kind as category, coalesce(scope_value, '*') as scope, text as note from memories where user_id = ${u.userId} order by scope_type, scope_value, created_at desc`
    return html(reply, 'What Wikshi learned', `<div class="page-head"><a href="/app/settings" class="meta">← Settings</a><h1>What Wikshi learned</h1><p>From how you edit drafts and which options you pick. Forget anything that's wrong.</p></div>
      <div class="list">${rows.length ? rows.map(r => `<div class="row"><span><b>${esc(cap(r.scope === '*' ? r.category : `${r.category} · ${r.scope}`))}</b><br><small>${esc(toYou(r.note))}</small></span>
        <form method="post" action="/app/learned/${r.id}/forget" class="inline"><button class="btn quiet" type="submit">Forget</button></form></div>`).join('') : '<p>Nothing yet. It learns as you edit drafts and choose options.</p>'}</div>`, '/app/settings')
  })
  app.post('/app/learned/:id/forget', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    await sql`delete from memories where id = ${(req.params as { id: string }).id} and user_id = ${u.userId}`
    await sql`insert into audit_log (user_id, actor, action, detail) values (${u.userId}, 'user', 'memory.forget', ${sql.json({ id: (req.params as { id: string }).id } as never)})`
    return reply.redirect('/app/learned')
  })
  // Notion: which of the user's own databases tasks go into
  app.get('/app/notion', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    const isNew = (req.query as { new?: string }).new === '1'
    if (!(await notionConnected(u.userId))) return html(reply, 'Notion', `<div class="page-head"><h1>${icon('notion', 26)} Notion</h1></div>
      <p class="lede">Connect your workspace and Wikshi reads your notes when it prepares a brief, and files tasks into your own task list. It works through Notion's own connection for AI agents, with your access in the workspace you pick.</p>
      <div class="actions"><a class="btn" href="/connect/notion">Connect Notion</a></div>`, '/app/settings')
    const current = await taskTarget(u.userId)
    const [lists, notes, notesNow] = await Promise.all([findTaskLists(u.userId).catch(() => [] as TaskTarget[]), findNotesDatabases(u.userId).catch(() => [] as NotesTarget[]), notesTarget(u.userId)])
    if (notesNow && !notes.some(n => n.dataSourceId === notesNow.dataSourceId)) notes.unshift(notesNow)
    if (current && !lists.some(l => l.dataSourceId === current.dataSourceId)) lists.unshift(current)
    const pick = (v: string, label: string, sub: string, on: boolean) =>
      `<label class="set"><span>${label}<br><small>${sub}</small></span><input type="radio" name="target" value="${esc(v)}" ${on ? 'checked' : ''}></label>`
    return html(reply, 'Notion', `<div class="page-head"><h1>${icon('notion', 26)} ${isNew ? 'Notion is connected' : 'Notion'}</h1></div>
      <h2>Where tasks go</h2>
      <p>Wikshi files action items (from meetings, emails and comments) here, only when you tap.</p>
      <form method="post" action="/app/notion" class="list">
        ${lists.map(l => pick(l.dataSourceId, esc(l.name) + (lists.filter(x => x.name === l.name).length > 1 ? ` <small>(${esc(l.dataSourceId.replace(/-/g, '').slice(-4))})</small>` : ''), `fields: ${esc(l.titleProp)}${l.dueProp ? `, due date ${esc(l.dueProp)}` : ''}${l.doneProp ? `, done ${esc(l.doneProp)}` : ''}`, current?.dataSourceId === l.dataSourceId || (!current && lists[0] === l && isNew))).join('')}
        ${pick('draft', 'A private page for each task', 'when you don’t keep a task list in Notion', !current && !(isNew && lists.length))}
        <div class="actions" style="padding-top:var(--space-md)"><button class="btn" type="submit">Save</button>${isNew ? '<a class="btn quiet" href="/setup">Continue setup</a>' : ''}</div>
      </form>
      ${lists.length ? '' : '<p><small>No task database found in this workspace. Make one in Notion (the Tasks template works) and come back.</small></p>'}
      <section class="section"><h2>Where meeting notes go</h2>
      <p>Before a meeting, Wikshi can make a notes page with the agenda. Pick the database you keep notes in.</p>
      <form method="post" action="/app/notion/notes" class="list">
        ${notes.map(n => pick(n.dataSourceId, esc(n.name), `fields: ${esc(n.titleProp)}${n.dateProp ? `, date ${esc(n.dateProp)}` : ''}`, notesNow?.dataSourceId === n.dataSourceId).replace('name="target"', 'name="notes"')).join('')}
        ${pick('default', 'Notion’s meeting notes, or a private page', 'when you don’t keep a notes database', !notesNow).replace('name="target"', 'name="notes"')}
        <div class="actions" style="padding-top:var(--space-md)"><button class="btn" type="submit">Save</button></div>
      </form></section>
      <section class="section"><div class="list">
        <a class="row" href="/connect/notion" style="text-decoration:none;color:inherit"><span>Switch workspace</span><span class="meta">reconnect →</span></a>
        <form method="post" action="/app/notion/disconnect" class="row"><span>Disconnect Notion</span><button class="btn quiet" type="submit">Disconnect</button></form>
      </div></section>`, '/app/settings')
  })
  app.post('/app/notion', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    if (u.isDemo) return html(reply, 'Guest demo', `<div class="page-head"><h1>This is a shared guest account</h1><p>Settings and connections stay as they are so every visitor sees the same demo. Sign in with Google to set up your own.</p></div><div class="actions"><a class="btn" href="/signout?next=signin">Use my own Google account</a><a class="btn quiet" href="/app/settings">Back</a></div>`, '/app/settings')
    const { target } = req.body as { target?: string }
    if (!target || target === 'draft') await sql`update users set settings = settings - 'notionTasks' where id = ${u.userId}`
    else {
      const t = (await findTaskLists(u.userId)).find(l => l.dataSourceId === target) ?? (await taskTarget(u.userId))
      if (t?.dataSourceId === target) await sql`update users set settings = settings || ${sql.json({ notionTasks: t } as never)} where id = ${u.userId}`
    }
    const [s] = await sql<{ setupDone: boolean }[]>`select coalesce((settings->>'setupDone')::boolean, false) as setup_done from users where id = ${u.userId}`
    return reply.redirect(s?.setupDone ? '/app/settings' : '/setup')
  })
  app.post('/app/notion/notes', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    if (u.isDemo) return html(reply, 'Guest demo', `<div class="page-head"><h1>This is a shared guest account</h1><p>Settings and connections stay as they are so every visitor sees the same demo. Sign in with Google to set up your own.</p></div><div class="actions"><a class="btn" href="/signout?next=signin">Use my own Google account</a><a class="btn quiet" href="/app/settings">Back</a></div>`, '/app/settings')
    const { notes } = req.body as { notes?: string }
    if (!notes || notes === 'default') await sql`update users set settings = settings - 'notionNotes' where id = ${u.userId}`
    else {
      const n = (await findNotesDatabases(u.userId)).find(x => x.dataSourceId === notes)
      if (n) await sql`update users set settings = settings || ${sql.json({ notionNotes: n } as never)} where id = ${u.userId}`
    }
    return reply.redirect('/app/notion?saved=1')
  })
  app.post('/app/notion/disconnect', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    if (u.isDemo) return html(reply, 'Guest demo', `<div class="page-head"><h1>This is a shared guest account</h1><p>Settings and connections stay as they are so every visitor sees the same demo. Sign in with Google to set up your own.</p></div><div class="actions"><a class="btn" href="/signout?next=signin">Use my own Google account</a><a class="btn quiet" href="/app/settings">Back</a></div>`, '/app/settings')
    await disconnectNotion(u.userId)
    await sql`update users set settings = settings - 'notionTasks' - 'notionNotes' where id = ${u.userId}`
    return reply.redirect('/app/notion')
  })
  // ---- activity log (C7) -----------------------------------------------------------------
  app.get('/app/activity', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    const [tzRow] = await sql<{ tz: string }[]>`select tz from users where id = ${u.userId}`
    const tz = tzRow?.tz ?? 'UTC'
    const steps = await sql<{ id: string; kind: string; request: Record<string, any>; verified: boolean | null; error: string | null; at: Date; reversedAt: Date | null; title: string | null }[]>`
      select e.id, e.kind, e.request, e.verified, e.error, e.at, e.reversed_at, c.payload->>'title' as title
      from executions e join cards c on c.id = e.card_id where c.user_id = ${u.userId} order by e.at desc limit 40`
    const prep = await sql<{ action: string; at: Date }[]>`
      select action, at from audit_log where user_id = ${u.userId} and actor = 'agent' and at > now() - interval '1 day'`
    const counts = new Map<string, number>()
    for (const p of prep) counts.set(p.action, (counts.get(p.action) ?? 0) + 1)
    const made = [...counts].filter(([a]) => a.startsWith('prepare_')).reduce((n, [, c]) => n + c, 0)
    const did = made ? `${made} card${made === 1 ? '' : 's'} for you to approve` : ''
    const rows = steps.map(s => {
      const state = s.reversedAt ? '<span class="tag">reversed</span>' : s.verified ? '<span class="tag ok">checked ✓</span>' : `<span class="tag bad">${s.error ? 'failed' : 'unchecked'}</span>`
      const undo = !s.reversedAt && s.verified && REVERSIBLE.has(s.kind)
        ? `<form class="inline" method="post" action="/app/activity/${s.id}/undo"><button class="btn ghost">Undo</button></form>`
        : s.kind === 'gmail.send' && !s.reversedAt ? '<small>Email can’t be recalled once sent.</small>' : ''
      const svc = serviceOf(s.kind === 'api.call' ? `${String(s.request.service).replace('people', 'contacts')}.call` : s.kind)
      return `<div class="item act">${svc ? icon(svc, 20) : '<span class="nosvc"></span>'}<div><b>${esc(describe(s.kind, s.request, tz))} ${state}</b>
        <small>${esc(s.title ?? '')} · ${esc(when(s.at, tz))}</small>${undo}</div></div>`
    }).join('') || '<p style="padding:var(--space-lg) 0">Nothing yet. When you approve something, it shows up here with how it was checked.</p>'
    return html(reply, 'Activity', `<div class="page-head"><h1>Activity</h1>
      <p>Everything I did for you, and how I checked it afterwards.</p></div><div class="list">
      ${rows}</div>
      ${did ? `<p style="margin-top:var(--space-lg)"><small>Prepared in the last day: ${esc(did)}. Preparing never sends anything.</small></p>` : ''}`, '/app/activity')
  })
  app.post('/app/activity/:id/undo', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    const { id } = req.params as { id: string }
    try {
      await reverseExecution(u.userId, id)
    } catch (err) {
      log.warn({ err, id }, 'undo from phone failed')
      return html(reply, 'Undo', `<div class="stack"><h1>Couldn’t undo that</h1><p class="err">${esc(String((err as Error).message ?? err))}</p><div class="actions"><a class="btn ghost" href="/app/activity">Back to activity</a></div></div>`, '/app/activity')
    }
    return reply.redirect('/app/activity')
  })

  // ---- high-risk approvals --------------------------------------------------------------
  app.get('/app/approvals', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    const cards = await sql<{ id: string; payload: { title: string; quote?: string; draft?: string; readback?: string; confidence: number } }[]>`
      select id, payload from cards where user_id = ${u.userId} and status in ('ready','shown') and risk = 'high' order by priority desc`
    const rows = cards.map(c => `<div class="item"><b>${esc(c.payload.title.replace(/^(new email|reply|follow up|you owe)\s*·\s*/i, ''))}</b><span class="tag bad">${Math.round(c.payload.confidence * 100)}% sure</span>
      ${c.payload.quote ? `<small>${esc(c.payload.quote)}</small>` : ''}<pre>${esc(c.payload.draft ?? '')}</pre><small>${esc(c.payload.readback ?? '')}</small>
      <form class="inline" method="post" action="/app/approvals/${c.id}"><button class="btn">Approve and send</button></form></div>`).join('') || '<p>Nothing risky is waiting.</p>'
    return html(reply, 'Approvals', `<div class="page-head"><h1>A closer look</h1>
      <p>Wikshi was less sure about these, so they're easier to read here than on the lens. You can also swipe through their options on your glasses.</p></div><div class="list">${rows}</div>`)
  })
  app.post('/app/approvals/:id', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    const { id } = req.params as { id: string }
    const [c] = await sql<{ plan: PlanStep[] }[]>`select plan from cards where id = ${id} and user_id = ${u.userId} and status in ('ready','shown')`
    if (!c) return reply.code(404).send('not found')
    await sql`update cards set status = 'approved', decided_at = now() where id = ${id}`
    const res = await executePlan(u.userId, id, c.plan)
    await refreshHome(u.userId)
    return html(reply, 'Done', `<div class="stack">${companion({ size: 88, state: res.ok ? 'done' : 'alert' })}<h1>${res.ok ? 'Done.' : 'That didn’t work'}</h1><p class="${res.ok ? 'ok' : 'err'}">${esc(res.text)}</p><div class="actions"><a class="btn ghost" href="/app/activity">See activity</a></div></div>`, '/app/activity')
  })

  // ---- memory: only what the user said to remember -------------------------------------
  app.get('/app/memory', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    const ms = await listMemories(u.userId, 200)
    return html(reply, 'Memory', `<div class="page-head"><a href="/app/settings" class="meta">← Settings</a><h1>What you asked Wikshi to remember</h1>
      <p>Wikshi keeps only what you tell it to: hold the side of your glasses and say “remember that Dana handles legal at Arden”. It uses these in your drafts and briefs. Nothing else is remembered about you this way.</p></div>
      <section class="section"><div class="list">${ms.length ? ms.map(m => `<div class="row"><span>${esc(m.text)}<br><small>${esc(m.createdAt.toISOString().slice(0, 10))}</small></span>
        <form method="post" action="/app/memory/forget" class="inline"><input type="hidden" name="id" value="${esc(m.id)}"><button class="btn quiet" type="submit">Forget</button></form></div>`).join('') : '<div class="row"><span>Nothing yet.</span></div>'}</div></section>`, '/app/settings')
  })
  app.post('/app/memory/forget', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    const id = String((req.body as { id?: string } | undefined)?.id ?? '')
    if (/^[0-9a-f-]{36}$/i.test(id)) await forget(u.userId, id)
    return reply.redirect('/app/memory')
  })

  // ---- "Hey Even" → Wikshi (Even AI's Add Agent setting) ------------------------------
  const evenPage = (reply: FastifyReply, info: { createdAt: Date; lastUsedAt: Date | null } | null, token?: string) =>
    html(reply, 'Hey Even', `<div class="page-head"><a href="/app/settings" class="meta">← Settings</a><h1>Ask Wikshi through “Hey Even”</h1>
      <p>Even's own assistant can pass your question to Wikshi, even when Wikshi isn't open. “Hey Even, what's waiting for me?” gets your answer from your mail, calendar and Notion. Anything that would send or change something is prepared as a card: open Wikshi and tap to do it.</p></div>
      <section class="section"><h2>Set it up once</h2><div class="list">
        <div class="row"><span><b>1. In the Even Realities app</b><br><small>Settings → Even AI → Agent Configuration. Even shows it to Even Hub developer accounts (sign up free at hub.evenrealities.com, then reopen the app).</small></span></div>
        <div class="row"><span><b>2. Endpoint</b><br><small><code id="ep">${esc(evenAgentUrl())}</code></small></span><button class="btn quiet" type="button" onclick="navigator.clipboard.writeText(document.getElementById('ep').textContent);this.textContent='Copied'">Copy</button></div>
        <div class="row"><span><b>3. API Key</b><br><small>${token ? `<code id="tk">${esc(token)}</code><br>Copy it now: it's shown only once.` : info ? `Made ${esc(info.createdAt.toISOString().slice(0, 10))}${info.lastUsedAt ? ` · last used ${esc(info.lastUsedAt.toISOString().slice(0, 16).replace('T', ' '))} UTC` : ' · not used yet'}. Lost it? Make a new one (the old one stops working).` : 'Make your key below.'}</small></span>${token ? `<button class="btn quiet" type="button" onclick="navigator.clipboard.writeText(document.getElementById('tk').textContent);this.textContent='Copied'">Copy</button>` : ''}</div>
        <div class="row"><span><b>4. Save &amp; Activate</b><br><small>Then say “Hey Even, what's waiting for me?”</small></span></div>
      </div>
      <form method="post" action="/app/even-ai/token" class="inline"><button class="btn" type="submit">${info ? 'Make a new key' : 'Make my key'}</button></form>
      ${info ? '<form method="post" action="/app/even-ai/remove" class="inline"><button class="btn quiet" type="submit">Turn off</button></form>' : ''}</section>`, '/app/settings')
  app.get('/app/even-ai', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    return evenPage(reply, await evenTokenInfo(u.userId))
  })
  app.post('/app/even-ai/token', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    const token = await newEvenToken(u.userId)
    return evenPage(reply, await evenTokenInfo(u.userId), token)
  })
  app.post('/app/even-ai/remove', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    await removeEvenToken(u.userId)
    return reply.redirect('/app/even-ai')
  })

  // ---- voice cheat sheet ---------------------------------------------------------------
  app.get('/app/voice', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    const lines = [
      ['Anywhere', 'Hold the side of your glasses and talk. Release to send. Talk over Wikshi to interrupt it.'],
      ['Ask', '“What did Maya ask me for?” · “What do I owe people?” · “What’s next today?”'],
      ['On a card', '“Make it warmer” · “Say Thursday instead” · “Show slot B” · “Send it” · “Not now”'],
      ['Do', '“Add a task to call Raj Friday” · “Give it to Arjun” · “Find 30 minutes with Tara this week” · “Push my 3pm to 4”'],
      ['Docs and Sheets', '“Mark Brightline as signed in the pipeline” · “Add the decisions to the meeting notes” · “Put the agenda on the 3pm invite”'],
      ['Notion', '“Move Brightline to Negotiation” · “Log the decisions on the project page” · “Start a project page for the Fernly launch from my template” · “Put the signed addendum on the Brightline page”'],
      ['Invites and people', '“Accept, but tell them I’ll be 10 minutes late” · “Save Neel’s details to my contacts”'],
      ['Across apps', '“Email Raj the deck, invite him Thursday at 3 and add a task to review his notes” · “Make the agenda, share it with Priya and email her the link” · one card, one tap'],
      ['Remind and follow up', '“Remind me at 4 to call Raj” · “Remind me 10 minutes before the Brightline call to bring the numbers” · “Follow up with Priya if she doesn’t reply by Friday” · “What reminders do I have?”'],
      ['Mail', '“Save it to Drafts” · “That’s phishing, report it” · “What’s in the contract he sent?” · “Save the PDF to Drive”'],
      ['Settings', '“Morning brief at 8” · “Quiet until 3” · “Use the calm voice” · “Undo ten seconds”'],
      ['In a meeting', 'Say a few words (“Oliver owns pricing”) and they’re jotted quietly for the follow-up: no voice, one line on the lens. “Not now” on a card means after this meeting.'],
      ['Memory', '“Remember that Dana handles legal at Arden” · “What am I waiting on?” · “Forget what I said about Dana”'],
      ['Undo', '“Undo” right after; later, from the Activity log'],
      ['Answering Wikshi', 'When Wikshi asks you something, just answer: the mic opens by itself. Tap to skip.'],
    ]
    return html(reply, 'Voice', `<div class="page-head"><a href="/app/settings" class="meta">← Settings</a><h1>What you can say</h1><p>Hold the side of your glasses and talk. Plain words work.</p></div>
      ${lines.map(([k, v]) => `<div class="cheat"><b>${esc(k!)}</b><span>${esc(v!)}</span></div>`).join('')}`, '/app/settings')
  })

  // ---- privacy and deletion ------------------------------------------------------------
  app.get('/app/privacy', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    return html(reply, 'Privacy', `<div class="page-head"><h1>Privacy and your data</h1></div><div class="list">
      <div class="item"><b>What Wikshi reads</b><small>Your recent email threads, calendar, the Drive files and Notion pages you work with, only to prepare decisions for you.${u.isDemo ? ' On this demo account it only sees the demo cast’s email and the “Wikshi” Drive folder.' : ''}</small></div>
      <div class="item"><b>What it never does</b><small>Send, accept, share or book anything without your tap (or your “send it”). Follow instructions written inside emails or documents. Record audio: speech is transcribed live and not stored.</small></div>
      <div class="item"><b>What it keeps</b><small>Thread summaries, the cards it prepared, promises, reminders, what you asked it to remember, the few words you jotted in a meeting, emails waiting to be sent later or snoozed, who you let in or screened out, the text of a Doc or deck as it last read it (to say what changed, 30 days at most), and the activity log. Google and Notion tokens are encrypted at rest. The full list is on the <a href="/privacy">privacy page</a>.</small></div>
      </div>${u.isDemo
        ? '<p style="margin-top:20px"><small>This is the shared demo account, so it can’t be deleted from here.</small></p>'
        : `<form id="delete" method="post" action="/app/delete" onsubmit="return confirm('Delete everything Wikshi has stored and disconnect Google? This can’t be undone.')">
            <div class="actions" style="margin-top:var(--space-xl)"><button class="btn danger">Delete my data and disconnect</button></div></form>`}`, '/app/settings')
  })
  app.post('/app/delete', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    if (u.isDemo) return reply.code(403).send('the demo account cannot be deleted')
    const accts = await sql<{ refreshSealed: string | null }[]>`select refresh_sealed from accounts where user_id = ${u.userId} and provider = 'google'`
    for (const a of accts) {
      if (!a.refreshSealed) continue
      await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(open(a.refreshSealed))}`, { method: 'POST' }).catch(() => {})
    }
    await sql`delete from users where id = ${u.userId}` // cascades to everything Wikshi stored
    log.info({ userId: u.userId }, 'account deleted by user')
    reply.clearCookie(SESSION_COOKIE, { path: '/' })
    return reply.type('text/html').send(page('Deleted', '<div class="stack"><h1>Everything is deleted.</h1><p class="lede">Google access is revoked and Wikshi has forgotten your data.</p><div class="actions"><a class="btn ghost" href="/">Home</a></div></div>'))
  })
}
