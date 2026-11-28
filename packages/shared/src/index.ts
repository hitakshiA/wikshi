// Types shared by the server and the glasses client. The glasses are a thin
// renderer: every screen is driven by messages from the server.

export type CardType =
  | 'reply' | 'rsvp' | 'schedule' | 'conflict' | 'access' | 'comment'
  | 'owe' | 'nudge' | 'followup_pack' | 'travel' | 'relationship'
  | 'capture_confirm' | 'agent_question' | 'brief' | 'fyi'
  | 'cross_app' | 'reminder' | 'catchup' | 'screener'

export type Moment = 'morning' | 'pre' | 'post' | 'gap' | 'eod'
export type Risk = 'low' | 'med' | 'high'

export interface Action {
  id: string
  label: string // shown on the lens, ≤ 24 chars
}

export interface SourceRef {
  kind: 'gmail' | 'calendar' | 'drive' | 'notion'
  id: string
  title?: string
}

export interface Card {
  id: string
  type: CardType
  moment?: Moment
  priority: number
  risk: Risk
  /** privacy view line: "Maya is waiting · reply" */
  privacyLine: string
  /** "maya chen · investor · 2h" */
  title: string
  /** quoted ask, ink 2 */
  quote?: string
  /** prepared action text (draft, slot offer…), ink 4, typed in */
  draft?: string
  /** exact recipients / time read-back, ink 1 */
  readback?: string
  /** what the draft commits you to, checked: "offers Thu 3 pm (free)" or "! Thu 3 pm clashes: design review" */
  claims?: string
  /** set when a card prepared from something Wikshi read would reach someone new: a second tap is needed */
  guard?: string
  /** what kind of card this is, in a word or two, shown on its top line ("brief", "reply", "invite") */
  kindLabel?: string
  /** what holding to talk does on this card, shown in its action line ("hold to edit", "hold: other time") */
  voiceHint?: string
  /** what the last voice change did, shown in place for a few seconds ("warmer · added Friday") */
  edited?: string
  primary: Action
  variants: Action[]
  voiceEditable: boolean
  confidence: number
  personEmail?: string
  sources: SourceRef[]
  createdAt: string
  /** privacy view (C23): show only privacyLine until the wearer taps */
  privacy?: boolean
  /** which prepared option is showing: 1-based index of count, with its label */
  option?: { index: number; count: number; label: string }
}

/** Lens and voice preferences from the user's settings, pushed live to the glasses. */
export interface LensPrefs { animation: 'lively' | 'calm' | 'off'; transitions: boolean; pageSeconds: number; textSize: 'normal' | 'large'; handsFree: boolean; voiceOut: boolean }

