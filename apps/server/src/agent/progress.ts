import { isLive } from './origin.ts'
import { sendToUser } from '../ws/hub.ts'

// Showing the work. While the wearer waits on an answer, the lens names what Wikshi is actually
// touching ("Finance plan 2026 · Sheets", "Kevin · Shenzhen 23:30"), not a generic "thinking".
// People value work they can see being done (Buell & Norton's labor illusion), and it proves
// the answer comes from their own files. Only during a live conversation: background jobs
// never write on the lens.

const fileNames = new Map<string, string>() // Drive file id → name, from searches
export function rememberFiles(files: { id: string; name: string }[]) {
  for (const f of files) if (f.id && f.name) fileNames.set(f.id, f.name)
  if (fileNames.size > 2000) for (const k of [...fileNames.keys()].slice(0, 500)) fileNames.delete(k)
}
export const fileName = (id?: string) => (id ? fileNames.get(id) : undefined)

const clip = (s: string, n = 40) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** One line of what's happening now, on the lens of everyone talking to Wikshi as this user. */
export function progress(userId: string, text: string) {
  if (!isLive() || !text) return
  sendToUser(userId, { t: 'answer.status', text: clip(text, 52) })
}


const city = (tz?: string) => (tz ? tz.split('/').pop()!.replace(/_/g, ' ') : '')

/** What a tool is about to do, in the user's terms, from its arguments. */
export function startLabel(name: string, a: Record<string, unknown>): string | undefined {
  const s = (k: string) => (typeof a[k] === 'string' ? (a[k] as string) : '')
  switch (name) {
    case 'search_email': return `mail · "${clip(s('query').replace(/\b(from|to|subject|newer_than|older_than):/g, ''), 30)}"`
    case 'find_contact': return `looking up ${clip(s('query'), 24)}…`
    case 'search_drive': return `Drive · "${clip(s('query'), 30)}"`
    case 'read_sheet': return `reading ${clip(fileName(s('file_id')) ?? 'the sheet', 32)} · Sheets`
    case 'read_file': return `reading ${clip(fileName(s('file_id')) ?? 'the doc', 32)}`
    case 'what_changed': return `what changed in ${clip(fileName(s('file_id')) ?? 'the doc', 28)}`
    case 'find_free_time': return s('their_tz') ? `free time · you and ${city(s('their_tz'))}` : 'free time · your calendar'
    case 'prepare_move_card': return s('their_tz') ? `moving it · checking ${city(s('their_tz'))}` : 'moving it…'
    case 'prepare_cross_app_card': return 'planning every step…'
    case 'waiting_on': return 'who owes you what…'
    case 'remember': return 'noting that…'
  }
  return undefined
}

/** What a tool found, in a few words, from its result. */
export function doneLabel(name: string, out: string): string | undefined {
  const first = out.split('\n').find(l => l.trim())?.trim() ?? ''
  if (!first || /^(failed|no |nothing|unknown)/i.test(first)) return undefined
  switch (name) {
    case 'find_contact': return `found ${clip(first.replace(/\s*<.*$/, ''), 36)}`
    case 'search_drive': return `found ${clip(first.split('|')[1]?.trim() ?? '', 34)}`
    case 'search_email': { const n = out.split('\n').filter(l => l.startsWith('id=')).length; return n ? `${n} thread${n === 1 ? '' : 's'} · ${clip(first.split('|')[2]?.trim() ?? '', 28)}` : undefined }
    case 'calendar_events': { const n = out.split('\n').filter(l => l.startsWith('event=')).length; return n ? `${n} event${n === 1 ? '' : 's'} on your calendar` : undefined }
  }
  return undefined
}
