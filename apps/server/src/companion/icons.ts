import { siGmail, siGooglecalendar, siGoogledrive, siGoogledocs, siGooglesheets, siGoogleslides, siGoogletasks, siGooglemeet, siNotion } from 'simple-icons'

// Real service marks (Simple Icons, CC0) in each brand's own colour. Notion's
// mark is black, so it takes the page's ink and works in light and dark.

const MARKS = {
  gmail: { path: siGmail.path, fill: `#${siGmail.hex}`, title: 'Gmail' },
  calendar: { path: siGooglecalendar.path, fill: `#${siGooglecalendar.hex}`, title: 'Google Calendar' },
  drive: { path: siGoogledrive.path, fill: '#1FA463', title: 'Google Drive' },
  docs: { path: siGoogledocs.path, fill: `#${siGoogledocs.hex}`, title: 'Google Docs' },
  sheets: { path: siGooglesheets.path, fill: `#${siGooglesheets.hex}`, title: 'Google Sheets' },
  slides: { path: siGoogleslides.path, fill: `#${siGoogleslides.hex}`, title: 'Google Slides' },
  tasks: { path: siGoogletasks.path, fill: `#${siGoogletasks.hex}`, title: 'Google Tasks' },
  meet: { path: siGooglemeet.path, fill: `#${siGooglemeet.hex}`, title: 'Google Meet' },
  notion: { path: siNotion.path, fill: 'currentColor', title: 'Notion' },
  // plain glyphs for what isn't an app; they take the ink colour
  contacts: { path: 'M12 12a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9Zm0 2c-4.4 0-8 2.2-8 5v2h16v-2c0-2.8-3.6-5-8-5Z', fill: 'currentColor', title: 'Google Contacts' },
  reminder: { path: 'M12 22a2.5 2.5 0 0 0 2.45-2h-4.9A2.5 2.5 0 0 0 12 22Zm7-6V11a7 7 0 0 0-5.5-6.84V3a1.5 1.5 0 0 0-3 0v1.16A7 7 0 0 0 5 11v5l-2 2v1h18v-1l-2-2Z', fill: 'currentColor', title: 'Reminder' },
  screener: { path: 'M10 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm0 2c-4 0-7 2-7 4.5V20h11.3a6 6 0 0 1-.3-1.8c0-2 1-3.8 2.5-4.9A12 12 0 0 0 10 13Zm9 1v3h3v2h-3v3h-2v-3h-3v-2h3v-3h2Z', fill: 'currentColor', title: 'New people' },
} as const
export type Service = keyof typeof MARKS

/** An inline service logo. `label` false hides it from screen readers when text already names it. */
export function icon(name: Service, size = 18, label = false) {
  const m = MARKS[name]
  return `<svg class="svc" viewBox="0 0 24 24" width="${size}" height="${size}" fill="${m.fill}" ${label ? `role="img" aria-label="${m.title}"` : 'aria-hidden="true"'}><path d="${m.path}"/></svg>`
}

/** Google's standard multicolour "G" for the sign-in button. */
export const GOOGLE_G = `<svg class="svc" viewBox="0 0 48 48" width="20" height="20" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>`

/** Which service a plan step or card source belongs to. */
export const serviceOf = (kind: string): Service | null => {
  const [app] = kind.split('.')
  switch (app) {
    case 'gmail': case 'followup': case 'commitment': return 'gmail'
    case 'calendar': return 'calendar'
    case 'drive': return 'drive'
    case 'docs': return 'docs'
    case 'sheets': return 'sheets'
    case 'slides': return 'slides'
    case 'tasks': return 'tasks'
    case 'notion': return 'notion'
    case 'contacts': return 'contacts'
    case 'reminder': return 'reminder'
    case 'sender': return 'screener'
    default: return null
  }
}
