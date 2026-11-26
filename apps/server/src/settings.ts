import { sql } from './db.ts'

// Every per-user setting in one place: default, label, help, section and type.
// The settings screens are generated from this list, the agent can change any of
// them by voice (update_setting), and every module reads them with getSettings()
// instead of hard-coded numbers. Stored in users.settings (jsonb).

type Base = { key: string; section: SectionId; label: string; help?: string; voice?: boolean }
export type SettingDef =
  | (Base & { type: 'bool'; default: boolean })
  | (Base & { type: 'int'; default: number; min: number; max: number; unit?: string })
  | (Base & { type: 'select'; default: string; options: { value: string; label: string }[] })
  | (Base & { type: 'time'; default: string }) // "HH:MM"
  | (Base & { type: 'text'; default: string; max?: number })
  | (Base & { type: 'list'; default: string[]; help?: string; choices?: { value: string; label: string }[] }) // one item per line, or ticks from `choices`

export type SectionId = 'interruptions' | 'briefs' | 'mail' | 'calendar' | 'drive' | 'tasks' | 'promises' | 'voice' | 'lens' | 'safety' | 'notion'

export const SECTIONS: { id: SectionId; title: string; blurb: string }[] = [
  { id: 'interruptions', title: 'Interruptions', blurb: 'When Wikshi may take over your lens, and who always gets through.' },
  { id: 'briefs', title: 'Briefs', blurb: 'Morning plan, end-of-day wrap, and the brief before each meeting.' },
  { id: 'mail', title: 'Mail', blurb: 'How replies are written and what counts as noise.' },
  { id: 'calendar', title: 'Calendar', blurb: 'Your working hours and how meetings get booked.' },
  { id: 'drive', title: 'Drive and Docs', blurb: 'Sharing and where new docs go.' },
  { id: 'tasks', title: 'Tasks', blurb: 'Where tasks go and when they are due.' },
  { id: 'notion', title: 'Notion', blurb: 'How Wikshi writes in your Notion.' },
  { id: 'promises', title: 'Promises', blurb: 'What you owe and are owed, and when to nudge.' },
  { id: 'voice', title: 'Voice', blurb: 'How Wikshi listens and talks.' },
  { id: 'lens', title: 'Lens', blurb: 'How things look on your glasses.' },
  { id: 'safety', title: 'Safety', blurb: 'Undo, read-backs and sharing outside your company.' },
]

export const VOICES = [
  { value: 'flux-alexis-en', label: 'Alexis (warm)' },
  { value: 'aura-2-thalia-en', label: 'Thalia (clear)' },
  { value: 'aura-2-andromeda-en', label: 'Andromeda (calm)' },
  { value: 'aura-2-apollo-en', label: 'Apollo (relaxed)' },
  { value: 'aura-2-arcas-en', label: 'Arcas (crisp)' },
]

