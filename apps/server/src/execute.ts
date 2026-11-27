import { onSent } from './world/sim.ts'
import { grant, replyComment } from './google/drive.ts'
import { archiveThreads, verifyArchived } from './google/gmail.ts'
import { createTask, taskExists, taskHomeOf, writeRow, rowIs, appendToPage, pageContains, notesTarget, createNotesInTarget, pageFromTemplate, pageTitled, attachFileToPage, pageHasFile, existingTask } from './notion/notion.ts'
import { callNotion, notionBusiness } from './notion/mcp.ts'
import { discussionHasMyReply, discussionResolved } from './notion/comments.ts'
import { createGoogleTask, googleTaskExists, saveDraft, draftExists, createDoc, docExists, focusTime, labelThreads, verifyLabels, writeSheetCells, sheetCellsAre, appendSheetRow, rangeHas, attachToEvent, eventHasAttachment, appendToDoc, docContains, completeGoogleTask, googleTaskDone, saveAttachment, docExists as fileExists, markWaiting, saveContact, contactExists, attachmentBytes, existingGoogleTask } from './google/workspace.ts'
import type { PlanStep } from '@wikshi/shared'
import { sql } from './db.ts'
import { getSettings, setSettings } from './settings.ts'
import { sendReply, verifySent, lastMessageMeta, sentThreadOf } from './google/gmail.ts'
import { config } from './config.ts'
import { rsvp, hold, move } from './google/calendar.ts'
import { log } from './log.ts'
import { runApiCall, verifyApiCall, runNotionCall } from './agent/core/run.ts'
import { snoozeLabel, unsubscribe, outOfOffice, eventStatus } from './google/later.ts'
import { driveFileForMail, gmailFileForMail, updateEvent, eventMatches, cancelEvent, copyFile, moveFile, placeOf, revokeAccess, hasAccess, replaceInDoc, countInDoc, folderNamed, replaceInSlides, countInSlides } from './google/more.ts'

// Runs a card's plan step by step. Each step is recorded in `executions`
// (unique per card+step), so a retry never repeats a completed step.
// After running, each step is verified against the real API.

async function demoGuard(userId: string, step: PlanStep) {
  const [u] = await sql<{ isDemo: boolean }[]>`select is_demo from users where id = ${userId}`
  if (!u?.isDemo) return
  const castOk = (e: string) => e.endsWith('@' + config.PERSONA_FROM_DOMAIN) || (process.env.DEMO_CAST_EMAILS ?? 'hitakshia089@gmail.com').split(',').includes(e)
  const recipients = step.kind === 'gmail.send' || step.kind === 'gmail.sendLater' ? [...step.to, ...(step.cc ?? [])] : step.kind === 'calendar.hold' ? step.attendees : step.kind === 'drive.grant' ? [step.email] : step.kind === 'gmail.draft' ? [...step.to, ...(step.cc ?? [])] : step.kind === 'docs.create' ? step.shareWith ?? [] : step.kind === 'calendar.update' ? step.add ?? [] : step.kind === 'api.call' ? [...(((step.body ?? {}) as { attendees?: { email?: string }[] }).attendees ?? []).map(a => a.email ?? ''), String(((step.body ?? {}) as { emailAddress?: string }).emailAddress ?? '')].filter(Boolean) : []
  const bad = recipients.filter(e => !castOk(e.toLowerCase()))
  if (bad.length) throw new Error(`demo account may only email the demo cast (blocked: ${bad.join(', ')})`)
}

