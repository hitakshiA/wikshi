// Seeds "Emma's day" for the demo video on a connected test account. Run from apps/server:
//   DEMO_EMAIL=<account> node --env-file=../../.env test/demo/seed-emma.ts <phase> [--board-in-min=120]
// Phases, in filming order:
//   base     settings, Drive (finance sheet, partner tracker, launch plan, Arden folder), the board
//            deck in Slides (yesterday's version, then this morning's edit that moved the hiring plan
//            to the appendix, and Claire's comment asking where it went), Notion (Deals database +
//            Arden notes, old rows cleared first), the calendar (board call, a supplier call that
//            clashes, a launch review that runs into it, Thursday 2 pm booked), Kevin's promise from
//            Monday, and the morning mail (Claire's questions, Jay's deck thread, everyday replies,
//            Ryan asking for Thursday 2 pm, a recruiter she has never written to, 11 newsletters)
//   notes    the board call's notes in Docs (run after the board call ends: the follow-up reads them)
//   deal     Dana's email with the signed Arden contract (PDF attached)
//   reset    expire every open card on the account, so the queue starts clean
//   tidy     right before filming: close threads from outside the demo cast (Google's comment
//            notification, real mail that arrived meanwhile) and rebuild the newsletter bundle
//   deck     only the Slides deck, its edit and Claire's comment (CLAIRE_EMAIL: a second connected
//            Google account that plays Claire; its Google profile name is what the comment shows)
// All other people are @wikshi.xyz addresses we own. Nothing is sent to anyone real.
import { Readable } from 'node:stream'
import { createReadStream } from 'node:fs'
import { google } from 'googleapis'
import { sql } from '../../src/db.ts'
import { googleFor } from '../../src/google/oauth.ts'
import { setSettings } from '../../src/settings.ts'
import { callNotion, notionToken } from '../../src/notion/mcp.ts'
import { openComments, fileText } from '../../src/google/drive.ts'
import { prepareFyiBundle } from '../../src/agent/promises.ts'

const EMAIL = process.env.DEMO_EMAIL
if (!EMAIL) throw new Error('set DEMO_EMAIL to the connected demo account')
const phase = process.argv[2] ?? 'base'
const boardIn = Number(process.argv.find(a => a.startsWith('--board-in-min='))?.split('=')[1] ?? 120)
const DEMO_SUBJECTS = new Set(['Before the board call', 'Shipment dates', 'Launch deck for the retail pitch', 'Venue headcount', 'Press embargo', 'Packaging renders', 'Arden: signed contract', 'Chief Operating Officer search', 'Quick sync on retail pricing', 'Caterer',
  'This week in product launches', 'Retail Pulse: holiday shelf space', 'Founder Notes #212', 'Design Digest: packaging that sells', 'Your receipt for November', 'Your trip receipt',
  'Events near you this week', 'Market Brief: Monday', 'New episodes for you', 'Hiring Weekly digest', 'Your order has shipped'])
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

const [u] = await sql<{ id: string; tz: string }[]>`select id, tz from users where email = ${EMAIL.toLowerCase()}`
if (!u) throw new Error('no such user')
const userId = u.id
// the persona's name on greetings and sign-offs (DEMO_NAME), e.g. a shared guest account playing Emma
if (process.env.DEMO_NAME) await sql`update users set name = ${process.env.DEMO_NAME.replace(/_/g, " ")}, is_demo = true where id = ${userId}` // "Emma_Clarke": Render jobs have no shell to quote a space
// a demo-scoped account only sees its Wikshi Drive folder: everything seeded goes in there
const [scope] = await sql<{ root: string | null }[]>`select case when is_demo then settings->>'driveRoot' end as root from users where id = ${userId}`
const ROOT = scope?.root ? [scope.root] : undefined
const auth = await googleFor(userId)
const drive = google.drive({ version: 'v3', auth })
const cal = google.calendar({ version: 'v3', auth })
const gmail = google.gmail({ version: 'v1', auth })
const tasks = google.tasks({ version: 'v1', auth })

