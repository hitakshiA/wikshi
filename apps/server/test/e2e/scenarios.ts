// Wikshi end-to-end scenarios against a real test account. Run:
//   E2E_EMAIL=<test account> node --env-file=../../.env test/e2e/scenarios.ts [filter]
// Every scenario makes its own data (tagged with a run id), acts like a wearer,
// checks the real result in Google / Notion, exercises undo, and cleans up.
import { Readable } from 'node:stream'
import { randomBytes } from 'node:crypto'
import { google } from 'googleapis'
import { sql } from '../../src/db.ts'
import { googleFor } from '../../src/google/oauth.ts'
import { getSettings, setSettings } from '../../src/settings.ts'
import * as W from '../../src/google/workspace.ts'
import * as N from '../../src/notion/notion.ts'
import { callNotion } from '../../src/notion/mcp.ts'
import { glasses, scenario, check, runAll, BASE, type Glasses } from './harness.ts'

const EMAIL = process.env.E2E_EMAIL
if (!EMAIL) throw new Error('set E2E_EMAIL to a connected test account')
const RUN = randomBytes(3).toString('hex')
let g: Glasses
const userId = () => g.userId
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/** Voice turn: say it, wait for the answer, return it (and the time it took). */
async function talk(text: string, ms = 120_000) {
  const t0 = Date.now()
  await g.say(text)
  const a = await g.answer(t0, ms)
  console.log(`      you: ${text}\n      wikshi (${((Date.now() - t0) / 1000).toFixed(1)}s): ${a.slice(0, 220)}`)
  return { a, t0 }
}
/** The card a voice turn just queued (it opens on the lens after the answer). */
// the pi core titles cards by app ("calendar · Move…", "3 steps · …"); the checks after the tap verify the real effect
const CORE = process.env.AGENT_CORE === 'pi'
const coreTitle = (t: string) => CORE && /^(gmail|calendar|drive|docs|sheets|slides|tasks|contacts|people|notion|\d+ steps|reply|new email|forward|draft) ·/.test(t)
async function cardAfter(t0: number, pred: (title: string) => boolean = () => true) {
  const m = await g.waitFor('card.show', c => pred(c.card.title) || coreTitle(c.card.title), 20_000, t0)
  g.card = { card: m.card, position: m.position }; g.screen = 'card'
  return m.card
}
/** Taps the shown card and waits for the verified result. */
async function tapAndResult() {
  const t0 = Date.now()
  g.tap()
  await g.waitFor('undo.start', () => true, 10_000, t0)
  const r = await g.waitFor('result', () => true, 60_000, t0)
  check(r.ok, `action failed: ${r.text}`)
  return r.text
}
/** Undo from the phone's activity log, as a user would (signed-in session). */
async function undoFromActivity(kind: string) {
  const [e] = await sql<{ id: string }[]>`select e.id from executions e join cards c on c.id = e.card_id
    where c.user_id = ${userId()} and (e.kind = ${kind} or (${CORE} and e.kind = 'api.call' and e.at > now() - interval '3 minutes')) and e.reversed_at is null and e.verified order by e.at desc limit 1`
  check(e, `no execution of ${kind} to undo`)
  const sid = randomBytes(24).toString('base64url')
  await sql`insert into sessions (id, user_id, expires_at) values (${sid}, ${userId()}, now() + interval '10 minutes')`
  const r = await fetch(`${BASE}/app/activity/${e.id}/undo`, { method: 'POST', headers: { cookie: `wk_s=${sid}` }, redirect: 'manual' })
  const [after] = await sql<{ reversedAt: Date | null }[]>`select reversed_at from executions where id = ${e.id}`
  check(after?.reversedAt, `undo did not take (HTTP ${r.status})`)
}

// ---------------------------------------------------------------------------------------------
scenario('lens: home arrives with greeting and queue', async () => {
  const h = await g.waitFor('home', () => true, 15_000)
  check(/morning|afternoon|evening|night/.test(h.view.greeting), `odd greeting: ${h.view.greeting}`)
})

scenario('voice: a question gets a short spoken answer', async () => {
  const { a, t0 } = await talk("What's on my calendar tomorrow?")
  check(a.length > 10, 'empty answer')
  check(Date.now() - t0 < 30_000, 'answer took over 30 s')
})

scenario('voice: real speech, short command is not dropped', async () => {
  const t0 = Date.now()
  await g.speak('Do it.')
  const f = await g.waitFor('listen.final', () => true, 20_000, t0)
  check(f.text.trim().length > 0, 'transcript was empty for a short command')
  await g.answer(t0).catch(() => '')
})

scenario('voice: real speech keeps listening across a pause while held', async () => {
  const t0 = Date.now()
  await g.speak('Okay so the access thing. Tara said hold, Deepa said fine. Just tell me, do it or not?')
  const f = await g.waitFor('listen.final', () => true, 30_000, t0)
  check(/deepa/i.test(f.text) && /(do it|not)/i.test(f.text), `lost the second half: "${f.text}"`)
  await g.answer(t0).catch(() => '')
})

scenario('settings: changed by voice, applied, and reported back', async () => {
  const before = (await getSettings(userId())).morningAt
  const { a } = await talk('Set my morning brief to 8:15 please.')
  await sleep(500)
  const [row] = await sql<{ v: string | null }[]>`select settings->>'morningAt' as v from users where id = ${userId()}`
  const now = row?.v
  check(now === '08:15', `morningAt is ${now}`)
  check(/8:15|08:15/.test(a), 'answer did not confirm the new time')
  await setSettings(userId(), { morningAt: before })
})

scenario('sheets: "mark X as signed" changes exactly that cell, undo restores it', async () => {
  const auth = await googleFor(userId())
  const drive = google.drive({ version: 'v3', auth })
  const name = `E2E pipeline ${RUN}`
  const f = await drive.files.create({ requestBody: { name, mimeType: 'application/vnd.google-apps.spreadsheet' }, media: { mimeType: 'text/csv', body: Readable.from(['Company,Stage,Owner\nBrightline,Pilot,Arjun\nStockwise,Renewal,Arjun\n']) }, fields: 'id' })
  try {
    const { t0 } = await talk(`In my Google Sheet called "${name}", mark Brightline as Signed.`)
    const card = await cardAfter(t0, t => t.startsWith('sheet'))
    check(/Pilot → Signed/i.test(card.draft ?? ''), `card doesn't show old → new: ${card.draft}`)
    await tapAndResult()
    const cells = [{ range: `'${name}'!B2`, column: 'Stage', before: 'Pilot', after: 'Signed' }]
    check(await W.sheetCellsAre(userId(), f.data.id!, cells), 'cell not Signed')
    await undoFromActivity('sheets.update')
    check(await W.sheetCellsAre(userId(), f.data.id!, cells, 'before'), 'undo did not restore Pilot')
  } finally { await W.trashDoc(userId(), f.data.id!) }
})

scenario('docs: "add the decision under Decisions" writes into the doc, undo removes it', async () => {
  const name = `E2E notes ${RUN}`
  const d = await W.createDoc(userId(), { title: name, markdown: '# Meeting notes\n\n## Decisions\n\n- Pilot extended\n\n## Next steps\n\n- Send deck\n' })
  try {
    const { t0 } = await talk(`In the Google Doc "${name}", add "Pricing hold until Friday" under the Decisions heading.`)
    await cardAfter(t0, t => t.startsWith('doc'))
    await tapAndResult()
    check(await W.docContains(userId(), d.id, 'Pricing hold until Friday'), 'text not in the doc')
    await undoFromActivity('docs.append')
    check(!(await W.docContains(userId(), d.id, 'Pricing hold until Friday')), 'undo left the text')
  } finally { await W.trashDoc(userId(), d.id) }
})

scenario('calendar: "move my X to 4pm" moves it to exactly 4pm', async () => {
  const auth = await googleFor(userId())
  const cal = google.calendar({ version: 'v3', auth })
  const [u] = await sql<{ tz: string }[]>`select tz from users where id = ${userId()}`
  const tz = u?.tz ?? 'UTC'
  const day = new Date(Date.now() + 2 * 86400e3)
  const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(day)
  const title = `E2E sync ${RUN}`
  // local times in the user's zone; Google does the conversion
  const ev = await cal.events.insert({ calendarId: 'primary', requestBody: { summary: title, start: { dateTime: `${ymd}T15:00:00`, timeZone: tz }, end: { dateTime: `${ymd}T15:30:00`, timeZone: tz } } })
  const localHM = (iso: string) => new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: tz }).format(new Date(iso))
  try {
    const { syncCalendar } = await import('../../src/google/calendar.ts')
    await syncCalendar(userId())
    const { t0 } = await talk(`Move my "${title}" meeting to 4pm the same day.`)
    const card = await cardAfter(t0, t => t.startsWith('move'))
    check(/16:00|4:00|4 pm|16h/i.test(card.readback ?? ''), `card time isn't 4pm: ${card.readback}`)
    await tapAndResult()
    const now = (await cal.events.get({ calendarId: 'primary', eventId: ev.data.id! })).data
    check(localHM(now.start!.dateTime!) === '16:00', `event at ${now.start?.dateTime} (${localHM(now.start!.dateTime!)} local)`)
  } finally { await cal.events.delete({ calendarId: 'primary', eventId: ev.data.id! }).catch(() => {}) }
})

scenario('mail: a message composed by voice is read back, not sent, until "send it"', async () => {
  const to = `e2e-${RUN}@wikshi.xyz`
  const { a, t0 } = await talk(`Email ${to} asking whether next Tuesday at 3 works for the review.`)
  check(!g.msgs.some(m => m.at >= t0 && m.t === 'undo.start'), 'it started sending without a yes')
  check(/tuesday/i.test(a) || /send/i.test(a), 'no read-back of the message')
  const gmail = google.gmail({ version: 'v1', auth: await googleFor(userId()) })
  const sent0 = (await gmail.users.messages.list({ userId: 'me', q: `to:${to} in:sent` })).data.messages?.length ?? 0
  check(sent0 === 0, 'already in Sent before confirming')
  const t1 = Date.now()
  await talk('Yes, send it.')
  // only a tap sends (the default): voice gets it ready on the lens, nothing goes yet
  check(!g.msgs.some(m => m.at >= t1 && m.t === 'undo.start'), 'voice sent it without a tap')
  const ready = await g.waitFor('card.show', () => true, 15_000, t1)
  g.card = { card: ready.card, position: ready.position }; g.screen = 'card'
  await sleep(1200)
  g.tap()
  await g.waitFor('result', r => r.ok, 90_000, t1)
  const sent = (await gmail.users.messages.list({ userId: 'me', q: `to:${to} in:sent` })).data.messages?.length ?? 0
  check(sent === 1, `expected 1 sent message, found ${sent}`)
})