export async function executePlan(userId: string, cardId: string, plan: PlanStep[]): Promise<{ ok: boolean; text: string }> {
  await sql`update cards set status = 'executing' where id = ${cardId}`
  lastCreated.delete(userId); lastSentThread.delete(userId) // "$new" means made in THIS plan
  try {
    for (const [i, step] of plan.entries()) {
      const [done] = await sql<{ result: Record<string, unknown> }[]>`select result from executions where card_id = ${cardId} and step_idx = ${i} and verified`
      if (done) {
        // a retry: later steps may still need what this one made
        if (step.kind === 'gmail.send' && done.result?.threadId) lastSentThread.set(userId, String(done.result.threadId))
        if (step.kind === 'docs.create' && done.result?.fileId) lastCreated.set(userId, String(done.result.fileId))
        continue
      }
      await demoGuard(userId, step)
      const result = await runStep(userId, resolveRefs(userId, step))
      const verified = await verifyStep(userId, step, result)
      await sql`insert into executions (card_id, step_idx, kind, request, result, verified)
        values (${cardId}, ${i}, ${step.kind}, ${sql.json(step as never)}, ${sql.json(result as never)}, ${verified})
        on conflict (card_id, step_idx) do update set result = excluded.result, verified = excluded.verified, error = null, at = now()`
      if (!verified) throw new Error(`could not verify ${step.kind}`)
      // demo world: the people on it answer, in character
      if (step.kind === 'gmail.send') void onSent(userId, String(result.messageId), step).catch(() => {})
      // a question went out: label the thread "Waiting on" until they answer (setting)
      if (step.kind === 'gmail.send' && step.threadId && /\?/.test(step.body) && (await getSettings(userId)).waitingLabel) void markWaiting(userId, step.threadId).catch(() => {})
    }
    await sql`update cards set status = 'executed' where id = ${cardId}`
    // the calendar just changed: refresh Wikshi's copy so answers and briefs see it right away
    if (plan.some(s => s.kind.startsWith('calendar.'))) void import('./google/calendar.ts').then(m => m.syncCalendar(userId)).catch(() => {})
    await sql`insert into audit_log (user_id, actor, action, card_id, detail)
      values (${userId}, 'user', 'card.executed', ${cardId}, ${sql.json({ steps: plan.map(s => s.kind) } as never)})`
    return { ok: true, text: summary(plan) }
  } catch (err) {
    log.error({ err, cardId }, 'plan failed')
    await sql`update cards set status = 'failed' where id = ${cardId}`
    await sql`insert into audit_log (user_id, actor, action, card_id, detail)
      values (${userId}, 'system', 'card.failed', ${cardId}, ${sql.json({ error: String(err) } as never)})`
    return { ok: false, text: 'failed · tap to retry' }
  }
}

const lastCreated = new Map<string, string>()
const lastSentThread = new Map<string, string>()

/** Steps later in a plan can point at what an earlier step made: "$new" = the doc just created. */
function resolveRefs(userId: string, step: PlanStep): PlanStep {
  const id = lastCreated.get(userId)
  if (step.kind === 'drive.grant' && step.fileId === '$new') return { ...step, fileId: id ?? '' }
  if ((step.kind === 'gmail.send' || step.kind === 'gmail.draft') && step.body.includes('$new_link'))
    return { ...step, body: step.body.replaceAll('$new_link', id ? `https://docs.google.com/document/d/${id}/edit` : '(link to follow)') }
  return step
}

/** Sends one email (a reply when threadId is set), with any files. Also used by send-later. */
export async function sendStep(userId: string, step: Extract<PlanStep, { kind: 'gmail.send' }>) {
  const meta = step.threadId ? await lastMessageMeta(userId, step.threadId) : null
  const files = [
    ...await Promise.all((step.files ?? []).map(f => gmailFileForMail(userId, f))),
    ...await Promise.all((step.driveFiles ?? []).map(f => driveFileForMail(userId, f.fileId))),
  ]
  const id = await sendReply(userId, {
    threadId: step.threadId, to: step.to, cc: step.cc, bcc: step.bcc, subject: step.subject, body: step.body, files,
    inReplyTo: step.inReplyTo ?? meta?.messageId, references: [meta?.references, meta?.messageId].filter(Boolean).join(' '),
  })
  const thread = step.threadId || await sentThreadOf(userId, String(id)).catch(() => '')
  if (thread) lastSentThread.set(userId, thread)
  return { messageId: id, threadId: thread }
}