async function mail(from: string, subject: string, text: string, attachments?: { filename: string; content: string }[]) {
  // Resend delivers it for real; when its daily quota is used up (or SEED_INSERT=1), the same message
  // is put straight into the inbox through Gmail's API instead
  if (process.env.SEED_INSERT !== '1') {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST', headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from, to: [EMAIL], subject, text, ...(attachments ? { attachments } : {}) }),
    })
    if (r.ok) { await sleep(700); return } // Resend rate limit
    const why = await r.text()
    if (!(r.status === 429 || /quota|limit/i.test(why))) throw new Error(`resend ${r.status}: ${why}`)
    console.log(`  resend quota reached: inserting "${subject}" instead`)
  }
  const date = new Date().toUTCString()
  const head = [`From: ${from}`, `To: ${EMAIL}`, `Subject: ${subject}`, `Date: ${date}`, `Message-ID: <seed-${Date.now()}-${Math.random().toString(36).slice(2)}@wikshi.xyz>`, 'MIME-Version: 1.0']
  const raw = !attachments?.length
    ? [...head, 'Content-Type: text/plain; charset="UTF-8"', '', text].join('\r\n')
    : [...head, 'Content-Type: multipart/mixed; boundary="sb"', '', '--sb', 'Content-Type: text/plain; charset="UTF-8"', '', text,
      ...attachments.flatMap(a => ['--sb', `Content-Type: ${/\.pdf$/i.test(a.filename) ? "application/pdf" : "application/octet-stream"}; name="${a.filename}"`, 'Content-Transfer-Encoding: base64', `Content-Disposition: attachment; filename="${a.filename}"`, '', a.content]), '--sb--'].join('\r\n')
  await gmail.users.messages.insert({ userId: 'me', internalDateSource: 'dateHeader', requestBody: { raw: Buffer.from(raw).toString('base64url'), labelIds: ['INBOX', 'UNREAD'] } })
}
async function waitThread(subject: string) {
  for (let i = 0; i < 40; i++) {
    const id = (await gmail.users.threads.list({ userId: 'me', q: `in:anywhere subject:"${subject}"` })).data.threads?.[0]?.id
    if (id) return id
    await sleep(2000)
  }
  throw new Error(`never arrived: ${subject}`)
}
async function file(name: string, mimeType: string, csvOrText: string, srcType: string, parents: string[] | undefined = ROOT) {
  const old = (await drive.files.list({ q: `name = '${name.replace(/'/g, "\\'")}' and trashed = false`, fields: 'files(id)' })).data.files ?? []
  for (const f of old) await drive.files.update({ fileId: f.id!, requestBody: { trashed: true } })
  const f = await drive.files.create({ requestBody: { name, mimeType, ...(parents ? { parents } : {}) }, media: { mimeType: srcType, body: Readable.from([csvOrText]) }, fields: 'id,webViewLink' })
  console.log('drive', name, f.data.id)
  return f.data.id!
}
/** A one-page PDF with a few lines of text (the signed contract). */
function pdf(lines: string[]) {
  const text = lines.map((l, i) => `BT /F1 12 Tf 72 ${720 - i * 20} Td (${l.replace(/[()\\]/g, '')}) Tj ET`).join('\n')
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
  let out = '%PDF-1.4\n'; const offs: number[] = []
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n` })
  const x = out.length
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`
  return Buffer.from(out).toString('base64')
}

if (phase === 'reset') {
  const r = await sql`update cards set status = 'expired' where user_id = ${userId} and status in ('ready','shown','snoozed')`
  console.log('expired cards', r.count)
  // old doc comments from earlier tests: resolve them so they don't come back as cards
  for (const c of await openComments(userId, { email: EMAIL.toLowerCase(), first: 'Emma' }).catch(() => [])) {
    await drive.replies.create({ fileId: c.fileId, commentId: c.commentId, fields: 'id', requestBody: { content: 'Done.', action: 'resolve' } }).catch(() => {})
    console.log('resolved old comment on', c.fileName)
  }
  // old threads never come back as cards: close them all in Wikshi (Gmail itself is left alone)
  await sql`update threads set status = 'DONE' where user_id = ${userId}`
  await sql`update commitments set status = 'done' where user_id = ${userId} and status = 'open'`
  // the recruiter must arrive as someone new again
  await sql`delete from screened where user_id = ${userId} and email like '%@wikshi.xyz'`
  await sql`update reminders set status = 'cancelled' where user_id = ${userId} and status in ('open','shown')`
  // test runs leave meetings behind ("E2E invite 1a2b3c"): they'd clash with Emma's day on the lens
  const TEST = /^(E2E |Vendor sync |att debug|Pricing deck review)/
  const evs = (await cal.events.list({ calendarId: 'primary', singleEvents: true, maxResults: 250, timeMin: new Date(Date.now() - 864e5).toISOString(), timeMax: new Date(Date.now() + 14 * 864e5).toISOString() })).data.items ?? []
  let gone = 0
  for (const e of evs.filter(x => TEST.test(x.summary ?? ''))) { await cal.events.delete({ calendarId: 'primary', eventId: e.id!, sendUpdates: 'none' }).catch(() => {}); gone++ }
  await sql`delete from events where user_id = ${userId} and title ~ ${TEST.source}`
  console.log('test meetings removed', gone)
}