export type PlanStep =
  /** threadId '' starts a new email (e.g. a running-late note to meeting attendees) */
  | { kind: 'gmail.send'; threadId: string; to: string[]; cc?: string[]; bcc?: string[]; subject: string; body: string; inReplyTo?: string; attachDriveFileIds?: string[]
      /** files that go with it: an email's own attachments (forwarding) and Drive files (Docs/Sheets/Slides as PDFs) */
      files?: { messageId: string; attachmentId: string; name: string; mimeType: string }[]; driveFiles?: { fileId: string; name: string }[] }
  | { kind: 'gmail.archive'; threadIds: string[] }
  | { kind: 'gmail.label'; threadIds: string[]; add: string[]; remove: string[] }
  | { kind: 'calendar.rsvp'; eventId: string; response: 'accepted' | 'declined' | 'tentative'; note?: string }
  | { kind: 'calendar.hold'; start: string; end: string; title: string; attendees: string[] }
  | { kind: 'calendar.move'; eventId: string; start: string; end: string; notify: boolean }
  | { kind: 'drive.grant'; fileId: string; email: string; role: 'reader' | 'commenter' | 'writer' }
  | { kind: 'drive.commentReply'; fileId: string; commentId: string; text: string; resolve: boolean }
  | { kind: 'notion.createTask'; title: string; due?: string; relationUrl?: string; assignee?: string }
  | { kind: 'gmail.draft'; threadId: string; to: string[]; cc?: string[]; subject: string; body: string; inReplyTo?: string }
  | { kind: 'docs.create'; title: string; markdown: string; shareWith?: string[] }
  | { kind: 'calendar.focus'; start: string; end: string; title?: string }
  | { kind: 'drive.saveAttachment'; messageId: string; attachmentId: string; name: string; mimeType: string; folder?: string }
  | { kind: 'calendar.attach'; eventId: string; fileId: string; title: string }
  | { kind: 'docs.append'; fileId: string; title: string; text: string; afterHeading?: string }
  | { kind: 'sheets.update'; fileId: string; title: string; cells: { range: string; column: string; before: string; after: string }[] }
  | { kind: 'sheets.append'; fileId: string; title: string; tab: string; row: string[] }
  | { kind: 'notion.append'; pageId: string; title: string; markdown: string; suggest?: boolean }
  | { kind: 'notion.meetingNote'; title: string; content: string }
  | { kind: 'tasks.complete'; taskId: string; title: string }
  | { kind: 'notion.comment'; pageId: string; discussionId: string; text: string }
  | { kind: 'notion.resolve'; discussionId: string; pageId?: string }
  | { kind: 'notion.react'; commentId: string; emoji: string }
  | { kind: 'notion.updateRow'; pageUrl: string; database: string; rowTitle: string; set: Record<string, unknown>; before: Record<string, unknown> }
  | { kind: 'commitment.update'; id: string; status: 'done' | 'snoozed' }
  /** watch for their answer: if none in afterDays, Wikshi drafts the nudge. threadId '' = the email sent earlier in this plan */
  | { kind: 'followup.watch'; personEmail: string; what: string; afterDays: number; threadId: string }
  /** a reminder that takes over the lens at `at` (ISO) */
  | { kind: 'reminder.set'; text: string; at: string; link?: string }
  | { kind: 'reminder.done'; id: string }
  /** the wearer quieted a sender: their mail never takes over the lens again */
  | { kind: 'sender.quiet'; email: string }
  /** the screener: let first-time senders in (their held cards show) or screen them out (archived, quiet) */
  | { kind: 'sender.screen'; emails: string[]; verdict: 'in' | 'out' }
  | { kind: 'contacts.save'; name: string; email: string; company?: string; jobTitle?: string; phone?: string }
  /** a new Notion page from the user's template page, renamed */
  | { kind: 'notion.fromTemplate'; templateId: string; templateName: string; title: string }
  /** an email attachment uploaded onto a Notion page */
  | { kind: 'notion.attachFile'; pageId: string; title: string; messageId: string; attachmentId: string; name: string; mimeType: string }
  | { kind: 'reminder.snooze'; id: string; minutes: number }
  /** send an email at a time ("send it at 8 tomorrow"); cancellable from Activity until then */
  | { kind: 'gmail.sendLater'; at: string; threadId: string; to: string[]; cc?: string[]; subject: string; body: string; inReplyTo?: string; files?: { messageId: string; attachmentId: string; name: string; mimeType: string }[]; driveFiles?: { fileId: string; name: string }[] }
  /** out of the inbox until a time, then back on top */
  | { kind: 'gmail.snooze'; threadIds: string[]; until: string; subject: string }
  /** the sender's own one-click unsubscribe (RFC 8058), else their unsubscribe address; then archived */
  | { kind: 'gmail.unsubscribe'; threadId: string; sender: string }
  /** Calendar out of office: declines meetings in that time (new ones, and existing ones when declineExisting) */
  | { kind: 'calendar.ooo'; start: string; end: string; title: string; message?: string; declineExisting: boolean }
  /** change a meeting: people in or out, a Meet link, a new name or place (everyone gets Google's update) */
  | { kind: 'calendar.update'; eventId: string; title: string; rename?: string; location?: string; add?: string[]; remove?: string[]; meet?: boolean; before: { title: string; location: string; attendees: string[] } }
  /** cancel a meeting the user organises; the note goes to everyone */
  | { kind: 'calendar.cancel'; eventId: string; title: string; note?: string }
  /** a copy of a Drive file under a new name ("a new proposal from the Acme one") */
  | { kind: 'drive.copy'; fileId: string; title: string; name: string; folder?: string }
  /** rename a Drive file and/or file it in a folder (made if missing) */
  | { kind: 'drive.move'; fileId: string; title: string; name?: string; folder?: string }
  /** take away someone's access to a file; who = an email, or "link" for anyone-with-the-link */
  | { kind: 'drive.revoke'; fileId: string; title: string; who: string }
  /** change words everywhere in a Google Doc (exact, case-sensitive) */
  | { kind: 'docs.replace'; fileId: string; title: string; find: string; replace: string }
  /** any Google API method the agent chose (the general write): run, verified, and undone by its recorded inverse */
  | { kind: 'api.call'; service: string; method: string; params?: Record<string, unknown>; body?: Record<string, unknown>; media?: { mimeType: string; body: string }; summary: string }
  /** a Notion MCP write the agent chose (create or update pages, comments) */
  | { kind: 'notion.call'; tool: string; args: Record<string, unknown>; summary: string }
  /** change words in a Google Slides deck, on one slide (1-based) or across it */
  | { kind: 'slides.replace'; fileId: string; title: string; find: string; replace: string; slide?: number }