async function runStep(userId: string, step: PlanStep): Promise<Record<string, unknown>> {
  switch (step.kind) {
    case 'gmail.send':
      return sendStep(userId, step)
    case 'gmail.sendLater': {
      const at = new Date(step.at)
      if (!(at.getTime() > Date.now())) return sendStep(userId, { ...step, kind: 'gmail.send' })
      const [r] = await sql<{ id: string }[]>`insert into scheduled_mail (user_id, kind, payload, due_at) values (${userId}, 'send', ${sql.json({ ...step, kind: 'gmail.send' } as never)}, ${at}) returning id`
      return { scheduledId: r!.id, at: at.toISOString() }
    }
    case 'gmail.snooze': {
      await labelThreads(userId, step.threadIds, [await snoozeLabel(userId)], ['INBOX'])
      const [r] = await sql<{ id: string }[]>`insert into scheduled_mail (user_id, kind, payload, due_at) values (${userId}, 'unsnooze', ${sql.json({ threadIds: step.threadIds } as never)}, ${new Date(step.until)}) returning id`
      return { scheduledId: r!.id }
    }
    case 'gmail.unsubscribe':
      return unsubscribe(userId, step.threadId)
    case 'calendar.ooo':
      return outOfOffice(userId, step)
    case 'calendar.rsvp':
      return { verified: await rsvp(userId, step.eventId, step.response, step.note) }
    case 'calendar.hold': {
      const h = await hold(userId, step)
      return { eventId: h.id, verified: h.verified }
    }
    case 'calendar.move':
      return { verified: await move(userId, step.eventId, step.start, step.end, step.notify) }
    case 'calendar.update':
      await updateEvent(userId, step.eventId, { title: step.rename, location: step.location, add: step.add, remove: step.remove, meet: step.meet })
      return { verified: await eventMatches(userId, step.eventId, { title: step.rename, location: step.location, add: step.add, remove: step.remove, meet: step.meet }) }
    case 'calendar.cancel':
      return { verified: await cancelEvent(userId, step.eventId, step.note) }
    case 'drive.copy': {
      const c = await copyFile(userId, step.fileId, step.name, step.folder)
      lastCreated.set(userId, c.fileId)
      return c
    }
    case 'drive.move': {
      const m = await moveFile(userId, step.fileId, { name: step.name, folder: step.folder })
      return { before: m.before, folderId: m.folderId }
    }
    case 'drive.revoke':
      return revokeAccess(userId, step.fileId, step.who)
    case 'docs.replace': {
      const already = await countInDoc(userId, step.fileId, step.replace)
      return { changed: await replaceInDoc(userId, step.fileId, step.find, step.replace), already }
    }
    case 'api.call':
      return runApiCall(userId, step)
    case 'notion.call':
      return runNotionCall(userId, step)
    case 'slides.replace': {
      const already = await countInSlides(userId, step.fileId, step.replace, step.slide)
      return { changed: await replaceInSlides(userId, step.fileId, step.find, step.replace, step.slide), already }
    }
    case 'gmail.archive':
      await archiveThreads(userId, step.threadIds)
      return { archived: step.threadIds.length }
    case 'drive.grant':
      return grant(userId, step.fileId, step.email, step.role)
    case 'drive.commentReply':
      return replyComment(userId, step.fileId, step.commentId, step.text, step.resolve)
    case 'notion.createTask': {
      // the user's task home: their Notion task list, or Google Tasks without Notion
      // the same action item from another meeting or email: keep the one task, don't file a twin
      if ((await taskHomeOf(userId)) === 'google') {
        const dup = await existingGoogleTask(userId, step.title).catch(() => null)
        if (dup) return { home: 'google', taskId: dup.id, existing: true }
        const g = await createGoogleTask(userId, { title: step.title, due: step.due, notes: step.relationUrl })
        return { home: 'google', taskId: g.id, url: g.url }
      }
      const dup = await existingTask(userId, step.title).catch(() => null)
      if (dup) return { home: 'notion', pageId: dup.id, url: dup.url, existing: true }
      const t = await createTask(userId, { title: step.title, due: step.due, sourceUrl: step.relationUrl, assignee: step.assignee })
      return { home: 'notion', pageId: t.id, url: t.url }
    }
    case 'gmail.draft': {
      const meta = step.threadId ? await lastMessageMeta(userId, step.threadId) : null
      return saveDraft(userId, { ...step, inReplyTo: step.inReplyTo ?? meta?.messageId })
    }
    case 'docs.create': {
      const d = await createDoc(userId, { title: step.title, markdown: step.markdown })
      lastCreated.set(userId, d.id)
      for (const e of step.shareWith ?? []) await grant(userId, d.id, e, 'commenter')
      return { fileId: d.id, url: d.url }
    }
    case 'calendar.focus':
      return focusTime(userId, step)
    case 'drive.saveAttachment':
      return saveAttachment(userId, step, step.folder)
    case 'calendar.attach': {
      // "$new" = the doc created earlier in this same plan
      const fileId = step.fileId === '$new' ? lastCreated.get(userId) ?? '' : step.fileId
      if (!fileId) throw new Error('no document to attach')
      return { ...(await attachToEvent(userId, step.eventId, fileId)), fileId }
    }
    case 'docs.append':
      return appendToDoc(userId, step.fileId, step.text, step.afterHeading)
    case 'sheets.update':
      await writeSheetCells(userId, step.fileId, step.cells)
      return { cells: step.cells.length }
    case 'sheets.append':
      return { range: await appendSheetRow(userId, step.fileId, step.tab, step.row) }
    case 'notion.append': {
      if (!step.suggest) { await appendToPage(userId, step.pageId, step.markdown); return { ok: true } }
      // suggest, don't edit: a Notion suggested edit on Business plans, else a comment carrying the suggestion
      if (await notionBusiness(userId)) {
        const page = await callNotion(userId, 'notion-fetch', { id: step.pageId })
        const body = ((JSON.parse(page) as { text?: string }).text ?? '').replace(/<[^>]+>/g, '\n').split('\n').map(l => l.trim()).filter(l => l.length > 3)
        const anchor = body.at(-1)
        if (anchor) { await callNotion(userId, 'notion-create-suggested-edit', { page_id: step.pageId, old_text: anchor, new_text: `\n${step.markdown}`, mode: 'insert_after', comment: 'Suggested by Wikshi' }); return { suggested: 'edit' } }
      }
      const r = JSON.parse(await callNotion(userId, 'notion-create-comment', { page_id: step.pageId, markdown: `Suggested addition (from Wikshi):\n${step.markdown}` })) as { result?: { id?: string } }
      return { suggested: 'comment', commentId: r.result?.id ?? '' }
    }
    case 'notion.meetingNote': {
      // the database the user picked for notes (Settings); else Notion's meeting notes; else a private page
      const home = await notesTarget(userId)
      if (home) {
        const [u] = await sql<{ tz: string }[]>`select tz from users where id = ${userId}`
        const p = await createNotesInTarget(userId, home, step.title, step.content, u?.tz)
        return { pageId: p.id, url: p.url, home: home.name }
      }
      const out = await callNotion(userId, 'notion-create-meeting-note', { title: step.title, content: step.content })
        .catch(err => /no default meeting notes/i.test(String(err.message))
          ? callNotion(userId, 'notion-create-pages', { creation_mode: 'draft', pages: [{ properties: { title: step.title }, content: step.content }], allow_async: false })
          : Promise.reject(err))
      const id = out.match(/"id"\s*:\s*"([0-9a-f-]{32,36})"/)?.[1] ?? out.match(/([0-9a-f]{32})/)?.[1] ?? ''
      return { pageId: id, url: out.match(/https:\/\/[^\s"]+notion[^\s"]+/)?.[0] ?? '' }
    }
    case 'tasks.complete':
      await completeGoogleTask(userId, step.taskId)
      return { ok: true }
    case 'notion.comment': {
      const r = JSON.parse(await callNotion(userId, 'notion-create-comment', { page_id: step.pageId, discussion_id: step.discussionId, markdown: step.text })) as { result?: { id?: string } }
      return { commentId: r.result?.id ?? '' }
    }
    case 'notion.resolve':
      await callNotion(userId, 'notion-set-discussion-resolved', { discussion_id: step.discussionId, resolved: true })
      return { ok: true }
    case 'notion.react':
      await callNotion(userId, 'notion-set-comment-reaction', { comment_id: step.commentId, emoji: step.emoji, reacted: true })
      return { verified: true } // Notion confirms the call; reactions aren't readable back
    case 'notion.updateRow':
      await writeRow(userId, step.pageUrl, step.set, step.before)
      return { pageUrl: step.pageUrl }
    case 'gmail.label':
      await labelThreads(userId, step.threadIds, step.add, step.remove)
      return { threads: step.threadIds.length }
    case 'followup.watch': {
      // their answer is due in afterDays; no answer by then and Wikshi drafts the nudge
      const thread = step.threadId || lastSentThread.get(userId) || null
      const [c] = await sql<{ id: string }[]>`insert into commitments (user_id, owner, person_email, what, due_at, source, source_ref)
        values (${userId}, 'them', ${step.personEmail.toLowerCase()}, ${step.what}, now() + make_interval(days => ${step.afterDays}), 'followup', ${thread}) returning id`
      return { commitmentId: c!.id }
    }
    case 'reminder.set': {
      const [r] = await sql<{ id: string }[]>`insert into reminders (user_id, text, due_at, link, source)
        values (${userId}, ${step.text}, ${new Date(step.at)}, ${step.link ?? null}, 'card') returning id`
      return { reminderId: r!.id }
    }
    case 'contacts.save':
      return saveContact(userId, step)
    case 'notion.fromTemplate': {
      const p = await pageFromTemplate(userId, step.templateId, step.title)
      return { pageId: p.id, url: p.url }
    }
    case 'notion.attachFile': {
      const bytes = await attachmentBytes(userId, step)
      if (bytes.length > 20 * 1024 * 1024) throw new Error('file is over Notion\'s 20 MB upload limit')
      return attachFileToPage(userId, step.pageId, bytes, step.name, step.mimeType)
    }
    case 'sender.screen': {
      const { decideScreen } = await import('./agent/screener.ts')
      await decideScreen(userId, step.emails, step.verdict)
      return { verified: true }
    }
    case 'sender.quiet': {
      const st = await getSettings(userId)
      const e = step.email.toLowerCase()
      if (!st.quietSenders.map(x => x.toLowerCase()).includes(e)) await setSettings(userId, { quietSenders: [...st.quietSenders, e] }, 'user')
      // what's already waiting from them drops down the queue too
      await sql`update cards set priority = least(priority, 25) where user_id = ${userId} and lower(payload->>'personEmail') = ${e} and status in ('ready','shown','snoozed')`
      return { verified: true }
    }
    case 'reminder.done':
      await sql`update reminders set status = 'done' where id = ${step.id} and user_id = ${userId}`
      return { verified: true }
    case 'reminder.snooze':
      await sql`update reminders set status = 'open', due_at = now() + make_interval(mins => ${step.minutes}), shown_at = null where id = ${step.id} and user_id = ${userId}`
      return { verified: true }
    default:
      throw new Error(`step ${step.kind} not implemented yet`)
  }
}