if (phase === 'base') {
  // who she is on this account (drafts sign as Emma; shared files are view-only)
  await sql`update users set name = 'Emma Clarke' where id = ${userId}`
  await setSettings(userId, { signOff: 'Emma', shareRole: 'reader', taskHome: 'notion' })

  // Drive
  for (const f of (await drive.files.list({ q: "name contains 'Northwind' and trashed = false", fields: 'files(id,name)' })).data.files ?? []) {
    await drive.files.update({ fileId: f.id!, requestBody: { trashed: true } }); console.log('trashed old', f.name)
  }
  const folder = (await drive.files.list({ q: "name = 'Arden' and mimeType = 'application/vnd.google-apps.folder' and trashed = false", fields: 'files(id)' })).data.files?.[0]?.id
    ?? (await drive.files.create({ requestBody: { name: 'Arden', mimeType: 'application/vnd.google-apps.folder', ...(ROOT ? { parents: ROOT } : {}) }, fields: 'id' })).data.id
  console.log('drive folder Arden', folder)
  await file('Finance plan 2026', 'application/vnd.google-apps.spreadsheet',
    'Month,Cash in bank,Monthly burn,Runway (months)\nAugust,"$2,940,000","$205,000",14.3\nSeptember,"$2,760,000","$198,000",13.9\nOctober,"$3,620,000","$210,000",17.2\nNovember,"$3,050,000","$216,000",14.1\n', 'text/csv')
  await file('Partner tracker', 'application/vnd.google-apps.spreadsheet',
    'Partner,Stage,Owner,Launch stores,Next step\nArden,Legal review,Emma,200,Signature\nHarbor & Co,Proposal,Ben,40,Pricing call\nAlpine Retail,Intro,Lucy,25,Demo\n', 'text/csv')
  await file('Launch plan', 'application/vnd.google-apps.document',
    'Launch plan\n\nLaunch date: 15 December.\nPress embargo: 9am on launch day.\nLaunch partners: Arden (200 stores, in legal review), Harbor & Co (proposal).\nOpen questions: final packaging renders, venue headcount, supplier shipment dates.\n', 'text/plain')

  // Notion: the Deals database (made once) and the deal notes (skipped when this account has no Notion connected)
  const ds = '421ca3de-eb36-81f7-bf1a-000bee251ae9'
  if (await notionToken(userId)) {
  { // earlier runs left rows and notes behind: two "Arden"s would make Wikshi ask which one
    const rows = JSON.parse(await callNotion(userId, 'notion-query-data-sources', { data: { mode: 'sql', data_source_urls: [`collection://${ds}`], query: `SELECT url FROM [collection://${ds}]`, params: [] } })) as { results?: { url: string }[] }
    const old = (rows.results ?? []).map(r => r.url.split('/').pop()!.split('-').pop()!)
    for (const q of ['Northwind deal notes', 'Arden deal notes']) {
      const r = JSON.parse(await callNotion(userId, 'notion-search', { query: q, page_size: 10 })) as { results?: { id: string; title: string }[] }
      for (const x of r.results ?? []) if (x.title === q) old.push(x.id)
    }
    if (old.length) await callNotion(userId, 'notion-delete-pages', { page_ids: old, user_confirmed: true })
    console.log('notion cleared', old.length)
  }
  await callNotion(userId, 'notion-create-pages', { parent: { type: 'data_source_id', data_source_id: ds }, allow_async: false, pages: [
    { properties: { Name: 'Arden', Stage: 'Legal review', Owner: 'Emma', 'Next step': 'Signature from Dana' }, content: 'Arden: launch partner, 200 stores. Status: final legal review with Dana\'s team. Signature expected this week. Price agreed. Open: Claire offered to review retail pricing before signature. Next: signed contract, then the launch kit.' },
    { properties: { Name: 'Harbor & Co', Stage: 'Proposal', Owner: 'Ben', 'Next step': 'Pricing call' } },
    { properties: { Name: 'Alpine Retail', Stage: 'Lead', Owner: 'Lucy', 'Next step': 'Demo' } },
  ] }).then(() => console.log('notion Deals rows'))
  await callNotion(userId, 'notion-create-pages', { parent: { page_id: '421ca3deeb3681f8a68de612d9bd8617' }, allow_async: false, pages: [
    { properties: { title: 'Arden deal notes' }, content: '# Arden deal notes\nStage: final legal review (Dana\'s team).\nScope: 200 stores at launch.\nSignature expected: this week.\nRunway impact: first Arden revenue in January.\nOpen points: none on price; legal wording only.' },
  ] }).then(() => console.log('notion Arden deal notes'))

  } else console.log('notion not connected: skipped Deals rows and deal notes')

  // Google Tasks
  const list = (await tasks.tasklists.list({ maxResults: 1 })).data.items?.[0]?.id ?? '@default'
  await tasks.tasks.insert({ tasklist: list, requestBody: { title: 'Confirm the venue', due: new Date(Date.now() + 2 * 864e5).toISOString() } })
  console.log('google task Confirm the venue')

  // The morning's mail
  await mail('Claire Bennett <claire@wikshi.xyz>', 'Before the board call', 'Hi Emma,\n\nBefore we speak this afternoon: what is our runway right now, and where is the Arden deal?\n\nThanks,\nClaire')
  await mail('Jay Turner <jay@wikshi.xyz>', 'Launch deck for the retail pitch', 'Hi Emma,\n\nCould you send me the latest launch deck before our retail pitch? I want to walk through it with the team.\n\nJay')
  const jt = await waitThread('Launch deck for the retail pitch')
  // her promise, in her own sent mail (in that thread)
  const jm = (await gmail.users.threads.get({ userId: 'me', id: jt, format: 'metadata', metadataHeaders: ['Message-ID'] })).data.messages?.[0]
  const mid = jm?.payload?.headers?.find(h => h.name?.toLowerCase() === 'message-id')?.value ?? ''
  const raw = Buffer.from(`To: jay@wikshi.xyz\r\nSubject: Re: Launch deck for the retail pitch\r\nIn-Reply-To: ${mid}\r\nReferences: ${mid}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHi Jay,\r\n\r\nYes, I'll send you the latest launch deck by noon.\r\n\r\nEmma`).toString('base64url')
  await gmail.users.messages.send({ userId: 'me', requestBody: { raw, threadId: jt } })
  console.log('sent: promise to Jay')
  await mail('Ben Carter <ben@wikshi.xyz>', 'Venue headcount', 'Hi Emma,\n\nCan I tell the venue we\'ll have 120 guests at the launch? They need a number today.\n\nBen')
  await mail('Sophie Hall <sophie@wikshi.xyz>', 'Press embargo', 'Hi Emma,\n\nQuick check: is the embargo still 9am on launch day? I\'m briefing two journalists tomorrow.\n\nSophie')
  await mail('Ryan Brooks <ryan@wikshi.xyz>', 'Quick sync on retail pricing', 'Hi Emma,\n\nCould we do 30 minutes on Thursday at 2pm to go through retail pricing for Harbor & Co?\n\nRyan')
  await mail('Lucy Ward <lucy@wikshi.xyz>', 'Packaging renders', 'Hi Emma,\n\nThe final packaging renders are in the shared folder. Could you sign them off so we can send them to print?\n\nLucy')
  const news = [
    ['Launch Weekly <news@wikshi.xyz>', 'This week in product launches'], ['Retail Pulse <digest@wikshi.xyz>', 'Retail Pulse: holiday shelf space'],
    ['Founder Notes <notes@wikshi.xyz>', 'Founder Notes #212'], ['Design Digest <design@wikshi.xyz>', 'Design Digest: packaging that sells'],
    ['Cloud Storage <billing@wikshi.xyz>', 'Your receipt for November'], ['Travel Desk <travel@wikshi.xyz>', 'Your trip receipt'],
    ['Events Today <events@wikshi.xyz>', 'Events near you this week'], ['Market Brief <brief@wikshi.xyz>', 'Market Brief: Monday'],
    ['Podcast Picks <pods@wikshi.xyz>', 'New episodes for you'], ['Hiring Weekly <jobs@wikshi.xyz>', 'Hiring Weekly digest'],
    ['Office Supplies <orders@wikshi.xyz>', 'Your order has shipped'],
  ]
  for (const [from, subject] of news) await mail(from!, subject!, `${subject}\n\nRead online. You are receiving this because you subscribed. Unsubscribe any time.`)
  console.log('mail sent')
}