export interface HomeView {
  greeting: string // "good afternoon · 13:52"
  hero?: { big: string; label: string; sub?: string; personEmail?: string } // "12 min" · "Maya Chen · deck review" · "you owe: pricing sheet"
  /** the kinds of thing waiting ("Replies 6"), and for each a short plain summary of what's in it */
  suggestions: { id: string; label: string; summary?: string }[] // ≤ 4
  waiting: number
  /** nothing waits and nothing is being prepared: the lens says "all clear" and little else */
  clear?: boolean
  /** one line under it, e.g. how a run just went ("9 decided in 2:41") */
  note?: string
  /** first run, before any card exists: what Wikshi is doing and what to try meanwhile */
  setup?: { title: string; body: string }
}

export type AvatarState =
  | 'idle' | 'blink' | 'needs' | 'nod' | 'listen' | 'think' | 'done' | 'happy' | 'alert' | 'sleep'

// ---- WebSocket protocol ------------------------------------------------------
export type ServerMsg =
  | { t: 'hello'; deviceId: string; paired: boolean; demo: boolean; /** who these glasses are signed in as */ name?: string }
  | { t: 'pair.code'; code: string; url: string }
  | { t: 'unpaired' }
  | { t: 'paired'; deviceToken: string; name: string; demo: boolean }
  | { t: 'home'; view: HomeView }
  | { t: 'card.show'; card: Card; position: { index: number; total: number }; /** working through a Home tab: decisions so far and when the run started (ms) */ run?: { done: number; since: number } }
  | { t: 'card.clear' }
  /** the email a card came from, cleaned to plain text for the lens */
  | { t: 'original'; cardId: string; from: string; when: string; subject: string; text: string; more: number }
  | { t: 'answer'; question: string; answer: string; detail?: string; source?: string }
  | { t: 'trace'; lines: string[] } // "moving pricing sync…", "└ checking Raj's free slots"
  | { t: 'toast'; text: string }
  | { t: 'undo.start'; cardId: string; ms: number; label: string }
  | { t: 'result'; cardId: string; ok: boolean; text: string }
  | { t: 'avatar'; state: AvatarState }
  | { t: 'avatar.set'; id: string } // the user's chosen avatar (open-bot-avatar id)
  | { t: 'prefs'; prefs: LensPrefs }
  | { t: 'onboard'; step: 'avatar' } // first startup: pick a companion, then the tour
  | { t: 'listen.level'; level: number } // 0..4
  | { t: 'listen.partial'; text: string }
  | { t: 'listen.final'; text: string }
  /** Streaming reply from the voice agent. mode 'toast' = one line over the current screen (it acted on it); 'screen' = full answer view. */
  | { t: 'answer.start'; question: string; mode: 'toast' | 'screen' }
  | { t: 'answer.delta'; text: string }
  | { t: 'answer.reset' } // drop text streamed before a tool call (narration, not the answer)
  | { t: 'answer.end'; source?: string; followUp?: boolean } // followUp: Wikshi asked you something; the mic reopens hands-free
  /** What Wikshi is doing while tools run ("checking mail…"): the lens is never silent. */
  | { t: 'answer.status'; text: string }
  /** Spoken reply audio for the phone/earbuds (G2 has no speaker): base64 PCM s16le 24 kHz mono. */
  | { t: 'speak.chunk'; pcm: string }
  | { t: 'speak.stop' } // barge-in or cancel: drop queued audio now
  /** Hands-free mode ended: the server heard the end of your turn (or nothing). Turn the mic off. */
  | { t: 'listen.close'; heard: boolean }
  | { t: 'error'; text: string; retry?: boolean }
  | { t: 'pong' }

export type Gesture = 'tap' | 'double' | 'up' | 'down' | 'hold' | 'release'

export type ClientMsg =
  | { t: 'hello'; deviceToken?: string; deviceNonce: string; app: string; version: string }
  | { t: 'pair.demo' }
  /** read the email a card came from */
  | { t: 'original'; cardId: string }
  /** sign this pair of glasses out (leave the guest demo, or switch account): back to the pairing screen */
  | { t: 'unpair' }
  | { t: 'gesture'; g: Gesture; screen: string; cardId?: string; suggestionId?: string; /** the card option the lens is showing (1-based), so a tap only ever does what was seen */ option?: number }
  /** hold = push-to-talk (release ends the turn); open = hands-free follow-up (the server detects the end of turn). */
  | { t: 'audio.start'; mode?: 'hold' | 'open' }
  | { t: 'audio.cancel' } // tap/swipe during a hands-free window: never mind
  | { t: 'voice.out'; enabled: boolean } // spoken replies on/off (phone or earbuds can play audio)
  | { t: 'audio.chunk'; pcm: string } // base64 PCM s16le 16 kHz mono
  | { t: 'audio.end' }
  | { t: 'voice.text'; text: string } // typed instead of spoken (phone, tests)
  | { t: 'avatar.choose'; id: string }
  | { t: 'ping' }

export const PROTOCOL_VERSION = 1
export * from './avatars.ts'