async function verifyStep(userId: string, step: PlanStep, result: Record<string, unknown>) {
  if (step.kind === 'gmail.send') return verifySent(userId, String(result.messageId))
  if (step.kind === 'gmail.sendLater') return result.messageId ? verifySent(userId, String(result.messageId)) : (await sql`select 1 from scheduled_mail where id = ${String(result.scheduledId)} and status = 'pending'`).length > 0
  if (step.kind === 'gmail.snooze') return verifyLabels(userId, step.threadIds, [], ['INBOX'])
  if (step.kind === 'gmail.unsubscribe') return result.verified === true
  if (step.kind === 'calendar.ooo') return (await eventStatus(userId, String(result.eventId))) === 'confirmed'
  if (step.kind === 'drive.copy') return fileExists(userId, String(result.fileId))
  if (step.kind === 'drive.move') {
    const now = await placeOf(userId, step.fileId)
    return (!step.name || now.name === step.name) && (!step.folder || now.parents.includes(String(result.folderId ?? (await folderNamed(userId, step.folder, false)))))
  }
  if (step.kind === 'drive.revoke') return !(await hasAccess(userId, step.fileId, step.who))
  if (step.kind === 'api.call') return verifyApiCall(userId, step, result)
  if (step.kind === 'notion.call') return result.ok === true
  if (step.kind === 'slides.replace') return Number(result.changed) > 0 && (await countInSlides(userId, step.fileId, step.find, step.slide)) === 0
  if (step.kind === 'docs.replace') return Number(result.changed) > 0 && (await countInDoc(userId, step.fileId, step.find)) === 0
  if (step.kind === 'calendar.attach') return eventHasAttachment(userId, step.eventId, String(result.fileId))
  if (step.kind.startsWith('calendar.')) return result.verified === true
  if (step.kind === 'drive.grant' || step.kind === 'drive.commentReply') return result.verified === true
  if (step.kind === 'gmail.archive') return verifyArchived(userId, step.threadIds)
  if (step.kind === 'notion.createTask') return result.home === 'google' ? googleTaskExists(userId, String(result.taskId)) : taskExists(userId, String(result.pageId))
  if (step.kind === 'drive.saveAttachment') return fileExists(userId, String(result.fileId))
  if (step.kind === 'docs.append') return docContains(userId, step.fileId, step.text)
  if (step.kind === 'sheets.update') return sheetCellsAre(userId, step.fileId, step.cells)
  if (step.kind === 'sheets.append') return rangeHas(userId, step.fileId, String(result.range), step.row)
  if (step.kind === 'notion.append') return result.suggested ? true : pageContains(userId, step.pageId, step.markdown)
  if (step.kind === 'notion.meetingNote') return !!result.pageId && taskExists(userId, String(result.pageId))
  if (step.kind === 'tasks.complete') return googleTaskDone(userId, step.taskId)
  if (step.kind === 'notion.comment') return discussionHasMyReply(userId, step.pageId, step.discussionId, step.text)
  if (step.kind === 'notion.resolve') return discussionResolved(userId, step.pageId, step.discussionId)
  if (step.kind === 'notion.react') return result.verified === true
  if (step.kind === 'notion.updateRow') return rowIs(userId, step.pageUrl, step.set)
  if (step.kind === 'gmail.label') return verifyLabels(userId, step.threadIds, step.add, step.remove)
  if (step.kind === 'gmail.draft') return draftExists(userId, String(result.draftId))
  if (step.kind === 'docs.create') return docExists(userId, String(result.fileId))
  if (step.kind === 'calendar.focus') return result.verified === true
  if (step.kind === 'contacts.save') return contactExists(userId, String(result.resourceName), step.email)
  if (step.kind === 'notion.fromTemplate') return pageTitled(userId, String(result.pageId), step.title)
  if (step.kind === 'notion.attachFile') return pageHasFile(userId, step.pageId, step.name)
  if (step.kind === 'followup.watch') return (await sql`select 1 from commitments where id = ${String(result.commitmentId)} and status = 'open'`).length > 0
  if (step.kind === 'reminder.set') return (await sql`select 1 from reminders where id = ${String(result.reminderId)} and status = 'open'`).length > 0
  if (step.kind === 'reminder.done' || step.kind === 'reminder.snooze' || step.kind === 'sender.quiet' || step.kind === 'sender.screen') return result.verified === true
  return false
}

