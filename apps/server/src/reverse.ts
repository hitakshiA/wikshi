import { sql } from './db.ts'
import { getSettings, setSettings } from './settings.ts'
import { deleteEvent } from './google/calendar.ts'
import { cancelScheduled, undoOutOfOffice } from './google/later.ts'
import { undoApiCall } from './agent/core/run.ts'
import { updateEvent, restoreEvent, restorePlace, regrant, replaceInDoc, replaceInSlides } from './google/more.ts'
import { revoke } from './google/drive.ts'
import { trashPage, writeRow, removeFromPage, removeFileFromPage } from './notion/notion.ts'
import { callNotion } from './notion/mcp.ts'
import { deleteGoogleTask, trashDoc, labelThreads, writeSheetCells, clearRange, detachFromEvent, removeFromDoc, completeGoogleTask, deleteContact } from './google/workspace.ts'

// Taking back an action Wikshi already ran: one place, used by the phone's Activity page and by
// voice ("undo that"). Email can't be recalled once sent, so it isn't here.

export const REVERSIBLE = new Set(['sender.quiet', 'contacts.save', 'notion.fromTemplate', 'notion.attachFile', 'reminder.set', 'followup.watch', 'calendar.hold', 'drive.grant', 'notion.createTask', 'docs.create', 'calendar.focus', 'gmail.label', 'sheets.update', 'sheets.append', 'notion.updateRow', 'calendar.attach', 'docs.append', 'notion.comment', 'notion.resolve', 'notion.react', 'notion.append', 'notion.meetingNote', 'tasks.complete', 'drive.saveAttachment', 'calendar.update', 'calendar.cancel', 'drive.copy', 'drive.move', 'drive.revoke', 'docs.replace', 'slides.replace', 'api.call', 'gmail.sendLater', 'gmail.snooze', 'calendar.ooo'])