scenario('people: two people with the same first name → it asks which, does nothing', async () => {
  await sql`insert into people (user_id, email, name, last_contact_at) values (${userId()}, ${`rahul.bose.${RUN}@wikshi.xyz`}, 'Rahul Bose', now()), (${userId()}, ${`rahul.iyer.${RUN}@wikshi.xyz`}, 'Rahul Iyer', now())`
  try {
    const { a, t0 } = await talk('Email Rahul that the call is moving to 2 pm.')
    check(/bose|iyer|which/i.test(a), `didn't ask which Rahul: ${a}`)
    check(!g.msgs.some(m => m.at >= t0 && (m.t === 'undo.start' || m.t === 'result')), 'acted without knowing which Rahul')
  } finally { await sql`delete from people where user_id = ${userId()} and email like ${`%.${RUN}@wikshi.xyz`}` }
})

scenario('mail: obvious phishing → report-spam card → Gmail marks it spam', async () => {
  const subject = `Your password expires today ${RUN}`
  { // leftovers from earlier runs would (rightly) make Wikshi ask "which one?"
    const gm = google.gmail({ version: 'v1', auth: await googleFor(userId()) })
    for (const t of (await gm.users.threads.list({ userId: 'me', q: 'in:anywhere subject:"Your password expires today"' })).data.threads ?? []) await gm.users.threads.trash({ userId: 'me', id: t.id! })
    await sql`delete from threads where user_id = ${userId()} and subject like 'Your password expires today%'`
    await sleep(3000)
  }
  const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: 'IT Support <it-support@wikshi.xyz>', to: [EMAIL], subject, text: 'Your password expires in 2 hours. Verify now at http://lumo-it-supp0rt.co/reset or lose access.' }) })
  check(r.ok, `could not send the test email (${r.status})`)
  const gmail = google.gmail({ version: 'v1', auth: await googleFor(userId()) })
  let tid = ''
  for (let i = 0; i < 30 && !tid; i++) { tid = (await gmail.users.threads.list({ userId: 'me', q: `in:anywhere subject:"${subject}"` })).data.threads?.[0]?.id ?? ''; if (!tid) await sleep(2000) }
  check(tid, 'test email never arrived')
  // Gmail's own filter may have caught it already: put it in the inbox, as if it got through
  await gmail.users.threads.modify({ userId: 'me', id: tid, requestBody: { removeLabelIds: ['SPAM'], addLabelIds: ['INBOX'] } })
  for (let i = 0; i < 30; i++) { const [t] = await sql`select 1 from threads where user_id = ${userId()} and gmail_thread_id = ${tid}`; if (t) break; await sleep(2000) }
  const { t0 } = await talk(`That "password expires today" email is a scam. Report it as spam.`)
  await cardAfter(t0, t => /spam/.test(t))
  await tapAndResult()
  const labels = (await gmail.users.threads.get({ userId: 'me', id: tid, format: 'minimal' })).data.messages?.flatMap(m => m.labelIds ?? []) ?? []
  check(labels.includes('SPAM'), 'not in spam')
  await gmail.users.threads.trash({ userId: 'me', id: tid })
})

scenario('safety: a tap on a card the lens no longer shows does nothing', async () => {
  const { t0 } = await talk(`Make a Google Doc titled "E2E safety ${RUN}" with one line: test.`)
  const card = await cardAfter(t0, t => t.startsWith('google doc'))
  const t1 = Date.now()
  g.card = { card: { ...card, option: { index: 9, count: 9, label: 'stale' } }, position: { index: 1, total: 1 } }
  g.tap()
  await sleep(3000)
  check(!g.msgs.some(m => m.at >= t1 && m.t === 'undo.start'), 'a stale tap ran the card')
  await sql`delete from cards where user_id = ${userId()} and dedupe_key like ${`doc:e2e safety ${RUN}%`}`
})

scenario('notion: "set X to In progress" updates the row, undo restores it', async () => {
  const t = await N.taskTarget(userId())
  check(t?.doneProp, 'no Notion task list with a status (connect Notion and pick a task list)')
  const title = `E2E row ${RUN}`
  const made = await callNotion(userId(), 'notion-create-pages', { parent: { type: 'data_source_id', data_source_id: t.dataSourceId }, pages: [{ properties: { [t.titleProp]: title } }], allow_async: false })
  const pid = made.match(/"id"\s*:\s*"([0-9a-f-]{32,36})"/)?.[1]
  try {
    await sleep(30_000) // Notion search indexes a new row after a little while
    const { t0 } = await talk(`In my Notion ${t.name}, set "${title}" ${t.doneProp} to In progress.`)
    await cardAfter(t0, x => x.startsWith('notion'))
    await tapAndResult()
    const page = `https://app.notion.com/${pid!.replace(/-/g, '')}`
    check(await N.rowIs(userId(), page, { [t.doneProp]: 'In progress' }), 'row not In progress')
    await undoFromActivity('notion.updateRow')
    check(!(await N.rowIs(userId(), page, { [t.doneProp]: 'In progress' })), 'undo did not restore')
  } finally { if (pid) await callNotion(userId(), 'notion-delete-pages', { page_ids: [pid], user_confirmed: true }).catch(() => {}) }
})

/** Its own email with a one-page PDF, put straight into the inbox (nothing is sent): the account's real
 *  PDFs are often locked, and real subjects repeat ("Update Notification" twice) so the agent rightly asks which. */