if (phase === 'base' || phase === 'deck') {
  // The board deck, a real Slides file. Yesterday's version (Wikshi read it then), this morning's edit
  // that moved the hiring plan to the appendix, then Claire's question on it from her own account.
  const PPTX = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  const deck = (v: number) => createReadStream(new URL(`./deck/deck-v${v}.pptx`, import.meta.url))
  for (const f of (await drive.files.list({ q: "name = 'Launch deck v7' and trashed = false", fields: 'files(id)' })).data.files ?? [])
    await drive.files.update({ fileId: f.id!, requestBody: { trashed: true } })
  const f = await drive.files.create({ requestBody: { name: 'Launch deck v7', mimeType: 'application/vnd.google-apps.presentation', ...(ROOT ? { parents: ROOT } : {}) }, media: { mimeType: PPTX, body: deck(1) }, fields: 'id' })
  const deckId = f.data.id!
  await fileText(userId, deckId) // Wikshi saw yesterday's version (it keeps the text to say what changed)
  await sql`update file_snapshots set taken_at = now() - interval '20 hours' where user_id = ${userId} and file_id = ${deckId}`
  await sleep(3000)
  await drive.files.update({ fileId: deckId, media: { mimeType: PPTX, body: deck(2) } })
  console.log('drive Launch deck v7 (Slides), edited', deckId)
  const claireEmail = (process.env.CLAIRE_EMAIL ?? 'hitakshia089@gmail.com').toLowerCase()
  const [claire] = await sql<{ id: string }[]>`select id from users where email = ${claireEmail}`
  if (!claire) console.log('no Claire account connected: skipped the comment')
  else {
    await drive.permissions.create({ fileId: deckId, sendNotificationEmail: false, requestBody: { type: 'user', role: 'commenter', emailAddress: claireEmail } })
    const cd = google.drive({ version: 'v3', auth: await googleFor(claire.id) })
    await cd.comments.create({ fileId: deckId, fields: 'id', requestBody: { content: 'Where did the hiring plan go? I can\'t find it in the deck anymore.' } })
    console.log('comment on the deck from the Claire account')
  }
}

