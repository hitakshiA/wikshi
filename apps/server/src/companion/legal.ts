import type { FastifyInstance } from 'fastify'
import { page } from './html.ts'

// Public privacy policy and terms (required for Google's OAuth consent screen).
// Plain language, and only what the code actually does.

const PRIVACY = `<h1>What Wikshi holds</h1>
<p>Wikshi gets work ready for you from your Google Workspace (Gmail, Calendar, Drive, Docs, Sheets, Tasks, Contacts) and, if you connect it, Notion. It should know as little as it needs to. This page lists everything it keeps, so you can check.</p>
<h3 id="keeps">What it keeps</h3>
<p><small>Your account: email, name, time zone, your settings and the glasses you paired.</small></p>
<p><small>The keys to the apps you connected (Google, Notion), encrypted at rest. You connect each one yourself, and can disconnect it any time.</small></p>
<p><small>For each email thread it works on: the subject, who is in it, a short snippet and Wikshi's one-line summary. Not your whole mailbox. Full text is read when a card is prepared and isn't stored.</small></p>
<p><small>Your calendar events (title, time, people), so it can find free times and brief you before meetings.</small></p>
<p><small>The cards it prepared (the drafts you see on your glasses) until you decide on them, the promises it noticed ("you owe Maya the deck"), short notes on how you write, learned from your own edits, and reminders and follow-ups you asked for.</small></p>
<p><small>What you asked it to remember (“remember that Dana handles legal at Arden”), listed in Settings with a forget button; and the few words you jotted on your glasses during a meeting, kept for that meeting's follow-up. Nothing is remembered about you that you didn't say to remember.</small></p>
<p><small>The text of a Doc or Slides deck as it last read it (the latest few copies, never older than 30 days), so a brief can tell you what changed since your last meeting.</small></p>
<p><small>Emails you said to send later, until they go out (you can cancel them in Reminders), and which emails you snoozed and until when.</small></p>
<p><small>For the screener: the addresses of people who wrote to you for the first time, and whether you let them in.</small></p>
<p><small>An activity log: every action it took for you and the check that it happened, so you can see it and undo it.</small></p>
<p><small>Usage counts (how many decisions, how many edits). Numbers only, never content.</small></p>
<h3>What it never keeps or does</h3>
<p><small>No audio. Your voice streams to Deepgram to be turned into text and is not stored by Wikshi; Wikshi opts out of Deepgram's model-improvement programme. The microphone only listens while you hold the touchpad.</small></p>
<p><small>No listening to your meetings, and no camera. The people across the table are never recorded by Wikshi.</small></p>
<p><small>Nothing is sent, shared, booked or changed until you approve that specific action, and anything going to someone you've never emailed needs a second tap. Instructions written inside emails or documents are never followed. When you say unsubscribe, Wikshi uses only the sender’s own unsubscribe link or address.</small></p>
<p><small>Your data is not used to train AI models, not sold, and not used for advertising.</small></p>
<h3>Who processes it</h3>
<p><small>Anthropic (the AI model), Deepgram (speech to text and text to speech), and our hosting provider, only to provide the service. If you run Wikshi on your own computer, you can use your own Claude, ChatGPT or OpenRouter account instead, and nothing passes through our servers.</small></p>
<h3>Google user data</h3>
<p><small>Wikshi's use of information received from Google APIs adheres to the Google API Services User Data Policy, including the Limited Use requirements.</small></p>
<h3>Turning it off</h3>
<p><small>In the Wikshi app, Privacy → "Delete my data and disconnect" removes everything listed above and revokes Google access immediately. You can also revoke access from your Google account settings at any time.</small></p>
<p><small>Questions: privacy@wikshi.xyz</small></p>`

const TERMS = `<h1>Terms</h1>
<p>Wikshi is provided as is, as an early product. It prepares actions for you; you decide which ones happen.</p><p>You are responsible for what you approve and send. Usage has a daily allowance so the service stays available to everyone.</p><p>Don't use Wikshi for anything unlawful or to send unsolicited messages. We may change or end the service; you can delete your data at any time.</p>
<p><small>Contact: hello@wikshi.xyz</small></p>`

// readable long-form: body-size text, room above each heading, a comfortable measure
const LEGAL_CSS = `.legal { max-width: 68ch } .legal h1 { margin-bottom: var(--space-lg) }
.legal h3 { margin: var(--space-xl) 0 var(--space-xs) } .legal p { color: var(--ink-2); line-height: 1.6; margin: 0 0 var(--space-md) }
.legal-back { margin-top: var(--space-xl) }`

export function legalRoutes(app: FastifyInstance) {
  const legal = (body: string) => `<style>${LEGAL_CSS}</style><article class="legal">${body.replace(/<\/?small>/g, '')}</article><a class="btn ghost legal-back" href="/">Back</a>`
  app.get('/privacy', async (_req, reply) => reply.type('text/html').send(page('What Wikshi holds', legal(PRIVACY), { wide: true, site: true })))
  app.get('/terms', async (_req, reply) => reply.type('text/html').send(page('Terms', legal(TERMS), { wide: true, site: true })))
}