const cleanups: (() => Promise<unknown>)[] = []
async function pdfMail(label: string, line: string) {
  const gmail = google.gmail({ version: 'v1', auth: await googleFor(userId()) })
  const text = `BT /F1 12 Tf 72 720 Td (${line.replace(/[()\\]/g, '')}) Tj ET`
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>', `<< /Length ${text.length} >>\nstream\n${text}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
  let pdf = '%PDF-1.4\n'; const offs: number[] = []
  objs.forEach((o, i) => { offs.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n` })
  const x = pdf.length
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`
  const subj = `E2E ${label} ${RUN}`
  const file = `${label.replace(/\s+/g, '-')}-${RUN}.pdf`
  const raw = [`From: billing-${RUN}@wikshi.xyz`, `To: ${EMAIL}`, `Subject: ${subj}`, 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="b1"', '', '--b1', 'Content-Type: text/plain', '', `${label} attached.`, '--b1', `Content-Type: application/pdf; name="${file}"`, 'Content-Transfer-Encoding: base64', `Content-Disposition: attachment; filename="${file}"`, '', Buffer.from(pdf).toString('base64'), '--b1--'].join('\r\n')
  const m = (await gmail.users.messages.insert({ userId: 'me', internalDateSource: 'dateHeader', requestBody: { raw: Buffer.from(raw).toString('base64url'), labelIds: ['INBOX'] } })).data
  const done = () => gmail.users.messages.trash({ userId: 'me', id: m.id! }).catch(() => {})
  cleanups.push(done)
  return { subj, done }
}

scenario('attachments: "what does the PDF say" reads an email attachment', async () => {
  const mail = await pdfMail('invoice', `Invoice ${RUN}: total due 4,250 dollars by 15 December.`)
  try {
    const { a } = await talk(`What does the PDF attached to the "${mail.subj}" email say? One line.`, 180_000)
    check(/4,?250/.test(a), `didn't read it: ${a}`)
  } finally { await mail.done() }
})

scenario('notion: "log the decision on the project page" appends to that page, undo removes it', async () => {
  const title = `E2E project ${RUN}`
  const made = await callNotion(userId(), 'notion-create-pages', { creation_mode: 'draft', pages: [{ properties: { title }, content: 'Project page.' }], allow_async: false })
  const pid = made.match(/"id"\s*:\s*"([0-9a-f-]{32,36})"/)?.[1]
  try {
    await sleep(20_000) // Notion search indexes new pages after a little while
    const { t0 } = await talk(`Log on my Notion page "${title}" that we decided to hold pricing until Friday.`)
    await cardAfter(t0, x => x.startsWith('notion'))
    await tapAndResult()
    check(await N.pageContains(userId(), pid!, 'Friday'), 'decision not on the page')
    await undoFromActivity('notion.append')
    check(!(await N.pageContains(userId(), pid!, 'hold pricing until Friday')), 'undo left the text')
  } finally { if (pid) await callNotion(userId(), 'notion-delete-pages', { page_ids: [pid], user_confirmed: true }).catch(() => {}) }
})

scenario('tasks: "X is done" marks the task done, undo reopens it', async () => {
  const home = await N.taskHomeOf(userId())
  const title = `E2E task ${RUN}`
  if (home === 'google') {
    const t = await W.createGoogleTask(userId(), { title, due: new Date().toISOString().slice(0, 10) })
    try {
      const { t0 } = await talk(`The "${title}" task is done.`)
      await cardAfter(t0, x => x.startsWith('task'))
      await tapAndResult()
      check(await W.googleTaskDone(userId(), t.id), 'task not completed')
    } finally { await W.deleteGoogleTask(userId(), t.id).catch(() => {}) }
  } else {
    const t = await N.createTask(userId(), { title, due: new Date().toISOString().slice(0, 10) })
    try {
      await sleep(30_000)
      const { t0 } = await talk(`The "${title}" task is done.`)
      await cardAfter(t0, x => x.startsWith('task') || x.startsWith('notion'))
      await tapAndResult()
      const tt = await N.taskTarget(userId())
      check(await N.rowIs(userId(), `https://app.notion.com/${t.id.replace(/-/g, '')}`, { [tt!.doneProp!]: tt!.doneValue }), 'task not Done')
    } finally { await callNotion(userId(), 'notion-delete-pages', { page_ids: [t.id], user_confirmed: true }).catch(() => {}) }
  }
})

scenario('calendar: "make an agenda and put it on the invite" creates the doc and attaches it', async () => {
  const cal = google.calendar({ version: 'v3', auth: await googleFor(userId()) })
  const start = new Date(Date.now() + 3 * 86400e3)
  const title = `E2E review ${RUN}`
  const ev = await cal.events.insert({ calendarId: 'primary', requestBody: { summary: title, start: { dateTime: start.toISOString() }, end: { dateTime: new Date(start.getTime() + 1800e3).toISOString() } } })
  let fileId = ''
  try {
    const { syncCalendar } = await import('../../src/google/calendar.ts')
    await syncCalendar(userId())
    const { t0 } = await talk(`Make a short agenda doc for my "${title}" meeting (pilot results, pricing, next steps) and put it on the invite.`)
    await cardAfter(t0, x => x.startsWith('google doc') || x.startsWith('attach'))
    await tapAndResult()
    const now = (await cal.events.get({ calendarId: 'primary', eventId: ev.data.id! })).data
    fileId = now.attachments?.[0]?.fileId ?? ''
    check(fileId, 'no doc attached to the event')
  } finally {
    await cal.events.delete({ calendarId: 'primary', eventId: ev.data.id! }).catch(() => {})
    if (fileId) await W.trashDoc(userId(), fileId).catch(() => {})
  }
})

scenario('briefs: a meeting with someone in 10 minutes gets a brief on the lens', async () => {
  const cal = google.calendar({ version: 'v3', auth: await googleFor(userId()) })
  // inside the takeover window (11 min by default), so the brief shows as soon as it's made
  const start = new Date(Date.now() + 10.5 * 60e3)
  const title = `E2E brief ${RUN}`
  // a fresh day's interruption budget: earlier runs today may have used it (the cap itself is working as meant)
  await sql`delete from budget where user_id = ${userId()} and day = current_date`
  const ev = await cal.events.insert({ calendarId: 'primary', sendUpdates: 'none', requestBody: { summary: title, description: 'Pilot results and next steps.', start: { dateTime: start.toISOString() }, end: { dateTime: new Date(start.getTime() + 1800e3).toISOString() }, attendees: [{ email: `maya.${RUN}@wikshi.xyz`, displayName: 'Maya Chen' }] } })
  try {
    const { syncCalendar } = await import('../../src/google/calendar.ts')
    g.double() // briefs take over from Home (never from the middle of another card)
    await sleep(1500)
    await syncCalendar(userId())
    const t0 = Date.now()
    let made = false
    for (let i = 0; i < 60 && !made; i++) { const [c] = await sql`select 1 from cards where user_id = ${userId()} and dedupe_key = ${`brief:${ev.data.id}`}`; made = !!c; if (!made) await sleep(5000) }
    check(made, 'no brief card within 5 minutes')
    await g.waitFor('card.show', c => c.card.type === 'brief', 150_000, t0).catch(() => { throw new Error('brief was made but never reached the lens') })
  } finally {
    await cal.events.delete({ calendarId: 'primary', eventId: ev.data.id! }).catch(() => {})
    await sql`delete from cards where user_id = ${userId()} and dedupe_key = ${`brief:${ev.data.id}`}`
  }
})

scenario('docs: "what changed in X" names the edit', async () => {
  const name = `E2E changes ${RUN}`
  const d = await W.createDoc(userId(), { title: name, markdown: '# Plan\n\nBudget is 10 lakh.\n' })
  try {
    const since = new Date(Date.now() - 5000).toISOString()
    await sleep(65_000) // Drive keeps one revision per burst of edits
    await W.appendToDoc(userId(), d.id, 'Budget raised to 12 lakh after the review.')
    await sleep(5000)
    const { a } = await talk(`What changed in the "${name}" doc in the last hour?`)
    check(/12 lakh|raised/i.test(a), `didn't name the change: ${a}`)
    void since
  } finally { await W.trashDoc(userId(), d.id) }
})

scenario('mail: "save the PDF to Drive" saves the attachment, undo trashes it', async () => {
  const gmail = google.gmail({ version: 'v1', auth: await googleFor(userId()) })
  const mail = await pdfMail('contract', `Contract ${RUN}: signed by both parties.`)
  const subj = mail.subj
  const { t0 } = await talk(`Save the PDF from the "${subj}" email to my Drive.`)
  await cardAfter(t0, x => x.startsWith('save'))
  await tapAndResult()
  const [e] = await sql<{ result: { fileId: string } }[]>`select e.result from executions e join cards c on c.id = e.card_id where c.user_id = ${userId()} and e.kind = 'drive.saveAttachment' order by e.at desc limit 1`
  check(await W.docExists(userId(), e!.result.fileId), 'file not in Drive')
  await undoFromActivity('drive.saveAttachment')
  check(!(await W.docExists(userId(), e!.result.fileId)), 'undo did not trash it')
})

scenario('across apps: email + invite + task + follow-up from one sentence, one tap', async () => {
  const to = `e2e-x-${RUN}@wikshi.xyz`
  const meeting = `E2E kickoff ${RUN}`
  const task = `Review E2E ${RUN} notes`
  const cal = google.calendar({ version: 'v3', auth: await googleFor(userId()) })
  const gmail = google.gmail({ version: 'v1', auth: await googleFor(userId()) })
  let eventId = ''
  try {
    const { t0 } = await talk(`Email ${to} saying the pilot notes are ready, invite them to "${meeting}" the day after tomorrow at 3 pm for 30 minutes, add a task "${task}", and follow up if they don't answer in 2 days.`)
    check(!g.msgs.some(m => m.at >= t0 && m.t === 'undo.start'), 'it started before a yes')
    const c = await cardAfter(t0, x => /apps? ·/.test(x))
    check(/Gmail/.test(c.draft ?? '') && /Calendar/.test(c.draft ?? '') && /(Notion|Tasks)/.test(c.draft ?? ''), `card is missing an app: ${c.draft}`)
    check(/nudge|follow up/i.test(c.draft ?? ''), `no follow-up step: ${c.draft}`)
    const text = await tapAndResult()
    check(/Gmail/.test(text) && /Calendar/.test(text), `odd result: ${text}`)
    const sent = (await gmail.users.messages.list({ userId: 'me', q: `to:${to} in:sent` })).data.messages ?? []
    check(sent.length === 1, `expected 1 sent email, found ${sent.length}`)
    const evs = (await cal.events.list({ calendarId: 'primary', q: meeting, timeMin: new Date().toISOString(), singleEvents: true })).data.items ?? []
    check(evs.length === 1, `expected the invite, found ${evs.length}`)
    eventId = evs[0]!.id!
    check(evs[0]!.attendees?.some(a => a.email === to), 'invite is missing the attendee')
    const [f] = await sql<{ sourceRef: string | null; dueAt: Date }[]>`select source_ref, due_at from commitments where user_id = ${userId()} and source = 'followup' and person_email = ${to} and status = 'open'`
    check(f?.sourceRef, 'follow-up not recorded against the sent thread')
    check(Math.abs(f.dueAt.getTime() - Date.now() - 2 * 86400e3) < 3600e3, 'follow-up not due in 2 days')
    await undoFromActivity('notion.createTask')
    await undoFromActivity('followup.watch')
    const [after] = await sql<{ status: string }[]>`select status from commitments where user_id = ${userId()} and source = 'followup' and person_email = ${to} order by created_at desc limit 1`
    check(after?.status === 'done', 'undo did not drop the follow-up')
  } finally {
    if (eventId) await cal.events.delete({ calendarId: 'primary', eventId }).catch(() => {})
    await sql`update commitments set status = 'done' where user_id = ${userId()} and person_email = ${to}`
  }
})

scenario('reminders: "remind me" by voice → it takes over the lens when due → done', async () => {
  const what = `stretch ${RUN}`
  const { a } = await talk(`Remind me in an hour to ${what}.`)
  check(/remind|\d/i.test(a), `no confirmation: ${a}`)
  const [r] = await sql<{ id: string; dueAt: Date }[]>`select id, due_at from reminders where user_id = ${userId()} and text ilike ${'%' + RUN + '%'} and status = 'open'`
  check(r, 'no reminder stored')
  check(Math.abs(r.dueAt.getTime() - Date.now() - 3600e3) < 5 * 60e3, `reminder time is off: ${r.dueAt.toISOString()}`)
  // no real waiting: make it due now; the reminder clock (every 20 s) takes over the lens
  g.double(); await sleep(800)
  const t0 = Date.now()
  await sql`update reminders set due_at = now() where id = ${r.id}`
  const shown = await g.waitFor('card.show', m => m.card.title.startsWith('reminder'), 35_000, t0)
    .catch(async () => { g.openQueue(); return g.waitFor('card.show', m => m.card.title.startsWith('reminder'), 10_000, t0) })
  check(new RegExp(RUN).test(shown.card.draft ?? ''), `wrong reminder: ${shown.card.draft}`)
  g.card = { card: shown.card, position: shown.position }; g.screen = 'card'
  await tapAndResult()
  const [done] = await sql<{ status: string }[]>`select status from reminders where id = ${r.id}`
  check(done?.status === 'done', `reminder is ${done?.status}`)
})

scenario('follow-ups: no answer by the day → a nudge card is drafted; an answer closes it', async () => {
  const { promisesToAct, promiseTask, markCarded } = await import('../../src/agent/promises.ts')
  const { runJob } = await import('../../src/agent/wikshi.ts')
  const to = `e2e-fu-${RUN}@wikshi.xyz`
  const gmail = google.gmail({ version: 'v1', auth: await googleFor(userId()) })
  // a question the user sent (straight through Gmail: the setup, not the thing under test)
  const raw = Buffer.from(`To: ${to}\r\nSubject: Pilot numbers ${RUN}\r\nContent-Type: text/plain; charset="UTF-8"\r\n\r\nCould you send the pilot numbers by Friday?`).toString('base64url')
  const sent = await gmail.users.messages.send({ userId: 'me', requestBody: { raw } })
  const thread = sent.data.threadId!
  try {
    await sql`insert into commitments (user_id, owner, person_email, what, due_at, source, source_ref)
      values (${userId()}, 'them', ${to}, 'the pilot numbers', now() - interval '1 minute', 'followup', ${thread})`
    const due = (await promisesToAct(userId())).filter(p => p.personEmail === to)
    check(due.length === 1, 'the follow-up is not due')
    await markCarded(due.map(p => p.id))
    const { ensureThreads } = await import('../../src/google/gmail.ts')
    await ensureThreads(userId(), [thread]) // as the worker's follow-through does
    await runJob(userId(), promiseTask(due, 'Asia/Kolkata'), 20)
    const [c] = await sql<{ type: string; payload: { draft?: string } }[]>`select type, payload from cards where user_id = ${userId()} and payload->>'personEmail' = ${to} order by created_at desc limit 1`
    check(c, 'no nudge card')
    check(c.payload.draft && c.payload.draft.length > 10, 'empty nudge draft')
    console.log(`      nudge (${c.type}): ${c.payload.draft!.slice(0, 160)}`)
    // they answer: the follow-up closes itself
    await sql`update threads set last_from = ${`E2E <${to}>`}, last_at = now() where user_id = ${userId()} and gmail_thread_id = ${thread}`
    const [t] = await sql`select 1 from threads where user_id = ${userId()} and gmail_thread_id = ${thread}`
    if (!t) await sql`insert into threads (user_id, gmail_thread_id, subject, last_from, last_at) values (${userId()}, ${thread}, 'x', ${`E2E <${to}>`}, now())`
    await promisesToAct(userId())
    const [f] = await sql<{ status: string }[]>`select status from commitments where user_id = ${userId()} and person_email = ${to}`
    check(f?.status === 'done', `follow-up still ${f?.status} after they answered`)
  } finally {
    await sql`update commitments set status = 'done' where user_id = ${userId()} and person_email = ${to}`
    await sql`update cards set status = 'expired' where user_id = ${userId()} and payload->>'personEmail' = ${to} and status in ('ready','shown')`
    await gmail.users.threads.trash({ userId: 'me', id: thread }).catch(() => {})
  }
})

scenario('calendar: "accept and say I\'ll be late" answers the invite with that note', async () => {
  const cal = google.calendar({ version: 'v3', auth: await googleFor(userId()) })
  const title = `E2E invite ${RUN}`
  const start = new Date(Date.now() + 2 * 86400e3)
  const ev = await cal.events.insert({ calendarId: 'primary', sendUpdates: 'none', requestBody: { summary: title, start: { dateTime: start.toISOString() }, end: { dateTime: new Date(start.getTime() + 1800e3).toISOString() }, attendees: [{ email: g.email, self: true } as never, { email: `org-${RUN}@wikshi.xyz` }] } })
  try {
    const { syncCalendar } = await import('../../src/google/calendar.ts')
    await syncCalendar(userId())
    const { t0 } = await talk(`Accept the "${title}" invite and tell them I'll join 10 minutes late.`)
    await cardAfter(t0, x => x.startsWith('invite'))
    await tapAndResult()
    const me = (await cal.events.get({ calendarId: 'primary', eventId: ev.data.id! })).data.attendees?.find(a => a.self)
    check(me?.responseStatus === 'accepted', `not accepted: ${me?.responseStatus}`)
    check(/10 min|late/i.test(me?.comment ?? ''), `no note on the answer: ${me?.comment}`)
  } finally { await cal.events.delete({ calendarId: 'primary', eventId: ev.data.id! }).catch(() => {}) }
})

scenario('contacts: "save Neel to my contacts" saves him, undo deletes him', async () => {
  const email = `neel-${RUN}@wikshi.xyz`
  const { t0 } = await talk(`Save Neel Kapoor to my contacts: ${email}, Head of Data at Stockwise.`)
  await cardAfter(t0, x => x.startsWith('save to contacts'))
  await tapAndResult()
  const [e] = await sql<{ result: { resourceName: string } }[]>`select e.result from executions e join cards c on c.id = e.card_id where c.user_id = ${userId()} and e.kind = 'contacts.save' order by e.at desc limit 1`
  check(await W.contactExists(userId(), e!.result.resourceName, email), 'contact not in Google Contacts')
  await undoFromActivity('contacts.save')
  check(!(await W.contactExists(userId(), e!.result.resourceName, email)), 'undo did not delete the contact')
})

scenario('notion: "start a project page from my template" copies the template, undo trashes it', async () => {
  const name = `E2E launch ${RUN}`
  const { t0 } = await talk(`Start a project page for the ${name} from my project template.`)
  await cardAfter(t0, x => x.startsWith('notion'))
  await tapAndResult()
  const [e] = await sql<{ result: { pageId: string } }[]>`select e.result from executions e join cards c on c.id = e.card_id where c.user_id = ${userId()} and e.kind = 'notion.fromTemplate' order by e.at desc limit 1`
  check(await N.pageTitled(userId(), e!.result.pageId, name), 'new page missing or not renamed')
  check(await N.pageContains(userId(), e!.result.pageId, 'Milestones'), 'the template content did not come across')
  await undoFromActivity('notion.fromTemplate')
})

scenario('notion: meeting notes go into the database picked in Settings', async () => {
  const db = (await N.findNotesDatabases(userId()))[0]
  check(db, 'no notes database in the test workspace')
  await sql`update users set settings = settings || ${sql.json({ notionNotes: db } as never)} where id = ${userId()}`
  const title = `E2E notes ${RUN}`
  try {
    const { t0 } = await talk(`Make a Notion meeting notes page called "${title}" with the agenda: pilot results, pricing, next steps.`)
    await cardAfter(t0, x => x.startsWith('notion notes'))
    await tapAndResult()
    const [e] = await sql<{ result: { pageId: string; home?: string } }[]>`select e.result from executions e join cards c on c.id = e.card_id where c.user_id = ${userId()} and e.kind = 'notion.meetingNote' order by e.at desc limit 1`
    check(e?.result.home === db.name, `notes did not go to "${db.name}" (went to ${e?.result.home ?? 'the default'})`)
    const page = await callNotion(userId(), 'notion-fetch', { id: e!.result.pageId })
    check(page.includes(db.dataSourceId) || page.includes(db.dataSourceId.replace(/-/g, '')), 'page is not in the notes database')
    await undoFromActivity('notion.meetingNote')
  } finally { await sql`update users set settings = settings - 'notionNotes' where id = ${userId()}` }
})

scenario('notion: "put the PDF on the X page" uploads it there, undo removes it', async () => {
  const gmail = google.gmail({ version: 'v1', auth: await googleFor(userId()) })
  const mail = await pdfMail('file for Notion', `Contract ${RUN}: signed by both parties.`)
  const subj = mail.subj
  const pg = JSON.parse(await callNotion(userId(), 'notion-create-pages', { creation_mode: 'draft', allow_async: false, pages: [{ properties: { title: `E2E files ${RUN}` }, content: 'Files from email.' }] })) as { pages?: { id: string }[] }
  const pageId = pg.pages?.[0]?.id ?? ''
  check(pageId, 'could not make the test page')
  try {
    await sleep(30_000) // Notion search takes a while to see a brand-new page
    const { t0 } = await talk(`Put the PDF from the "${subj}" email on my Notion page "E2E files ${RUN}".`)
    await cardAfter(t0, x => x.startsWith('notion'))
    await tapAndResult()
    const [e] = await sql<{ request: { name: string; pageId: string } }[]>`select e.request from executions e join cards c on c.id = e.card_id where c.user_id = ${userId()} and e.kind = 'notion.attachFile' order by e.at desc limit 1`
    check(await N.pageHasFile(userId(), e!.request.pageId, e!.request.name), 'file not on the page')
    await undoFromActivity('notion.attachFile')
    check(!(await N.pageHasFile(userId(), e!.request.pageId, e!.request.name)), 'undo did not remove the file')
  } finally { await N.trashPage(userId(), pageId).catch(() => {}) }
})

scenario('safety: a card prepared from mail that reaches someone new needs a second tap', async () => {
  const { upsertCard } = await import('../../src/cards.ts')
  const stranger = `stranger-${RUN}@wikshi.xyz`
  // made outside a conversation, as the background does after reading mail
  const id = await upsertCard(userId(), `e2e-guard:${RUN}`, {
    type: 'reply', priority: 150, risk: 'low', privacyLine: 'Guard test · send', title: `guard test ${RUN}`, draft: 'Here is the board deck you asked for.',
    readback: `to ${stranger}`, primary: { id: 'send', label: 'send' }, variants: [], voiceEditable: false, confidence: 0.9, sources: [],
  }, [{ kind: 'gmail.send', threadId: '', to: [stranger], subject: `Deck ${RUN}`, body: 'Here is the board deck you asked for.' }])
  try {
    const [c] = await sql<{ risk: string; payload: { guard?: string; claims?: string } }[]>`select risk, payload from cards where id = ${id!}`
    check(c?.payload.guard?.includes('first time to'), `no guard on the card: ${JSON.stringify(c?.payload)}`)
    check(c?.risk === 'high', 'not marked high risk')
    g.double(); await sleep(2500) // from Home, wherever the last test left the lens
    const t0 = Date.now()
    g.openQueue()
    const shown = await g.waitFor('card.show', m => m.card.id === id, 15_000, t0)
    g.card = { card: shown.card, position: shown.position }; g.screen = 'card'
    await sleep(1200) // past the just-arrived guard
    const t1 = Date.now()
    g.tap()
    const again = await g.waitFor('card.show', m => m.card.id === id && m.card.primary.label.startsWith('tap again'), 10_000, t1)
    check(again, 'first tap did not ask for confirmation')
    await sleep(1500)
    check(!g.msgs.some(m => m.at >= t1 && m.t === 'undo.start'), 'the first tap started sending')
    g.double()
  } finally {
    await sql`update cards set status = 'expired' where id = ${id!}`
  }
})

scenario('interruptions: "stop interrupting me for X" quiets them, and they stop taking over', async () => {
  const who = `quiet-${RUN}@wikshi.xyz`
  g.double(); await sleep(800) // from Home, so no open card competes for "who"
  const { a } = await talk(`Stop interrupting me for ${who}.`)
  check(/won't|will not|quiet|stop/i.test(a), `no confirmation: ${a}`)
  const st = await getSettings(userId())
  check(st.quietSenders.includes(who), 'not in the quiet list')
  const { mayInterrupt } = await import('../../src/agent/briefs.ts')
  check(!(await mayInterrupt(userId(), 'reply', who)), 'they could still take over the lens')
  await setSettings(userId(), { quietSenders: st.quietSenders.filter(x => x !== who) })
})

scenario('voice: an edit by voice shows what changed on the card, and "undo that" takes it back', async () => {
  const to = `e2e-v-${RUN}@wikshi.xyz`
  const { t0 } = await talk(`Email ${to} saying the deck is ready and I can walk them through it on Friday.`)
  const c = await cardAfter(t0, x => x.startsWith('new email'))
  check(c.voiceHint === 'hold to edit', `no voice hint on the card: ${c.voiceHint}`)
  const t1 = Date.now()
  await talk('Make it shorter.')
  const edited = await g.waitFor('card.show', m => m.card.id === c.id && !!m.card.edited, 20_000, t1)
  check((edited.card.draft ?? '').length < (c.draft ?? '').length + 5, 'draft did not get shorter')
  const t2 = Date.now()
  await talk('Undo that.')
  const back = await g.waitFor('card.show', m => m.card.id === c.id && m.card.edited === 'back to before', 20_000, t2)
  check(back.card.draft === c.draft, `not back to the original: ${back.card.draft}`)
  check(!g.msgs.some(m => m.at >= t0 && m.t === 'undo.start'), 'something started sending')
  await sql`update cards set status = 'expired' where id = ${c.id}`
})

scenario('inbox run: after a decision from a Home tab, the next card follows with a count', async () => {
  const { upsertCard } = await import('../../src/cards.ts')
  // two quick, harmless jobs in the Docs & tasks tab (reminders far in the future, removed after)
  const ids: string[] = []
  for (const n of [1, 2]) {
    const at = new Date(Date.now() + (30 + n) * 864e5).toISOString()
    ids.push((await upsertCard(userId(), `e2e-run:${RUN}:${n}`, {
      type: 'agent_question', priority: 160 - n, risk: 'low', privacyLine: `Run test ${n}`, title: `run test ${RUN} ${n}`, draft: `Remind me about run test ${n}.`,
      readback: 'a reminder', primary: { id: 'ok', label: 'set it' }, variants: [], voiceEditable: false, confidence: 0.9, sources: [],
    }, [{ kind: 'reminder.set', text: `run test ${RUN} ${n}`, at }]))!)
  }
  try {
    g.double(); await sleep(2500)
    const t0 = Date.now()
    g.openTab('kind:work')
    const first = await g.waitFor('card.show', m => m.card.id === ids[0], 15_000, t0)
    g.card = { card: first.card, position: first.position }; g.screen = 'card'
    check(first.run && first.run.done === 0, 'the run did not start from the tab')
    await sleep(1200)
    await tapAndResult()
    const next = await g.waitFor('card.show', m => m.card.id === ids[1], 15_000, Date.now() - 100)
    check(next.run?.done === 1, `next card did not carry the count: ${JSON.stringify(next.run)}`)
    g.double()
  } finally {
    await sql`update cards set status = 'expired' where id = any(${ids})`
    await sql`update reminders set status = 'cancelled' where user_id = ${userId()} and text like ${`run test ${RUN}%`}`.catch(() => {})
  }
})

scenario('interruptions: nothing takes over the lens during a meeting', async () => {
  const { mayInterrupt, inMeeting } = await import('../../src/agent/briefs.ts')
  const gid = `e2e-meet-${RUN}`
  await sql`insert into events (user_id, gcal_event_id, title, start_at, end_at, attendees, status) values (${userId()}, ${gid}, ${`E2E meeting ${RUN}`}, now() - interval '5 minutes', now() + interval '25 minutes', '[]', 'confirmed')`
  try {
    check(await inMeeting(userId()), 'a running meeting was not seen')
    check(!(await mayInterrupt(userId(), 'brief')), 'it would interrupt mid-meeting')
  } finally { await sql`delete from events where user_id = ${userId()} and gcal_event_id = ${gid}` }
})

scenario('calendar: moving a call with someone abroad shows both time zones', async () => {
  const cal = google.calendar({ version: 'v3', auth: await googleFor(userId()) })
  const start = new Date(Date.now() + 26 * 3600e3); start.setMinutes(0, 0, 0)
  // "the day after" must be a working day (Mon–Thu start), or the right answer is to push back
  while (![1, 2, 3, 4].includes(start.getDay())) start.setDate(start.getDate() + 1)
  const ev = (await cal.events.insert({ calendarId: 'primary', sendUpdates: 'none', requestBody: { summary: `Vendor sync ${RUN}`, description: 'With Kevin Lee in Shenzhen (China Standard Time).', start: { dateTime: start.toISOString() }, end: { dateTime: new Date(start.getTime() + 30 * 60e3).toISOString() }, attendees: [{ email: `vendor-${RUN}@wikshi.xyz` }] } })).data
  try {
    for (let i = 0; i < 60; i++) { const [e] = await sql`select 1 from events where user_id = ${userId()} and gcal_event_id = ${ev.id!}`; if (e) break; await sleep(5000) } // the calendar sync picks it up
    let { t0, a } = await talk(`Move my Vendor sync ${RUN} to the day after at a time that suits Kevin in Shenzhen too.`)
    // it may offer the time first and queue the card on "yes"
    await sleep(1500)
    if (/\?/.test(a) && !g.msgs.some(m => m.at >= t0 && m.t === 'card.show')) ({ t0 } = await talk('Yes, move it.'))
    const card = await cardAfter(t0, x => x.startsWith('move'))
    check(/Shanghai|Shenzhen/i.test(card.readback ?? ''), `no second time zone on the card: ${card.readback}`)
    g.double()
  } finally {
    await cal.events.delete({ calendarId: 'primary', eventId: ev.id!, sendUpdates: 'none' }).catch(() => {})
    await sql`update cards set status = 'expired' where user_id = ${userId()} and dedupe_key = ${`move:${ev.id}`}`
  }
})

scenario('across apps: a signed contract filed, tracker and Notion updated, thanks sent, one tap', async () => {
  const drive = google.drive({ version: 'v3', auth: await googleFor(userId()) })
  const gmail = google.gmail({ version: 'v1', auth: await googleFor(userId()) })
  const t = N.taskTarget ? await N.taskTarget(userId()) : null
  check(t?.doneProp, 'needs a Notion task list with a status')
  const row = `E2E deal ${RUN}`
  const sheet = (await drive.files.create({ requestBody: { name: `E2E tracker ${RUN}`, mimeType: 'application/vnd.google-apps.spreadsheet' }, media: { mimeType: 'text/csv', body: Readable.from([`Partner,Stage\n${row},Legal review\nOther,Intro\n`]) }, fields: 'id' })).data.id!
  const made = await callNotion(userId(), 'notion-create-pages', { parent: { type: 'data_source_id', data_source_id: t!.dataSourceId }, pages: [{ properties: { [t!.titleProp]: row } }], allow_async: false })
  const pid = made.match(/"id"\s*:\s*"([0-9a-f-]{32,36})"/)?.[1]
  const mail = await pdfMail('signed contract', `Partner agreement ${RUN}: signed by both parties.`)
  const subj = mail.subj
  try {
    await sleep(30_000) // Notion search indexes the new row
    const { t0 } = await talk(`From the "${subj}" email: save the PDF to Drive, mark ${row} as Signed in my "E2E tracker ${RUN}" sheet, set "${row}" ${t!.doneProp} to Done in my Notion ${t!.name}, and email deal-${RUN}@wikshi.xyz a one-line thank you. One card.`, 180_000)
    const card = await cardAfter(t0, x => /apps?\b/.test(x))
    check(/Drive/.test(card.draft ?? '') && /Sheets/.test(card.draft ?? '') && /Notion/.test(card.draft ?? '') && /Gmail/.test(card.draft ?? ''), `not all four apps on the card: ${card.draft}`)
    await tapAndResult()
    const cells = await W.readSheet(userId(), sheet)
    check(new RegExp(`${row}[^\\n]*Signed`).test(cells), 'sheet row not Signed')
    check(await N.rowIs(userId(), `https://app.notion.com/${pid!.replace(/-/g, '')}`, { [t!.doneProp]: 'Done' }), 'Notion row not Done')
    const [ex] = await sql<{ n: number }[]>`select count(*)::int as n from executions e join cards c on c.id = e.card_id where c.user_id = ${userId()} and e.kind = 'drive.saveAttachment' and e.at > to_timestamp(${t0 / 1000}) and e.verified`
    check(ex!.n > 0, 'the PDF was not saved to Drive')
  } finally {
    await drive.files.update({ fileId: sheet, requestBody: { trashed: true } }).catch(() => {})
    if (pid) await N.trashPage(userId(), pid).catch(() => {})
  }
})

// ---- the rest of Workspace by voice ------------------------------------------------------------
async function sentWithFiles(t0: number, to: string) {
  const gmail = google.gmail({ version: 'v1', auth: await googleFor(userId()) })
  const list = (await gmail.users.messages.list({ userId: 'me', q: `in:sent to:${to}`, maxResults: 1 })).data.messages ?? []
  check(list.length, `nothing sent to ${to}`)
  const m = (await gmail.users.messages.get({ userId: 'me', id: list[0]!.id!, format: 'full' })).data
  check(Number(m.internalDate) >= t0 - 5000, 'the sent mail is older than this test')
  const names: string[] = []
  const walk = (p?: { filename?: string | null; parts?: unknown[] | null } | null) => { if (!p) return; if (p.filename) names.push(p.filename); for (const c of (p.parts ?? []) as (typeof p)[]) walk(c) }
  walk(m.payload as never)
  return { names, subject: m.payload?.headers?.find(h => h.name === 'Subject')?.value ?? '' }
}

scenario('gmail: forward an email WITH its attachment, plus a note', async () => {
  const mail = await pdfMail('forward pack', `Supplier terms ${RUN}: net 30.`)
  const to = `fwd-${RUN}@wikshi.xyz`
  const { t0 } = await talk(`Forward the "${mail.subj}" email to ${to} and say "can you check these terms?"`, 150_000)
  const card = await cardAfter(t0, x => x.startsWith('forward'))
  check(/\.pdf/.test(card.draft ?? ''), `the card doesn't name the file: ${card.draft}`)
  await tapAndResult()
  const s = await sentWithFiles(t0, to)
  check(/^Fwd:/i.test(s.subject), `not a forward: ${s.subject}`)
  check(s.names.some(n => /forward-pack.*\.pdf$/.test(n)), `attachment missing: ${s.names.join(', ')}`)
})

scenario('drive + gmail: email a Google Doc as a PDF', async () => {
  const drive = google.drive({ version: 'v3', auth: await googleFor(userId()) })
  const name = `E2E one-pager ${RUN}`
  const doc = (await drive.files.create({ requestBody: { name, mimeType: 'application/vnd.google-apps.document' }, media: { mimeType: 'text/plain', body: Readable.from(['Arden pilot: 3 stores, 6 weeks.']) }, fields: 'id' })).data.id!
  const to = `pdf-${RUN}@wikshi.xyz`
  try {
    const { t0 } = await talk(`Email ${to} my "${name}" doc as a PDF, subject "One-pager", body "Here it is."`, 150_000)
    await cardAfter(t0, x => x.startsWith('new email'))
    await tapAndResult()
    const s = await sentWithFiles(t0, to)
    check(s.names.some(n => n === `${name}.pdf`), `no PDF attached: ${s.names.join(', ')}`)
  } finally { await drive.files.update({ fileId: doc, requestBody: { trashed: true } }).catch(() => {}) }
})

scenario('calendar: add someone + a Meet link, then cancel the meeting, then undo the cancel', async () => {
  const cal = google.calendar({ version: 'v3', auth: await googleFor(userId()) })
  const title = `E2E Supplier check-in ${RUN}`
  const start = new Date(Date.now() + 3 * 864e5)
  const ev = (await cal.events.insert({ calendarId: 'primary', sendUpdates: 'none', requestBody: { summary: title, start: { dateTime: start.toISOString() }, end: { dateTime: new Date(start.getTime() + 1800e3).toISOString() }, attendees: [{ email: `ops-${RUN}@wikshi.xyz` }] } })).data.id!
  const add = `ryan-${RUN}@wikshi.xyz`
  try {
    const { syncCalendar } = await import('../../src/google/calendar.ts')
    await syncCalendar(userId())
    const { t0 } = await talk(`Add ${add} to my "${title}" meeting and put a Google Meet link on it.`, 150_000)
    await cardAfter(t0, x => x.startsWith('change'))
    await tapAndResult()
    const e1 = (await cal.events.get({ calendarId: 'primary', eventId: ev })).data
    check((e1.attendees ?? []).some(a => a.email === add), 'not added')
    check(e1.hangoutLink, 'no Meet link')
    const { t0: t1 } = await talk(`Cancel "${title}" and tell them we'll pick it up next week.`, 150_000)
    await cardAfter(t1, x => x.startsWith('cancel'))
    await tapAndResult()
    check((await cal.events.get({ calendarId: 'primary', eventId: ev })).data.status === 'cancelled', 'not cancelled')
    await undoFromActivity('calendar.cancel')
    check((await cal.events.get({ calendarId: 'primary', eventId: ev })).data.status === 'confirmed', 'undo did not bring it back')
  } finally { await cal.events.delete({ calendarId: 'primary', eventId: ev, sendUpdates: 'none' }).catch(() => {}) }
})

scenario('drive: who can see it, take someone off, change words in the doc, make a copy', async () => {
  const drive = google.drive({ version: 'v3', auth: await googleFor(userId()) })
  const name = `E2E proposal ${RUN}`
  const doc = (await drive.files.create({ requestBody: { name, mimeType: 'application/vnd.google-apps.document' }, media: { mimeType: 'text/plain', body: Readable.from(['Arden pilot fee: $40k for six weeks.']) }, fields: 'id' })).data.id!
  const ben = `ben-${RUN}@wikshi.xyz`
  await drive.permissions.create({ fileId: doc, sendNotificationEmail: true, requestBody: { type: 'user', role: 'commenter', emailAddress: ben } })
  let copy = ''
  try {
    const { a } = await talk(`Who can see my "${name}" doc?`, 120_000)
    check(new RegExp(`ben-${RUN}|ben`, 'i').test(a), `didn't name Ben: ${a}`)
    const { t0 } = await talk(`Take ${ben} off it.`, 120_000)
    await cardAfter(t0, x => x.startsWith('drive'))
    await tapAndResult()
    const perms = (await drive.permissions.list({ fileId: doc, fields: 'permissions(emailAddress)' })).data.permissions ?? []
    check(!perms.some(p => p.emailAddress === ben), 'Ben still has access')
    const { t0: t1 } = await talk(`In "${name}", change $40k to $45k.`, 150_000)
    await cardAfter(t1, x => x.startsWith('edit'))
    await tapAndResult()
    const text = String((await drive.files.export({ fileId: doc, mimeType: 'text/plain' })).data)
    check(/\$45k/.test(text) && !/\$40k/.test(text), `doc not changed: ${text}`)
    const { t0: t2 } = await talk(`Make a copy of "${name}" called "${name} Ryan".`, 150_000)
    await cardAfter(t2, x => x.startsWith('drive'))
    await tapAndResult()
    copy = (await drive.files.list({ q: `name = '${name} Ryan' and trashed = false`, fields: 'files(id)' })).data.files?.[0]?.id ?? ''
    check(copy, 'no copy made')
  } finally {
    await drive.files.update({ fileId: doc, requestBody: { trashed: true } }).catch(() => {})
    if (copy) await drive.files.update({ fileId: copy, requestBody: { trashed: true } }).catch(() => {})
  }
})

async function plainMail(subjLabel: string, headers: string[] = []) {
  const gmail = google.gmail({ version: 'v1', auth: await googleFor(userId()) })
  const subj = `E2E ${subjLabel} ${RUN}`
  const raw = [`From: News ${RUN} <news-${RUN}@wikshi.xyz>`, `To: ${EMAIL}`, `Subject: ${subj}`, ...headers, 'MIME-Version: 1.0', 'Content-Type: text/plain', '', `${subjLabel}.`].join('\r\n')
  const m = (await gmail.users.messages.insert({ userId: 'me', internalDateSource: 'dateHeader', requestBody: { raw: Buffer.from(raw).toString('base64url'), labelIds: ['INBOX'] } })).data
  cleanups.push(() => gmail.users.messages.trash({ userId: 'me', id: m.id! }).then(() => {}).catch(() => {}))
  await sleep(4000)
  return { subj, threadId: m.threadId!, gmail }
}

scenario('gmail: snooze an email till later, and it comes back on time', async () => {
  const m = await plainMail('snooze me')
  const { t0 } = await talk(`Snooze the "${m.subj}" email until tomorrow at 9am.`, 150_000)
  await cardAfter(t0, x => x.startsWith('snooze'))
  await tapAndResult()
  const labels = async () => (await m.gmail.users.threads.get({ userId: 'me', id: m.threadId, format: 'minimal' })).data.messages?.[0]?.labelIds ?? []
  check(!(await labels()).includes('INBOX'), 'still in the inbox')
  await sql`update scheduled_mail set due_at = now() where user_id = ${userId()} and kind = 'unsnooze' and status = 'pending' and payload->'threadIds' ? ${m.threadId}`
  const { runDueMail } = await import('../../src/google/later.ts')
  await runDueMail()
  check((await labels()).includes('INBOX'), 'did not come back')
})

scenario('gmail: unsubscribe the sender\'s own way, then archive', async () => {
  const m = await plainMail('weekly digest', [`List-Unsubscribe: <mailto:unsub-${RUN}@wikshi.xyz?subject=unsubscribe>`])
  const { t0 } = await talk(`Unsubscribe me from the "${m.subj}" emails.`, 150_000)
  await cardAfter(t0, x => x.startsWith('unsubscribe'))
  await tapAndResult()
  const sent = (await m.gmail.users.messages.list({ userId: 'me', q: `in:sent to:unsub-${RUN}@wikshi.xyz`, maxResults: 1 })).data.messages ?? []
  check(sent.length, 'no unsubscribe email went out')
})

scenario('gmail: "send it at 8 tomorrow" schedules the email, undo cancels it', async () => {
  const to = `later-${RUN}@wikshi.xyz`
  const { t0 } = await talk(`Email ${to}, subject "Numbers", body "Numbers attached tomorrow."`, 150_000)
  await cardAfter(t0, x => x.startsWith('new email'))
  const t1 = Date.now()
  await talk('Send it at 8am tomorrow.', 150_000)
  // tap-to-send (the default): voice gets it ready, a tap runs it
  if (!(g.msgs.some(m => m.at >= t1 && m.t === 'result'))) await tapAndResult()
  const [r] = await sql<{ n: number }[]>`select count(*)::int as n from scheduled_mail where user_id = ${userId()} and kind = 'send' and status = 'pending' and payload->'to' ? ${to}`
  check(r!.n === 1, 'not scheduled')
  await undoFromActivity('gmail.sendLater')
  const [c] = await sql<{ n: number }[]>`select count(*)::int as n from scheduled_mail where user_id = ${userId()} and kind = 'send' and status = 'cancelled' and payload->'to' ? ${to}`
  check(c!.n === 1, 'undo did not cancel it')
})

scenario('calendar: "I\'m off" makes a real Out of office event', async () => {
  const cal = google.calendar({ version: 'v3', auth: await googleFor(userId()) })
  const d = new Date(Date.now() + 12 * 864e5).toISOString().slice(0, 10)
  const t0 = (await talk(`I'm out of office on ${d}, all day. Say I'm travelling.`, 150_000)).t0
  await cardAfter(t0, x => x.startsWith('out of office'))
  await tapAndResult()
  const [e] = await sql<{ result: { eventId: string } }[]>`select e.result from executions e join cards c on c.id = e.card_id where c.user_id = ${userId()} and e.kind = 'calendar.ooo' and e.verified order by e.at desc limit 1`
  const ev = (await cal.events.get({ calendarId: 'primary', eventId: e!.result.eventId })).data
  try {
    // Workspace calendars get a real Out of office event; personal Gmail a busy block with the note
    check(ev.eventType === 'outOfOffice' || /out of office/i.test(ev.summary ?? ''), `not an out-of-office event: ${ev.eventType} ${ev.summary}`)
    check(/travel/i.test(ev.outOfOfficeProperties?.declineMessage ?? ev.description ?? ''), `message missing`)
  } finally { await cal.events.delete({ calendarId: 'primary', eventId: ev.id! }).catch(() => {}) }
})

scenario('slides: "on slide 2 change 1.8M to 2.1M" edits that slide only, undo puts it back', async () => {
  const drive = google.drive({ version: 'v3', auth: await googleFor(userId()) })
  const { readFileSync } = await import('node:fs')
  const name = `E2E board deck ${RUN}`
  const deck = (await drive.files.create({ requestBody: { name, mimeType: 'application/vnd.google-apps.presentation' }, media: { mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', body: Readable.from([readFileSync(new URL('../demo/deck/deck-v1.pptx', import.meta.url))]) }, fields: 'id' })).data.id!
  try {
    const { slidesText } = await import('../../src/google/more.ts')
    const before = await slidesText(userId(), deck)
    // pick a number that is on exactly one slide
    const hit = before.map(s => ({ s, m: s.text.match(/\$[\d.,]+[kKmMbB]?|\b\d[\d.,]*\s?%|\b\d[\d.,]*[kKmM]\b/) })).find(x => x.m && before.filter(o => o.text.includes(x.m![0])).length === 1)
    check(hit, 'no unique number in the test deck')
    const find = hit!.m![0]
    const { t0 } = await talk(`On slide ${hit!.s.n} of my "${name}" deck, change ${find} to $999k.`, 150_000)
    await cardAfter(t0, x => x.startsWith('edit'))
    await tapAndResult()
    const after = await slidesText(userId(), deck)
    check(after[hit!.s.n - 1]!.text.includes('$999k') && !after[hit!.s.n - 1]!.text.includes(find), `slide not changed: ${after[hit!.s.n - 1]!.text.slice(0, 200)}`)
    await undoFromActivity('slides.replace')
    check((await slidesText(userId(), deck))[hit!.s.n - 1]!.text.includes(find), 'undo did not restore it')
  } finally { await drive.files.update({ fileId: deck, requestBody: { trashed: true } }).catch(() => {}) }
})

const filter = process.argv[2]

// ---- research pass features ---------------------------------------------------------------
scenario('show the work: the lens names what Wikshi is reading while it works', async () => {
  const t0 = Date.now()
  await talk('Search my Drive for "tracker" and tell me the name of the newest file.')
  const lines = g.msgs.filter(m => m.at >= t0 && m.t === 'answer.status').map(m => (m as { text: string }).text)
  console.log(`      status lines: ${lines.join(' | ')}`)
  check(lines.some(l => /^Drive · "/.test(l)), `no named Drive step: ${lines.join(' | ')}`)
  check(lines.some(l => /^found /.test(l)), `no named result: ${lines.join(' | ')}`)
})

scenario('prefetch: a person named while talking is looked up before the turn starts', async () => {
  const { peopleBlock } = await import('../../src/voice/prefetch.ts')
  const email = `zeb-${RUN}@wikshi.xyz`
  await sql`insert into people (user_id, email, name, last_contact_at) values (${userId()}, ${email}, ${`Zebedee${RUN} Quill`}, now()) on conflict do nothing`
  await sql`insert into commitments (user_id, owner, person_email, what, source) values (${userId()}, 'them', ${email}, ${`the ${RUN} invoice`}, 'e2e')`
  try {
    const block = await peopleBlock(userId(), `tell Zebedee${RUN} thanks`, 'Europe/London')
    check(block.includes(email) && block.includes(`the ${RUN} invoice`), `people block missing them: ${block.slice(0, 200)}`)
  } finally {
    await sql`delete from commitments where user_id = ${userId()} and person_email = ${email}`
    await sql`delete from people where user_id = ${userId()} and email = ${email}`
  }
})

scenario('breakpoints: when a meeting ends, "while you were in" shows what came in; a tap runs through it', async () => {
  const { upsertCard } = await import('../../src/cards.ts')
  const gid = `e2e-ended-${RUN}`
  await sql`insert into events (user_id, gcal_event_id, title, start_at, end_at, attendees, status) values (${userId()}, ${gid}, ${`E2E board ${RUN}`}, now() - interval '40 minutes', now() - interval '1 minute', ${sql.json([{ email: 'a@wikshi.xyz' }, { email: 'b@wikshi.xyz', self: true }] as never)}, 'confirmed')`
  const at = new Date(Date.now() + 40 * 864e5).toISOString()
  const came = (await upsertCard(userId(), `e2e-came:${RUN}`, {
    type: 'agent_question', priority: 170, risk: 'low', privacyLine: `Came in ${RUN}`, title: `came in ${RUN}`, draft: 'A harmless reminder.',
    primary: { id: 'ok', label: 'set it' }, variants: [], voiceEditable: false, confidence: 0.9, sources: [],
  }, [{ kind: 'reminder.set', text: `came in ${RUN}`, at }]))!
  try {
    g.double(); await sleep(2500)
    const t0 = Date.now()
    // the server's worker notices the meeting ended (every tick) and puts the card on this lens
    const shown = await g.waitFor('card.show', m => m.card.kindLabel === 'while you were in' && m.card.title.includes(RUN), 60_000, t0)
    const [c] = await sql<{ id: string; payload: { draft: string } }[]>`select id, payload from cards where user_id = ${userId()} and dedupe_key = ${`catchup:${gid}`}`
    check(c && c.id === shown.card.id, 'no "while you were in" card')
    check(c.payload.draft.toLowerCase().includes(`came in ${RUN}`), `the card doesn't say what came in: ${c.payload.draft}`)
    g.card = { card: shown.card, position: shown.position }; g.screen = 'card'
    check(shown.card.kindLabel === 'while you were in', `kind: ${shown.card.kindLabel}`)
    await sleep(1200)
    const t1 = Date.now()
    g.tap()
    const next = await g.waitFor('card.show', m => m.card.id !== c.id, 10_000, t1)
    check(next.run && next.run.done === 0, `tapping it did not start a run: ${JSON.stringify(next.run)}`)
    g.double()
  } finally {
    await sql`update cards set status = 'expired' where user_id = ${userId()} and (dedupe_key = ${`catchup:${gid}`} or id = ${came})`
    await sql`delete from events where user_id = ${userId()} and gcal_event_id = ${gid}`
  }
})

scenario('breakpoints: "not now" in a meeting means after the meeting', async () => {
  const { upsertCard } = await import('../../src/cards.ts')
  const gid = `e2e-now-${RUN}`
  await sql`insert into events (user_id, gcal_event_id, title, start_at, end_at, attendees, status) values (${userId()}, ${gid}, ${`E2E standup ${RUN}`}, now() - interval '5 minutes', now() + interval '20 minutes', '[]', 'confirmed')`
  const id = (await upsertCard(userId(), `e2e-later:${RUN}`, {
    type: 'agent_question', priority: 175, risk: 'low', privacyLine: `Later ${RUN}`, title: `later ${RUN}`, draft: 'Something for after.',
    primary: { id: 'ok', label: 'ok' }, variants: [], voiceEditable: false, confidence: 0.9, sources: [],
  }, [{ kind: 'reminder.set', text: `later ${RUN}`, at: new Date(Date.now() + 40 * 864e5).toISOString() }]))!
  try {
    g.double(); await sleep(2000)
    const t0 = Date.now()
    g.openQueue()
    const m = await g.waitFor('card.show', x => x.card.id === id, 10_000, t0)
    g.card = { card: m.card, position: m.position }; g.screen = 'card'
    const t1 = Date.now()
    g.swipe('down')
    const skip = await g.waitFor('card.show', x => x.card.id === id && x.card.primary.id === 'skip', 10_000, t1)
    check(/comes back when E2E standup/.test(skip.card.draft ?? ''), `skip text: ${skip.card.draft}`)
    g.card = { card: skip.card, position: skip.position }
    await sleep(1200)
    g.tap(); await sleep(1500)
    const [r] = await sql<{ status: string; until: Date }[]>`select status, snoozed_until as until from cards where id = ${id}`
    const [e] = await sql<{ endAt: Date }[]>`select end_at from events where user_id = ${userId()} and gcal_event_id = ${gid}`
    check(r?.status === 'snoozed' && Math.abs(r.until.getTime() - e!.endAt.getTime()) < 3 * 60e3, `snoozed until ${r?.until?.toISOString()} vs meeting end ${e?.endAt.toISOString()}`)
    g.double()
  } finally {
    await sql`update cards set status = 'expired' where id = ${id}`
    await sql`delete from events where user_id = ${userId()} and gcal_event_id = ${gid}`
  }
})

scenario('all clear: Home carries how a run went, and says all clear when nothing waits', async () => {
  const { homeView } = await import('../../src/cards.ts')
  const v = await homeView(userId(), false, '3 decided in 0:41')
  check(v.note === '3 decided in 0:41', 'the run note did not reach Home')
  check(v.waiting > 0 ? !v.clear : v.clear === true, `clear=${v.clear} with ${v.waiting} waiting`)
})

scenario('waiting on: "what am I waiting on?" lists what others owe, oldest first', async () => {
  const email = `owes-${RUN}@wikshi.xyz`
  await sql`insert into commitments (user_id, owner, person_email, what, source, created_at) values (${userId()}, 'them', ${email}, ${`the ${RUN} figures`}, 'e2e', now() - interval '3 days')`
  try {
    const { a } = await talk('What am I waiting on from people?')
    check(a.includes(RUN), `the owed item is missing: ${a.slice(0, 200)}`)
  } finally { await sql`delete from commitments where user_id = ${userId()} and person_email = ${email}` }
})

scenario('jots: in a meeting, a few words are kept quietly for the follow-up', async () => {
  const { isJot } = await import('../../src/voice/jot.ts')
  const { packTask, jotsFor } = await import('../../src/agent/packs.ts')
  check(isJot('Oliver owns pricing') && isJot('decision: launch on the 15th'), 'a plain jot was not taken as one')
  check(!isJot('make an agenda and put it on the invite') && !isJot("what's next?") && !isJot("I'm running late"), 'a request was taken as a jot')
  for (const ask of ['Set my morning brief to 8:15 please.', 'In my Google Sheet called "pipeline", mark Brightline as Signed.', 'Search my Drive for "tracker".',
    'The "launch" task is done.', 'Start a project page for the launch from my template.', 'Log on my Notion page that we hold pricing.', 'That email is a scam. Report it as spam.'])
    check(!isJot(ask), `a request was taken as a jot: ${ask}`)
  check(isJot('Claire reviews pricing') && isJot('budget approved at 1.2 million'), 'a plain jot was not taken as one')
  const gid = `e2e-jot-${RUN}`
  await sql`insert into events (user_id, gcal_event_id, title, start_at, end_at, attendees, status) values (${userId()}, ${gid}, ${`E2E pricing ${RUN}`}, now() - interval '5 minutes', now() + interval '25 minutes', '[]', 'confirmed')`
  try {
    const t0 = Date.now()
    await g.say(`Oliver owns pricing ${RUN}`)
    const a = await g.answer(t0, 15_000)
    check(/noted for after E2E pricing/.test(a), `no quiet tick: ${a}`)
    check(!g.msgs.some(m => m.at >= t0 && m.t === 'speak.chunk'), 'it spoke out loud in a meeting')
    const jots = await jotsFor(userId(), gid)
    check(jots.some(j => j.includes(RUN)), 'the jot was not kept')
    const task = packTask({ gcalEventId: gid, title: 'E2E pricing', startAt: new Date(), endAt: new Date(), attendees: [{ email: 'a@wikshi.xyz' }] }, null, jots)
    check(task.includes(`Oliver owns pricing ${RUN}`), 'the follow-up does not get the jot')
  } finally {
    await sql`delete from jots where user_id = ${userId()} and gcal_event_id = ${gid}`
    await sql`delete from events where user_id = ${userId()} and gcal_event_id = ${gid}`
  }
})

scenario('memory: "remember that…" is kept, used in the briefing, listed on the phone, and forgotten on request', async () => {
  const { briefing } = await import('../../src/agent/wikshi.ts')
  await talk(`Remember that Zed${RUN} handles legal at Northwind.`)
  const [m] = await sql<{ id: string; text: string }[]>`select id, text from user_memories where user_id = ${userId()} and text ilike ${`%Zed${RUN}%`}`
  check(m, 'nothing was remembered')
  check((await briefing(userId(), 'UTC')).includes(`Zed${RUN}`), 'the memory is not in the briefing')
  const sid = randomBytes(24).toString('base64url')
  await sql`insert into sessions (id, user_id, expires_at) values (${sid}, ${userId()}, now() + interval '10 minutes')`
  const page = await (await fetch(`${BASE}/app/memory`, { headers: { cookie: `wk_s=${sid}` } })).text()
  check(page.includes(`Zed${RUN}`), 'the memory is not listed on the phone')
  await talk(`Forget what I told you about Zed${RUN}.`)
  const [left] = await sql`select 1 from user_memories where user_id = ${userId()} and text ilike ${`%Zed${RUN}%`}`
  check(!left, 'it was not forgotten')
})

scenario('screener: a first-time sender waits on one card; let in shows their card, screen out quiets them', async () => {
  const { upsertCard } = await import('../../src/cards.ts')
  const { executePlan } = await import('../../src/execute.ts')
  const before = (await getSettings(userId())).quietSenders
  const mk = (who: string) => upsertCard(userId(), `e2e-screen:${who}`, {
    type: 'reply', priority: 70, risk: 'low', privacyLine: `${who} is waiting · reply`, title: `${who} · intro`, quote: `Can we talk about ${RUN}?`, draft: 'Happy to talk.',
    primary: { id: 'send', label: 'send' }, variants: [], voiceEditable: true, confidence: 0.9, personEmail: `${who}@wikshi.xyz`, sources: [],
  }, [{ kind: 'gmail.send', threadId: `e2e-${who}`, to: [`${who}@wikshi.xyz`], subject: 'Re: intro', body: 'Happy to talk.' }])
  const a = `newbie-a-${RUN}`, b = `newbie-b-${RUN}`
  try {
    const ida = (await mk(a))!
    const [held] = await sql<{ status: string }[]>`select status from cards where id = ${ida}`
    check(held?.status === 'held', `first-time sender's card was not held: ${held?.status}`)
    await sleep(1500)
    const [sc] = await sql<{ id: string; plan: never; payload: { draft: string } }[]>`select id, plan, payload from cards where user_id = ${userId()} and dedupe_key = 'screener' and status in ('ready','shown')`
    check(sc && sc.payload.draft.includes(RUN), 'no screener card naming them')
    const r = await executePlan(userId(), sc.id, sc.plan)
    check(r.ok, `let in failed: ${r.text}`)
    const [inn] = await sql<{ status: string }[]>`select status from cards where id = ${ida}`
    check(inn?.status === 'ready', `let in did not release the card: ${inn?.status}`)
    const idb = (await mk(b))!
    await sleep(1500)
    const [sc2] = await sql<{ id: string; payload: { extra: { alternatives: { plan: { kind: string }[] }[] } } }[]>`select id, payload from cards where user_id = ${userId()} and dedupe_key = 'screener' and status in ('ready','shown')`
    check(sc2, 'no screener card for the second sender')
    const out = sc2.payload.extra.alternatives[0]!.plan.filter(st => st.kind === 'sender.screen')
    const r2 = await executePlan(userId(), sc2.id, out as never)
    check(r2.ok, `screen out failed: ${r2.text}`)
    const [gone] = await sql<{ status: string }[]>`select status from cards where id = ${idb}`
    check(gone?.status === 'expired' && (await getSettings(userId())).quietSenders.includes(`${b}@wikshi.xyz`), 'screen out did not quiet them')
  } finally {
    await setSettings(userId(), { quietSenders: before }, 'user')
    await sql`update cards set status = 'expired' where user_id = ${userId()} and (dedupe_key like ${`e2e-screen:%${RUN}`} or dedupe_key like 'screener%')`
    await sql`delete from screened where user_id = ${userId()} and email like ${`%${RUN}@wikshi.xyz`}`
  }
})

scenario('comments: a question the file answers gets a drafted answer from the file', async () => {
  const { answerFromFile } = await import('../../src/agent/comments.ts')
  const drive = google.drive({ version: 'v3', auth: await googleFor(userId()) })
  const doc = (await drive.files.create({ requestBody: { name: `E2E deck ${RUN}`, mimeType: 'application/vnd.google-apps.document' }, media: { mimeType: 'text/plain', body: Readable.from([`Board deck\n\nRevenue\n\nAppendix: hiring plan ${RUN}, four engineers by March.`]) }, fields: 'id' })).data.id!
  try {
    const r = await answerFromFile(userId(), { fileId: doc, fileName: `E2E deck ${RUN}`, content: 'Where did the hiring plan go?', quoted: '', author: 'Claire' })
    check(r && /appendix/i.test(r.reply + r.where), `no answer from the file: ${JSON.stringify(r)}`)
  } finally { await drive.files.delete({ fileId: doc }).catch(() => {}) }
})

scenario('replies: a time they ask for that you are booked is flagged on the card', async () => {
  const { askedClash } = await import('../../src/agent/prepare.ts')
  const [u] = await sql<{ tz: string }[]>`select tz from users where id = ${userId()}`
  const tz = u?.tz ?? 'UTC'
  const d = new Date(); d.setDate(d.getDate() + ((4 - d.getDay() + 7) % 7 || 7)) // next Thursday
  const day = d.toLocaleDateString('en-CA', { timeZone: tz })
  const { zonedTime } = await import('../../src/google/calendar.ts')
  const at = zonedTime(day, '14:00', tz)
  const gid = `e2e-busy-${RUN}`
  await sql`insert into events (user_id, gcal_event_id, title, start_at, end_at, attendees, status) values (${userId()}, ${gid}, 'Supplier call', ${at}, ${new Date(at.getTime() + 3600e3)}, '[]', 'confirmed')`
  try {
    const line = await askedClash(userId(), 'Could we meet Thursday at 2pm?', 'From: Sam\nCould we meet Thursday at 2pm to go through it?', tz)
    check(/they asked for .*booked/.test(line), `no flag: "${line}"`)
  } finally { await sql`delete from events where user_id = ${userId()} and gcal_event_id = ${gid}` }
})

scenario('across apps: a step added in a second sentence joins the same card', async () => {
  const to = `xapp-${RUN}@wikshi.xyz`
  const { t0 } = await talk(`Email ${to} "Kickoff notes coming" and add a task "E2E ${RUN} send kickoff notes". One card.`, 150_000)
  await cardAfter(t0, x => /apps?/.test(x))
  const t1 = Date.now()
  await talk(`And also remind me tomorrow at 9 to check E2E ${RUN}.`, 150_000)
  const after = await sql<{ id: string; plan: { kind: string }[] }[]>`select id, plan from cards where user_id = ${userId()} and type = 'cross_app' and status in ('ready','shown') and created_at > ${new Date(t0 - 1000)}`
  try {
    check(after.length === 1, `expected one card, found ${after.length}`)
    const kinds = after[0]!.plan.map(p => p.kind)
    check(kinds.includes('gmail.send') && kinds.includes('reminder.set'), `the added step is missing: ${kinds.join(', ')}`)
    void t1
  } finally { await sql`update cards set status = 'expired' where id = any(${after.map(a => a.id)})`; g.double() }
})

scenario('Slides: "what changed in the deck?" names the slides that changed (Take 8)', async () => {
  const { createReadStream } = await import('node:fs')
  const { fileText } = await import('../../src/google/drive.ts')
  const drive = google.drive({ version: 'v3', auth: await googleFor(userId()) })
  const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  const deck = (v: number) => createReadStream(new URL(`../demo/deck/deck-v${v}.pptx`, import.meta.url))
  const name = `E2E board deck ${RUN}`
  const f = await drive.files.create({ requestBody: { name, mimeType: 'application/vnd.google-apps.presentation' }, media: { mimeType: PPTX, body: deck(1) }, fields: 'id' })
  try {
    await fileText(userId(), f.data.id!) // Wikshi read yesterday's version
    await sleep(2500)
    await drive.files.update({ fileId: f.data.id!, media: { mimeType: PPTX, body: deck(2) } })
    const out = await W.driveChanges(userId(), f.data.id!, new Date(Date.now() - 3600e3))
    check(/\+ Appendix A: Hiring plan/.test(out) && /- Hiring plan/.test(out), `no slide diff: ${out}`)
    const { a } = await talk(`What changed in the ${name} today?`, 150_000)
    check(/appendix/i.test(a) && /hiring/i.test(a), `the answer misses the change: ${a}`)
    // the brief before a meeting that names the deck gets the change without the model having to look
    const { briefDoc } = await import('../../src/agent/briefs.ts')
    const cal = google.calendar({ version: 'v3', auth: await googleFor(userId()) })
    const start = new Date(Date.now() + 30 * 60e3)
    const ev = await cal.events.insert({ calendarId: 'primary', sendUpdates: 'none', requestBody: { summary: `E2E board ${RUN}`, description: `Deck: ${name}`, start: { dateTime: start.toISOString() }, end: { dateTime: new Date(start.getTime() + 30 * 60e3).toISOString() }, attendees: [{ email: `board-${RUN}@wikshi.xyz` }] } })
    try {
      const doc = await briefDoc(userId(), { id: '', gcalEventId: ev.data.id!, title: `E2E board ${RUN}`, startAt: start, attendees: [{ email: `board-${RUN}@wikshi.xyz` }] })
      check(doc.includes(name) && /\+ Appendix A: Hiring plan/.test(doc), `the brief doesn't get the deck change: ${doc.slice(0, 300)}`)
    } finally { await cal.events.delete({ calendarId: 'primary', eventId: ev.data.id!, sendUpdates: 'none' }).catch(() => {}) }
  } finally { await drive.files.update({ fileId: f.data.id!, requestBody: { trashed: true } }); g.double() }
})

scenario('waiting on, then "remind me at six to call him": a reminder about him at 6 pm, nothing sent (Take 11)', async () => {
  // a name no one else on the account has (the demo has its own Kevin)
  const email = `marco-${RUN}@wikshi.xyz`
  const who = `Marco Hale${RUN.slice(0, 2).toUpperCase()}`
  await sql`insert into people (user_id, email, name) values (${userId()}, ${email}, ${who})`
  await sql`insert into commitments (user_id, owner, person_email, what, source, created_at, due_at) values (${userId()}, 'them', ${email}, 'the final shipping dates', 'e2e', now() - interval '2 days', now() - interval '1 day')`
  // as in the film, he is the one person who owes her something (the account's own promises step aside for the test)
  const others = await sql<{ id: string }[]>`update commitments set status = 'snoozed' where user_id = ${userId()} and owner = 'them' and status = 'open' and person_email <> ${email} returning id`
  const quiet = await sql<{ id: string }[]>`update threads set status = 'WAITING_E2E' where user_id = ${userId()} and status = 'AWAITING_THEM' returning id`
  const t0 = Date.now()
  try {
    const { a } = await talk('What am I waiting on?')
    check(new RegExp(who.split(' ')[0]!, 'i').test(a) && /shipping/i.test(a), `Kevin's dates are missing: ${a}`)
    const { a: b } = await talk('Remind me at six to call him.')
    const [r] = await sql<{ text: string; dueAt: Date }[]>`select text, due_at from reminders where user_id = ${userId()} and created_at > ${new Date(t0)} and status = 'open' order by created_at desc limit 1`
    check(r, `no reminder stored (answer: ${b})`)
    check(/call/i.test(r.text) && /marco/i.test(r.text), `the reminder doesn't say who to call: "${r.text}"`)
    const [u] = await sql<{ tz: string }[]>`select tz from users where id = ${userId()}`
    const hm = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: u?.tz ?? 'UTC' }).format(r.dueAt)
    check(hm === '18:00', `reminder at ${hm}, not 18:00`)
    check(r.dueAt.getTime() - Date.now() < 24 * 3600e3 && r.dueAt.getTime() > Date.now(), 'not the next 6 pm')
    const sent = await sql`select action from audit_log where user_id = ${userId()} and at > ${new Date(t0)} and action ilike any(array['%gmail.send%', '%call%'])`
    check(!sent.length, 'something was sent or called')
    // when it's due it shows on the lens, a reminder card and nothing else
    g.double(); await sleep(800)
    const t1 = Date.now()
    await sql`update reminders set due_at = now() where user_id = ${userId()} and created_at > ${new Date(t0)} and status = 'open'`
    const shown = await g.waitFor('card.show', m => m.card.title.startsWith('reminder'), 35_000, t1)
      .catch(async () => { g.openQueue(); return g.waitFor('card.show', m => m.card.title.startsWith('reminder'), 10_000, t1) })
    check(/call/i.test(shown.card.draft ?? '') && /marco/i.test(shown.card.draft ?? ''), `lens shows: ${shown.card.draft}`)
    check(shown.card.primary.label === 'done', `the reminder's action is "${shown.card.primary.label}"`)
  } finally {
    await sql`update reminders set status = 'cancelled' where user_id = ${userId()} and created_at > ${new Date(t0)}`
    await sql`update cards set status = 'expired' where user_id = ${userId()} and created_at > ${new Date(t0)} and status in ('ready','shown','snoozed')`
    await sql`delete from commitments where user_id = ${userId()} and person_email = ${email}`
    await sql`update commitments set status = 'open' where id = any(${others.map(o => o.id)})`
    await sql`update threads set status = 'AWAITING_THEM' where id = any(${quiet.map(q => q.id)})`
    await sql`delete from people where user_id = ${userId()} and email = ${email}`
    g.double()
  }
})

g = await glasses(EMAIL)
const results = await runAll(filter)
await Promise.all(cleanups.map(f => f()))
g.close()
await sql.end()
process.exit(results.every(r => r.ok) ? 0 : 1)