if (phase === 'base' || phase === 'history') {
  // she has written to her regulars before (so their replies aren't "someone new"); inserted into Sent, not sent
  for (const [to, subj, body] of [
    ['claire@wikshi.xyz', 'Q3 update', 'Hi Claire, the Q3 numbers are in the board folder. Emma'],
    ['ben@wikshi.xyz', 'Launch venue', 'Ben, thanks for the two venue quotes. Emma'],
    ['sophie@wikshi.xyz', 'Press list', 'Sophie, thanks for the press list. Emma'],
    ['lucy@wikshi.xyz', 'Packaging brief', 'Lucy, here is the packaging brief. Emma'],
    ['dana@wikshi.xyz', 'Arden terms', 'Hi Dana, our redlines are attached. Emma'],
    ['kevin.lee@wikshi.xyz', 'Shipment dates', 'Hi Kevin, can you confirm the shipment dates? Emma'],
    ['oliver@wikshi.xyz', 'Board pack', 'Oliver, the board pack is ready. Emma'],
    ['ryan@wikshi.xyz', 'Harbor pricing', 'Ryan, thanks for the Harbor & Co price sheet, it looks good. Emma'],
  ]) {
    const raw = Buffer.from(`To: ${to}\r\nFrom: ${EMAIL}\r\nSubject: ${subj}\r\nDate: ${new Date(Date.now() - 20 * 864e5).toUTCString()}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`).toString('base64url')
    await gmail.users.messages.insert({ userId: 'me', internalDateSource: 'dateHeader', requestBody: { raw, labelIds: ['SENT'] } })
  }
  console.log('sent history inserted')

  { // Kevin promised the shipping dates on Monday and hasn't sent them ("what am I waiting on?")
    const day = (d: Date) => new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: u.tz }).format(d)
    let mon = new Date(Date.now() - 864e5)
    while (day(mon) !== 'Mon') mon = new Date(mon.getTime() - 864e5)
    const ask = (await gmail.users.messages.list({ userId: 'me', q: 'in:sent to:kevin.lee@wikshi.xyz subject:"Shipment dates"', maxResults: 1 })).data.messages?.[0]
    const raw = Buffer.from(`From: Kevin Lee <kevin.lee@wikshi.xyz>\r\nTo: ${EMAIL}\r\nSubject: Re: Shipment dates\r\nDate: ${new Date(mon.setUTCHours(4, 30, 0, 0)).toUTCString()}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHi Emma,\r\n\r\nThe factory is finalising the schedule. I will send you the final shipping dates by Wednesday.\r\n\r\nKevin`).toString('base64url')
    await gmail.users.messages.insert({ userId: 'me', internalDateSource: 'dateHeader', requestBody: { raw, labelIds: ['INBOX'], ...(ask?.threadId ? { threadId: ask.threadId } : {}) } })
    console.log('Kevin promise (Monday) inserted')
  }

  await mail('Ben Carter <ben@wikshi.xyz>', 'Caterer', 'Hi Emma,\n\nCould you email Grace at the caterers (grace@wikshi.xyz) the launch date (15 December) and the 120 headcount? She needs it from you directly.\n\nBen')
  await mail('Mark Ellis <mark@wikshi.xyz>', 'Chief Operating Officer search', 'Hi Emma,\n\nI lead consumer searches at an executive search firm. I am working on a COO role for a fast-growing retail brand and you came to mind. Would you have 20 minutes next week?\n\nBest,\nMark Ellis')
}