const APP: Record<string, string> = { contacts: 'Contacts', gmail: 'Gmail', calendar: 'Calendar', drive: 'Drive', docs: 'Docs', sheets: 'Sheets', notion: 'Notion', tasks: 'Tasks' }
function summary(plan: PlanStep[]) {
  const kinds = new Set(plan.map(s => s.kind))
  if (kinds.has('reminder.done')) return 'done'
  if (kinds.has('sender.quiet')) return "quieted: they won't interrupt you again"
  if (kinds.has('sender.screen')) { const st = plan.find(x => x.kind === 'sender.screen'); return st?.kind === 'sender.screen' && st.verdict === 'out' ? 'screened out: archived, and they stay quiet' : 'let in: their mail shows from now on' }
  if (plan.length === 1 && kinds.has('contacts.save')) return 'saved to Contacts · verified'
  if (plan.length === 1 && kinds.has('notion.fromTemplate')) return 'project page made from your template · verified'
  if (plan.length === 1 && kinds.has('notion.attachFile')) return 'file on the Notion page · verified'
  if (plan.length === 1 && kinds.has('calendar.rsvp')) { const r = plan[0]; if (r?.kind === 'calendar.rsvp' && r.note) return `${r.response}, with your note · verified` }
  if (kinds.has('reminder.snooze')) { const z = plan.find(s => s.kind === 'reminder.snooze'); return `back in ${z?.kind === 'reminder.snooze' && z.minutes >= 60 ? `${z.minutes / 60} h` : `${z?.kind === 'reminder.snooze' ? z.minutes : 10} min`}` }
  // across apps: say where it all landed
  const apps = [...new Set(plan.map(s => s.kind === 'api.call' ? APP[s.service === 'people' ? 'contacts' : s.service] : s.kind === 'notion.call' ? 'Notion' : APP[s.kind.split('.')[0]!]).filter(Boolean))]
  const extras = [kinds.has('followup.watch') ? 'follow-up set' : '', kinds.has('reminder.set') ? 'reminder set' : ''].filter(Boolean)
  if (apps.length >= 2 || (apps.length && extras.length)) return `${apps.join(' + ')}${extras.length ? ` · ${extras.join(', ')}` : ''} · verified`
  if (!apps.length && extras.length) return extras.join(', ')
  const r = plan.find(s => s.kind === 'calendar.rsvp')
  const tasks = plan.filter(s => s.kind === 'notion.createTask').length
  const filed = tasks ? `${tasks} task${tasks === 1 ? '' : 's'} filed` : ''
  if (kinds.has('drive.commentReply')) return `replied in the doc${tasks ? ` + ${filed}` : ''} · verified`
  if (kinds.has('gmail.send') && tasks) return `sent + ${filed} · verified`
  if (tasks) return `${filed} · verified`
  if (kinds.has('gmail.draft')) return 'saved in Drafts · verified'
  if (kinds.has('drive.saveAttachment')) return 'saved to Drive · verified'
  if (plan.length === 1 && kinds.has('gmail.sendLater')) return 'scheduled · cancel it from Activity'
  if (plan.length === 1 && kinds.has('gmail.snooze')) return 'snoozed · it comes back on time'
  if (plan.length === 1 && kinds.has('gmail.unsubscribe')) return 'unsubscribed and archived'
  if (plan.length === 1 && kinds.has('calendar.ooo')) return "you're marked out · verified"
  if (plan.length === 1 && kinds.has('calendar.cancel')) return 'cancelled · everyone told · verified'
  if (plan.length === 1 && kinds.has('calendar.update')) return 'invite updated · verified'
  if (plan.length === 1 && kinds.has('drive.copy')) return 'copy made · verified'
  if (plan.length === 1 && kinds.has('drive.move')) return 'filed · verified'
  if (plan.length === 1 && kinds.has('drive.revoke')) return 'access removed · verified'
  if (plan.every(x => x.kind === 'api.call' || x.kind === 'notion.call')) return plan.length === 1 ? 'done · checked' : `${plan.length} done · checked`
  if (plan.length === 1 && kinds.has('slides.replace')) return 'changed in the deck · verified'
  if (plan.length === 1 && kinds.has('docs.replace')) return 'changed in the doc · verified'
  if (plan.length === 1 && plan[0]?.kind === 'gmail.send' && (plan[0].files?.length || plan[0].driveFiles?.length)) return 'sent with the files · verified'
  if (kinds.has('calendar.attach') && kinds.has('docs.create')) return 'doc created and on the invite · verified'
  if (kinds.has('calendar.attach')) return 'on the invite · verified'
  if (kinds.has('docs.append')) return 'added to the doc · verified'
  if (kinds.has('sheets.update') || kinds.has('sheets.append')) return 'sheet updated · verified'
  if (kinds.has('notion.updateRow')) return 'Notion updated · verified'
  if (kinds.has('notion.comment')) return kinds.has('notion.resolve') ? 'replied and resolved in Notion · verified' : 'replied in Notion · verified'
  if (kinds.has('notion.append')) return 'added to the Notion page · verified'
  if (kinds.has('notion.meetingNote')) return 'notes page in Notion · verified'
  if (kinds.has('tasks.complete')) return 'task done · verified'
  if (kinds.has('notion.react')) return '👍 left in Notion'
  if (kinds.has('gmail.label')) { const l = plan.find(s => s.kind === 'gmail.label'); return l?.kind === 'gmail.label' && l.add.includes('SPAM') ? 'reported as spam · verified' : l?.kind === 'gmail.label' && l.add.includes('TRASH') ? 'moved to trash · verified' : 'done in Gmail · verified' }
  if (kinds.has('docs.create')) return 'doc created · verified in Drive'
  if (kinds.has('calendar.focus')) return 'focus time blocked · verified'
  if (kinds.has('gmail.archive')) return 'archived · verified in Gmail'
  if (kinds.has('drive.grant') && kinds.has('gmail.send')) return 'shared + sent · verified'
  if (kinds.has('gmail.send') && kinds.has('calendar.hold')) return 'sent + invite · verified'
  if (kinds.has('gmail.send')) return 'sent · verified in Gmail'
  if (r?.kind === 'calendar.rsvp') return `${r.response} · verified in Calendar`
  if (kinds.has('calendar.move')) return 'moved · verified in Calendar'
  return 'done · verified'
}