export const SETTINGS: SettingDef[] = [
  // interruptions
  { key: 'interruptBudget', section: 'interruptions', type: 'int', default: 3, min: 0, max: 20, unit: 'a day', label: 'Interruptions a day', help: 'How often something new may appear on your lens on its own. Everything else waits in the queue or the next brief.', voice: true },
  { key: 'quietFrom', section: 'interruptions', type: 'time', default: '', label: 'Quiet hours start', help: 'Nothing appears on its own between these two times (leave both empty for none).', voice: true },
  { key: 'quietUntil', section: 'interruptions', type: 'time', default: '', label: 'Quiet hours end', help: 'For example 22:00 to 07:30.', voice: true },
  { key: 'takeoverKinds', section: 'interruptions', type: 'list', default: ['brief'], label: 'What may interrupt you', help: 'These can appear on your lens on their own. Everything else waits quietly until you look. Reminders you set always come through.', choices: [{ value: 'brief', label: 'Briefs before meetings' }, { value: 'reply', label: 'Emails that need a reply' }, { value: 'rsvp', label: 'Meeting invites' }, { value: 'conflict', label: 'Calendar clashes' }, { value: 'comment', label: 'Comments on your docs and Notion' }, { value: 'fyi', label: 'FYI mail to clear' }] },
  { key: 'quietSenders', section: 'interruptions', type: 'list', default: [], label: 'Never interrupt for', help: 'Email addresses (one per line). Their mail still gets cards, lower in your queue, but never appears on its own.', voice: true },
  { key: 'vips', section: 'interruptions', type: 'list', default: [], label: 'Always gets through', help: 'Email addresses (one per line) whose mail interrupts even in quiet hours.', voice: true },
  { key: 'privacyView', section: 'interruptions', type: 'bool', default: false, label: 'Privacy view', help: 'Cards show only "Maya is waiting · reply" until you tap. Use it in public.', voice: true },
  // briefs
  { key: 'morningAt', section: 'briefs', type: 'time', default: '07:30', label: 'Morning brief', voice: true },
  { key: 'eodAt', section: 'briefs', type: 'time', default: '18:00', label: 'End-of-day wrap', voice: true },
  { key: 'briefLeadMin', section: 'briefs', type: 'int', default: 11, min: 2, max: 60, unit: 'min before', label: 'Pre-meeting brief', help: 'How long before a meeting its brief takes over the lens.', voice: true },
  { key: 'afterMeetingPack', section: 'briefs', type: 'bool', default: true, label: 'After-meeting pack', help: 'A recap email and your action items, ready after meetings with notes.' },
  { key: 'briefWhatChanged', section: 'briefs', type: 'bool', default: true, label: 'Say what changed', help: 'Briefs mention docs and Notion pages edited since you last met.' },
  // mail
  { key: 'replyTone', section: 'mail', type: 'select', default: 'match', label: 'Reply tone', options: [{ value: 'match', label: 'Match how I write' }, { value: 'warm', label: 'Warm' }, { value: 'brief', label: 'Brief and direct' }, { value: 'formal', label: 'Formal' }], voice: true },
  { key: 'signOff', section: 'mail', type: 'text', default: '', max: 40, label: 'Sign-off name', help: 'The name drafts sign with (empty: your first name).', voice: true },
  { key: 'replyLanguage', section: 'mail', type: 'text', default: '', max: 30, label: 'Reply language', help: 'Empty: the language of the email.' },
  { key: 'replyDefault', section: 'mail', type: 'select', default: 'send', label: 'Main action on a reply', options: [{ value: 'send', label: 'Send' }, { value: 'draft', label: 'Save to Gmail Drafts' }], voice: true },
  { key: 'fyiBundle', section: 'mail', type: 'bool', default: true, label: 'Bundle newsletters and receipts', help: 'One card to archive them all.' },
  { key: 'tapToSend', section: 'mail', type: 'bool', default: true, label: 'Only a tap sends', help: 'Saying "send it" gets the card ready; a tap on your glasses sends it. Off: your voice can send too.' },
  { key: 'screener', section: 'mail', type: 'bool', default: true, label: 'Screen first-time senders', help: 'Mail from someone you have never written to waits on one card: let them in, or screen them out.' },
  { key: 'waitingLabel', section: 'mail', type: 'bool', default: false, label: '"Waiting on" label', help: 'Label threads where you asked a question until they answer.' },
  { key: 'realtimeMail', section: 'mail', type: 'bool', default: true, label: 'Real-time mail', help: 'New mail reaches your lens in seconds (otherwise every few minutes).' },
  // calendar
  { key: 'workFrom', section: 'calendar', type: 'time', default: '09:00', label: 'Work starts', voice: true },
  { key: 'workTo', section: 'calendar', type: 'time', default: '19:00', label: 'Work ends', voice: true },
  { key: 'workDays', section: 'calendar', type: 'list', default: ['mon', 'tue', 'wed', 'thu', 'fri'], label: 'Work days', choices: [{ value: 'mon', label: 'Mon' }, { value: 'tue', label: 'Tue' }, { value: 'wed', label: 'Wed' }, { value: 'thu', label: 'Thu' }, { value: 'fri', label: 'Fri' }, { value: 'sat', label: 'Sat' }, { value: 'sun', label: 'Sun' }] },
  { key: 'meetingMin', section: 'calendar', type: 'int', default: 30, min: 10, max: 120, unit: 'min', label: 'Default meeting length', voice: true },
  { key: 'bufferMin', section: 'calendar', type: 'int', default: 0, min: 0, max: 30, unit: 'min', label: 'Buffer between meetings', help: 'Free slots keep this gap around existing meetings.' },
  { key: 'meetByDefault', section: 'calendar', type: 'bool', default: true, label: 'Add a Google Meet link', help: 'On meetings Wikshi books with other people.' },
  { key: 'focusMin', section: 'calendar', type: 'int', default: 90, min: 30, max: 240, unit: 'min', label: 'Focus block length' },
  { key: 'lateMin', section: 'calendar', type: 'int', default: 10, min: 5, max: 30, unit: 'min', label: '"Running late" by' },
  // drive
  { key: 'shareRole', section: 'drive', type: 'select', default: 'reader', label: 'Share files as', options: [{ value: 'reader', label: 'Can view' }, { value: 'commenter', label: 'Can comment' }, { value: 'writer', label: 'Can edit' }] },
  { key: 'shareNotify', section: 'drive', type: 'bool', default: false, label: 'Drive notifies people on share', help: 'Wikshi already sends the link in its email.' },
  { key: 'docsFolder', section: 'drive', type: 'text', default: '', max: 80, label: 'New docs folder', help: 'Drive folder name for docs Wikshi creates (empty: My Drive).' },
  // tasks
  { key: 'taskHome', section: 'tasks', type: 'select', default: 'auto', label: 'Tasks go to', options: [{ value: 'auto', label: 'Notion if connected, else Google Tasks' }, { value: 'notion', label: 'Notion' }, { value: 'google', label: 'Google Tasks' }], voice: true },
  { key: 'taskDueDays', section: 'tasks', type: 'int', default: 0, min: 0, max: 14, unit: 'days', label: 'Default due', help: '0: no due date unless one was said.' },
  // notion
  { key: 'notionEditMode', section: 'notion', type: 'select', default: 'direct', label: 'Adding to pages', help: 'Suggest: Wikshi proposes the change (a Notion suggested edit on Business plans, otherwise a comment) and the page owner applies it.', options: [{ value: 'direct', label: 'Add directly' }, { value: 'suggest', label: 'Suggest instead' }] },
  { key: 'notionDecisions', section: 'notion', type: 'bool', default: true, label: 'Offer to log decisions', help: 'After meetings, offer to add decisions to the project page.' },
  { key: 'notionComments', section: 'notion', type: 'bool', default: true, label: 'Comments that need you', help: 'Cards for Notion comments that mention you or are on your pages.' },
  // promises
  { key: 'capturePromises', section: 'promises', type: 'bool', default: true, label: 'Find promises in mail' },
  { key: 'nudgeAfterDays', section: 'promises', type: 'int', default: 2, min: 0, max: 14, unit: 'days overdue', label: 'Nudge them after', voice: true },
  { key: 'remindBeforeHours', section: 'promises', type: 'int', default: 4, min: 0, max: 48, unit: 'hours', label: 'Remind me before mine are due' },
  { key: 'followUpDays', section: 'promises', type: 'int', default: 3, min: 1, max: 14, unit: 'days', label: 'Follow up if no answer in', help: 'When you send something that needs an answer, Wikshi offers to follow up if none comes back in this many days.', voice: true },
  { key: 'offerFollowUps', section: 'promises', type: 'bool', default: true, label: 'Offer follow-ups', help: 'Add "follow up if no answer" to emails that ask a question.', voice: true },
  // voice
  { key: 'voiceOut', section: 'voice', type: 'bool', default: true, label: 'Spoken replies', voice: true },
  { key: 'ttsVoice', section: 'voice', type: 'select', default: 'flux-alexis-en', label: 'Voice', options: VOICES, voice: true },
  { key: 'handsFree', section: 'voice', type: 'bool', default: false, label: 'Listen after a question', help: 'When Wikshi asks you something, the mic opens by itself for a few seconds (a “listening” mark shows). Off: hold to answer.', voice: true },
  { key: 'listenSeconds', section: 'voice', type: 'int', default: 7, min: 3, max: 15, unit: 'seconds', label: 'Hands-free waits' },
  { key: 'bargeIn', section: 'voice', type: 'bool', default: true, label: 'Talk over Wikshi to stop it' },
  { key: 'keyterms', section: 'voice', type: 'list', default: [], label: 'Names to recognise', help: 'People, companies and words speech recognition should know (one per line).', voice: true },
  // lens
  { key: 'animation', section: 'lens', type: 'select', default: 'lively', label: 'Companion animation', options: [{ value: 'lively', label: 'Lively' }, { value: 'calm', label: 'Calm' }, { value: 'off', label: 'Off (saves battery)' }], voice: true },
  { key: 'transitions', section: 'lens', type: 'bool', default: true, label: 'Screen transitions' },
  { key: 'textSize', section: 'lens', type: 'select', default: 'normal', label: 'Text', options: [{ value: 'normal', label: 'Normal' }, { value: 'large', label: 'Large (fewer words a page)' }] },
  // safety
  { key: 'undoSeconds', section: 'safety', type: 'int', default: 5, min: 3, max: 15, unit: 'seconds', label: 'Undo window', voice: true },
  { key: 'confirmExternalShare', section: 'safety', type: 'bool', default: true, label: 'Ask before sharing outside my company', help: 'Cards that share a file with an outside address say so in red and need a second tap.' },
]