if (phase === 'base' || phase === 'calendar') {
  // earlier copies of the demo meetings go first, so there is exactly one of each
  const window = { timeMin: new Date(Date.now() - 2 * 864e5).toISOString(), timeMax: new Date(Date.now() + 8 * 864e5).toISOString() }
  for (const title of ['Launch review', 'Board call', 'Supplier call', 'Investor update']) {
    const old = (await cal.events.list({ calendarId: 'primary', q: title, singleEvents: true, ...window })).data.items ?? []
    for (const e of old.filter(x => x.summary === title)) await cal.events.delete({ calendarId: 'primary', eventId: e.id!, sendUpdates: 'none' }).catch(() => {})
  }
  await sql`update cards set status = 'expired' where user_id = ${userId} and type = 'conflict' and status in ('ready','shown','snoozed')`
  // Calendar: a launch review that runs into the board call, the board call, and a supplier call that clashes with it
  const B = new Date(Math.ceil((Date.now() + boardIn * 60e3) / (15 * 60e3)) * 15 * 60e3)
  const at = (min: number) => new Date(B.getTime() + min * 60e3).toISOString()
  const ev = async (summary: string, s: number, e: number, attendees: string[], description = '') => {
    const r = await cal.events.insert({ calendarId: 'primary', sendUpdates: 'none', requestBody: { summary, description, start: { dateTime: at(s) }, end: { dateTime: at(e) }, attendees: attendees.map(email => ({ email })) } })
    console.log('event', summary, at(s))
    return r.data.id
  }
  await ev('Launch review', -60, 0, ['ben@wikshi.xyz', 'lucy@wikshi.xyz'])
  await ev('Board call', 0, 60, ['claire@wikshi.xyz', 'oliver@wikshi.xyz'], 'Quarterly board call. Deck: Launch deck v7.')
  await ev('Supplier call', 15, 45, ['kevin.lee@wikshi.xyz'], 'Shipment dates with Kevin Lee, our supplier in Shenzhen (China Standard Time).')
  { // Thursday 2 pm is taken (Ryan asks for exactly that)
    const ymd = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: u.tz }).format(d)
    const wd = (d: Date) => new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: u.tz }).format(d)
    let th = new Date(Date.now() + 864e5)
    while (wd(th) !== 'Thu') th = new Date(th.getTime() + 864e5)
    await cal.events.insert({ calendarId: 'primary', sendUpdates: 'none', requestBody: { summary: 'Investor update', start: { dateTime: `${ymd(th)}T14:00:00`, timeZone: u.tz }, end: { dateTime: `${ymd(th)}T15:00:00`, timeZone: u.tz }, attendees: [{ email: 'oliver@wikshi.xyz' }] } })
    console.log('event Investor update', ymd(th), '14:00')
  }

}