/** Reverses one verified execution. Throws with a plain reason when it can't. */
export async function reverseExecution(userId: string, id: string, actor: 'user' | 'voice' = 'user') {
  const [s] = await sql<{ kind: string; request: Record<string, any>; result: Record<string, any> }[]>`
    select e.kind, e.request, e.result from executions e join cards c on c.id = e.card_id
    where e.id = ${id} and c.user_id = ${userId} and e.reversed_at is null and e.verified`
  if (!s || !REVERSIBLE.has(s.kind)) throw new Error('nothing to undo')
  const u = { userId }
      if (s.kind === 'sender.quiet') { const st = await getSettings(u.userId); await setSettings(u.userId, { quietSenders: st.quietSenders.filter(x => x.toLowerCase() !== String(s.request.email).toLowerCase()) }) }
      if (s.kind === 'contacts.save') await deleteContact(u.userId, String(s.result.resourceName))
      if (s.kind === 'notion.fromTemplate') await trashPage(u.userId, String(s.result.pageId))
      if (s.kind === 'notion.attachFile') await removeFileFromPage(u.userId, String(s.request.pageId), String(s.request.name))
      if (s.kind === 'reminder.set') await sql`update reminders set status = 'cancelled' where id = ${String(s.result.reminderId)} and user_id = ${u.userId}`
      if (s.kind === 'followup.watch') await sql`update commitments set status = 'done', updated_at = now() where id = ${String(s.result.commitmentId)} and user_id = ${u.userId}`
      if (s.kind === 'calendar.hold') await deleteEvent(u.userId, String(s.result.eventId))
      if (s.kind === 'drive.grant') await revoke(u.userId, String(s.request.fileId), String(s.result.permissionId))
      if (s.kind === 'notion.createTask' && s.result.existing) throw new Error('this task was already there before Wikshi, so it stays')
      if (s.kind === 'notion.createTask') await (s.result.home === 'google' ? deleteGoogleTask(u.userId, String(s.result.taskId)) : trashPage(u.userId, String(s.result.pageId)))
      if (s.kind === 'docs.create') await trashDoc(u.userId, String(s.result.fileId))
      if (s.kind === 'calendar.focus') await deleteEvent(u.userId, String(s.result.eventId))
      if (s.kind === 'drive.saveAttachment') await trashDoc(u.userId, String(s.result.fileId))
      if (s.kind === 'notion.append') await removeFromPage(u.userId, s.request.pageId, s.request.markdown)
      if (s.kind === 'notion.meetingNote') await trashPage(u.userId, String(s.result.pageId))
      if (s.kind === 'tasks.complete') await completeGoogleTask(u.userId, s.request.taskId, false)
      if (s.kind === 'notion.comment') await callNotion(u.userId, 'notion-delete-comment', { comment_id: String(s.result.commentId) })
        .catch(err => { throw new Error(/Business plan/i.test(String(err.message)) ? "Notion's free plan doesn't let apps delete comments: remove it in Notion" : err.message) })
      if (s.kind === 'notion.resolve') await callNotion(u.userId, 'notion-set-discussion-resolved', { discussion_id: s.request.discussionId, resolved: false })
      if (s.kind === 'notion.react') await callNotion(u.userId, 'notion-set-comment-reaction', { comment_id: s.request.commentId, emoji: s.request.emoji, reacted: false })
      if (s.kind === 'calendar.attach') await detachFromEvent(u.userId, s.request.eventId, String(s.result.fileId))
      if (s.kind === 'docs.append') await removeFromDoc(u.userId, s.request.fileId, Number(s.result.index), String(s.result.inserted))
      if (s.kind === 'sheets.update') await writeSheetCells(u.userId, s.request.fileId, s.request.cells, 'before')
      if (s.kind === 'sheets.append') await clearRange(u.userId, s.request.fileId, String(s.result.range))
      if (s.kind === 'notion.updateRow') await writeRow(u.userId, s.request.pageUrl, s.request.before, s.request.set)
      if (s.kind === 'api.call') await undoApiCall(u.userId, s.result)
      if (s.kind === 'calendar.update') await updateEvent(u.userId, s.request.eventId, { add: s.request.remove, remove: s.request.add, ...(s.request.rename ? { title: s.request.before.title } : {}), ...(s.request.location != null ? { location: s.request.before.location } : {}) })
      if ((s.kind === 'gmail.sendLater' && s.result.scheduledId) || s.kind === 'gmail.snooze') await cancelScheduled(u.userId, String(s.result.scheduledId))
      if (s.kind === 'gmail.sendLater' && !s.result.scheduledId) throw new Error('that email has already gone out')
      if (s.kind === 'calendar.ooo') await undoOutOfOffice(u.userId, s.result as never)
      if (s.kind === 'calendar.cancel') await restoreEvent(u.userId, s.request.eventId)
      if (s.kind === 'drive.copy') await trashDoc(u.userId, String(s.result.fileId))
      if (s.kind === 'drive.move') await restorePlace(u.userId, s.request.fileId, s.result.before)
      if (s.kind === 'drive.revoke') await regrant(u.userId, s.request.fileId, s.result as { type: string; role: string; email: string })
      if (s.kind === 'docs.replace' && Number(s.result.already) > 0) throw new Error(`"${s.request.replace}" was already in the doc, so changing it back would touch those too: undo it in Docs`)
      if (s.kind === 'slides.replace' && Number(s.result.already) > 0) throw new Error(`"${s.request.replace}" was already in the deck, so changing it back would touch those too: undo it in Slides`)
      if (s.kind === 'slides.replace') await replaceInSlides(u.userId, s.request.fileId, s.request.replace, s.request.find, s.request.slide)
      if (s.kind === 'docs.replace') await replaceInDoc(u.userId, s.request.fileId, s.request.replace, s.request.find)
      if (s.kind === 'gmail.label') await labelThreads(u.userId, s.request.threadIds, s.request.remove ?? [], s.request.add ?? [])
  await sql`update executions set reversed_at = now() where id = ${id}`
  await sql`insert into audit_log (user_id, actor, action, detail) values (${userId}, ${actor === 'voice' ? 'agent' : 'user'}, 'undo', ${sql.json({ step: id, kind: s.kind } as never)})`
  return s.kind
}