const BY_KEY = new Map(SETTINGS.map(s => [s.key, s]))
export type Settings = Record<string, unknown> & {
  interruptBudget: number; quietFrom: string; quietUntil: string; takeoverKinds: string[]; quietSenders: string[]; vips: string[]; privacyView: boolean
  morningAt: string; eodAt: string; briefLeadMin: number; afterMeetingPack: boolean; briefWhatChanged: boolean
  replyTone: string; signOff: string; replyLanguage: string; replyDefault: 'send' | 'draft'; fyiBundle: boolean; screener: boolean; tapToSend: boolean; waitingLabel: boolean; realtimeMail: boolean
  workFrom: string; workTo: string; workDays: string[]; meetingMin: number; bufferMin: number; meetByDefault: boolean; focusMin: number; lateMin: number
  shareRole: 'reader' | 'commenter' | 'writer'; shareNotify: boolean; docsFolder: string
  taskHome: 'auto' | 'notion' | 'google'; taskDueDays: number
  notionEditMode: 'direct' | 'suggest'; notionDecisions: boolean; notionComments: boolean
  capturePromises: boolean; nudgeAfterDays: number; remindBeforeHours: number; followUpDays: number; offerFollowUps: boolean
  voiceOut: boolean; ttsVoice: string; handsFree: boolean; listenSeconds: number; bargeIn: boolean; keyterms: string[]
  animation: 'lively' | 'calm' | 'off'; transitions: boolean; textSize: 'normal' | 'large'
  undoSeconds: number; confirmExternalShare: boolean
}