if (phase === 'deal') {
  await mail('Dana Price <dana@wikshi.xyz>', 'Arden: signed contract', 'Hi Emma,\n\nGreat news: the Arden agreement is signed. The countersigned contract is attached.\n\nLooking forward to the launch,\nDana',
    [{ filename: 'Arden agreement (signed).pdf', content: pdf(['Arden Partner Agreement', 'Launch partner: 200 stores', 'Signed by both parties', 'Dana Price, Arden'])}])
  console.log('deal mail sent')
}


if (phase === 'base' || phase === 'unspam' || phase === 'deal' || phase === 'history') {
  if (phase !== 'unspam') await sleep(20_000) // let the mail land first
  // mail from new addresses can land in spam: put today's demo mail in the inbox, newest copy only
  const seen = new Set<string>()
  const msgs = (await gmail.users.messages.list({ userId: 'me', q: 'in:anywhere newer_than:2d from:wikshi.xyz', maxResults: 100 })).data.messages ?? []
  for (const m of msgs) {
    const meta = (await gmail.users.messages.get({ userId: 'me', id: m.id!, format: 'metadata', metadataHeaders: ['Subject'] })).data
    const subj = meta.payload?.headers?.[0]?.value ?? ''
    if (!DEMO_SUBJECTS.has(subj.replace(/^re:\s*/i, ''))) { if (meta.labelIds?.includes('INBOX')) await gmail.users.messages.modify({ userId: 'me', id: m.id!, requestBody: { removeLabelIds: ['INBOX'] } }); continue } // not Emma's day
    if (seen.has(subj)) { await gmail.users.messages.trash({ userId: 'me', id: m.id! }); continue } // list is newest first
    seen.add(subj)
    if (meta.labelIds?.includes('SPAM') || !meta.labelIds?.includes('INBOX')) await gmail.users.messages.modify({ userId: 'me', id: m.id!, requestBody: { removeLabelIds: ['SPAM'], addLabelIds: ['INBOX'] } })
  }
  console.log('demo mail in inbox', seen.size)
}

// the dashboard's Activity: only what was done for Emma's people (an earlier story's sends, invites
// and real test names stay out of the guest's view)
if (phase === 'tidy' || phase === 'activity') {
  const CAST = ['ben', 'claire', 'dana', 'grace', 'jay', 'kevin.lee', 'lucy', 'mark', 'oliver', 'ryan', 'sophie'].map(n => `${n}@wikshi.xyz`)
  const r = await sql`delete from executions e using cards c where c.id = e.card_id and c.user_id = ${userId}
    and not ((e.request::text || c.payload::text) ~ ${CAST.join('|')})`
  console.log('activity rows from outside the cast', r.count)
}
if (phase === 'tidy') {
  const r = await sql`update threads set status = 'DONE', analyzed_at = now() where user_id = ${userId} and last_at > now() - interval '3 days'
    and status is distinct from 'DONE' and coalesce(last_from, '') not like '%@wikshi.xyz' and lower(coalesce(last_from, '')) <> ${EMAIL.toLowerCase()}`
  console.log('closed threads from outside the cast', r.count)
  // an earlier demo world's mail (other names, other subjects) stays in Gmail but is closed in Wikshi
  const open = await sql<{ id: string; subject: string | null }[]>`select id, subject from threads where user_id = ${userId} and status is distinct from 'DONE' and last_at < now() - interval '3 hours'`
  const stale = open.filter(t => !DEMO_SUBJECTS.has((t.subject ?? '').replace(/^(re|fwd?):\s*/i, '')))
  if (stale.length) await sql`update threads set status = 'DONE', analyzed_at = now() where id = any(${stale.map(t => t.id)})`
  const gone = await sql`update cards c set status = 'expired' where c.user_id = ${userId} and c.status in ('ready','shown','held','snoozed') and c.type not in ('fyi','screener')
    and exists (select 1 from threads t where t.user_id = c.user_id and t.status = 'DONE' and c.payload::text like '%' || t.gmail_thread_id || '%')`
  console.log('closed old-story threads', stale.length, 'and their cards', gone.count)
  // an earlier world's meetings: cached events no longer on the calendar, clashes and recaps about them
  const KEEP = ['Launch review', 'Board call', 'Supplier call', 'Investor update']
  // Emma's people: anyone else on the account is from an earlier story
  const CAST = ['ben', 'claire', 'dana', 'grace', 'jay', 'kevin.lee', 'lucy', 'mark', 'oliver', 'ryan', 'sophie'].map(n => `${n}@wikshi.xyz`)
  const live = new Set(((await cal.events.list({ calendarId: 'primary', singleEvents: true, maxResults: 250, timeMin: new Date(Date.now() - 7 * 864e5).toISOString(), timeMax: new Date(Date.now() + 30 * 864e5).toISOString() })).data.items ?? []).map(e => e.id!))
  const cached = await sql<{ gcalEventId: string }[]>`select gcal_event_id from events where user_id = ${userId}`
  const dropped = cached.filter(e => !live.has(e.gcalEventId)).map(e => e.gcalEventId)
  if (dropped.length) await sql`delete from events where user_id = ${userId} and gcal_event_id = any(${dropped})`
  const meet = await sql`update cards set status = 'expired' where user_id = ${userId} and status in ('ready','shown','held','snoozed')
    and type in ('conflict','brief','rsvp','schedule','followup_pack','catchup') and not (payload::text ~ ${KEEP.join('|')}) and not (payload::text ~ ${CAST.join('|')})`
  // promises with people outside the cast (an earlier story's Raj, Ana, Priya...) are closed
  const owed = await sql`update commitments set status = 'done' where user_id = ${userId} and status = 'open' and not (coalesce(person_email, '') = any(${CAST}))`
  // and so are cards about them
  const others = await sql`update cards set status = 'expired' where user_id = ${userId} and status in ('ready','shown','held','snoozed') and type not in ('fyi','screener')
    and payload::text ~ '@' and not (payload::text ~ ${CAST.join('|')})`
  console.log('cards about people outside the cast', others.count)
  // doc comments on an earlier story's files: resolved, and their cards closed
  const FILES = ['Launch deck v7', 'Launch plan', 'Board call notes', 'Finance plan 2026', 'Partner tracker']
  for (const c of await openComments(userId, { email: EMAIL.toLowerCase(), first: 'Emma' }).catch(() => [])) {
    if (FILES.includes(c.fileName)) continue
    await drive.replies.create({ fileId: c.fileId, commentId: c.commentId, fields: 'id', requestBody: { content: 'Done.', action: 'resolve' } }).catch(() => {})
    console.log('resolved old comment on', c.fileName)
  }
  const docs = await sql`update cards set status = 'expired' where user_id = ${userId} and status in ('ready','shown','held','snoozed') and type = 'comment'
    and not (payload::text ~ ${FILES.join('|')})`
  console.log('old doc comment cards', docs.count)
  console.log('stale events', dropped.length, 'meeting cards', meet.count, 'commitments', owed.count)
  await sql`update cards set status = 'expired' where user_id = ${userId} and type = 'fyi' and status in ('ready','shown')`
  await prepareFyiBundle(userId)
  const [c] = await sql<{ title: string }[]>`select payload->>'title' as title from cards where user_id = ${userId} and type = 'fyi' and status in ('ready','shown')`
  console.log('bundle', c?.title)
  for (const x of await sql<{ type: string; title: string; line: string }[]>`select type, payload->>'title' as title, payload->>'privacyLine' as line from cards
    where user_id = ${userId} and status in ('ready','shown','held','snoozed') order by type, created_at`) console.log('open', x.type, '|', x.title, '|', x.line)
}

if (phase === 'notes') {
  await file('Board call notes', 'application/vnd.google-apps.document',
    'Board call notes\n\nDecisions:\n- Approve the launch budget as presented. Emma to send the final budget to Claire by Friday.\n- Move the press event to launch day. Emma to brief Sophie by Wednesday.\n- Hire a second supply-chain lead. Emma to open the role by Monday.\n\nIdeas (not decided): a second launch market next year.\n', 'text/plain')
}

process.exit(0)