const cache = new Map<string, { at: number; s: Settings }>()

/** The user's settings merged over the defaults (cached for a few seconds). */
export async function getSettings(userId: string): Promise<Settings> {
  const hit = cache.get(userId)
  if (hit && Date.now() - hit.at < 5000) return hit.s
  const [u] = await sql<{ settings: Record<string, unknown> }[]>`select settings from users where id = ${userId}`
  const stored = u?.settings ?? {}
  const s = Object.fromEntries(SETTINGS.map(d => [d.key, stored[d.key] ?? d.default])) as Settings
  for (const [k, v] of Object.entries(stored)) if (!BY_KEY.has(k)) s[k] = v // non-schema keys (avatar, plan, notionTasks…)
  cache.set(userId, { at: Date.now(), s })
  return s
}

/** Validates and coerces a value for a setting; throws with a readable message. */
export function coerce(key: string, raw: unknown): unknown {
  const d = BY_KEY.get(key)
  if (!d) throw new Error(`unknown setting "${key}"`)
  switch (d.type) {
    case 'bool': return raw === true || raw === 'true' || raw === 'on' || raw === '1' || raw === 'yes'
    case 'int': {
      const n = Math.round(Number(raw))
      if (!Number.isFinite(n)) throw new Error(`${d.label} needs a number`)
      return Math.max(d.min, Math.min(d.max, n))
    }
    case 'select': {
      const v = String(raw)
      const hit = d.options.find(o => o.value === v || o.label.toLowerCase() === v.toLowerCase())
      if (!hit) throw new Error(`${d.label} can be: ${d.options.map(o => o.label).join(', ')}`)
      return hit.value
    }
    case 'time': {
      const v = String(raw ?? '').trim()
      if (!v) return ''
      const m = /^(\d{1,2})(?::?(\d{2}))?\s*(am|pm)?$/i.exec(v)
      if (!m) throw new Error(`${d.label} needs a time like 07:30`)
      let h = Number(m[1]); const min = Number(m[2] ?? 0)
      if (m[3]?.toLowerCase() === 'pm' && h < 12) h += 12
      if (m[3]?.toLowerCase() === 'am' && h === 12) h = 0
      if (h > 23 || min > 59) throw new Error(`${d.label} needs a time like 07:30`)
      return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`
    }
    case 'text': return String(raw ?? '').trim().slice(0, d.max ?? 200)
    case 'list': {
      const items = (Array.isArray(raw) ? raw : String(raw ?? '').split(/[\n,]/)).map(x => String(x).trim()).filter(Boolean).slice(0, 50)
      if (!d.choices) return items
      // ticks: accept the value or its label ("Meeting invites" → rsvp), drop anything else
      return [...new Set(items.map(x => d.choices!.find(c => c.value === x.toLowerCase() || c.label.toLowerCase() === x.toLowerCase())?.value).filter((x): x is string => !!x))]
    }
  }
}

/** Saves settings; returns the previous values (for undo) and logs the change. */
export async function setSettings(userId: string, values: Record<string, unknown>, actor: 'user' | 'agent' = 'user') {
  const clean: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(values)) clean[k] = coerce(k, v)
  const before = await getSettings(userId)
  const prev = Object.fromEntries(Object.keys(clean).map(k => [k, before[k]]))
  await sql`update users set settings = settings || ${sql.json(clean as never)} where id = ${userId}`
  cache.delete(userId)
  await sql`insert into audit_log (user_id, actor, action, detail) values (${userId}, ${actor}, 'settings.change', ${sql.json({ set: clean, prev } as never)})`
  for (const f of listeners) await f(userId, clean)
  return prev
}

type Listener = (userId: string, changed: Record<string, unknown>) => Promise<void> | void
const listeners: Listener[] = []
/** Lets the live parts (voice, lens) apply a change at once. */
export const onSettingsChange = (f: Listener) => listeners.push(f)

export const settingDef = (key: string) => BY_KEY.get(key)

/** "HH:MM" → minutes after midnight (null when empty). */
export const minutesOf = (t: string) => (t ? Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)) : null)

/** Is it quiet hours right now for this user (in their time zone)? */
export function inQuietHours(s: Settings, tz: string, now = new Date()) {
  const a = minutesOf(s.quietFrom), b = minutesOf(s.quietUntil)
  if (a === null || b === null) return false
  const [h, m] = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: tz }).format(now).split(':').map(Number)
  const t = h! * 60 + m!
  return a <= b ? t >= a && t < b : t >= a || t < b
}

/** One line per voice-changeable setting, for the agent's tool description. */
export const voiceSettingsHelp = () => SETTINGS.filter(s => s.voice).map(s => {
  const kind = s.type === 'select' ? s.options.map(o => o.value).join('|') : s.type === 'int' ? `${s.min}-${s.max}` : s.type
  return `${s.key} (${s.label}: ${kind})`
}).join('; ')
