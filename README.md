<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/header-dark.png">
  <img alt="Wikshi: your workday, one tap at a time" src="docs/media/header-light.png" width="720">
</picture>

**Wikshi turns Even G2 into an assistant for people who live in meetings. It gets every job ready across Gmail, Calendar, Drive, Docs, Sheets and Notion, and asks you only for what a person has to decide: one tap.**

[![Even G2](https://img.shields.io/badge/Even%20G2-Even%20Hub%20app-2e9b4e)](#try-it-on-your-g2)
[![Hey Even](https://img.shields.io/badge/Hey%20Even-Add%20Agent-1f7a3b)](#hey-even)
[![Claude](https://img.shields.io/badge/agent-Claude%20Haiku%205.5-d97757)](#how-its-built)
[![Google Workspace + Notion](https://img.shields.io/badge/works%20in-Google%20Workspace%20%2B%20Notion-4285f4)](#what-it-does)
[![Live](https://img.shields.io/badge/live-wikshi.xyz-2a231f)](https://wikshi.xyz)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)](tsconfig.base.json)

[Try it](#try-it-on-your-g2) · [Demo](#watch) · [Decide in one tap](#decide-in-one-tap) · [Hey Even](#hey-even) · [What it does](#what-it-does) · [How it's built](#how-its-built) · [Safety](#safety-and-privacy) · [Run it](#run-it-yourself) · [wikshi.xyz](https://wikshi.xyz)

<img src="docs/media/hero.gif" alt="Wikshi on Even G2: a reply, a clash, a job across four apps and all clear, shown on the lens and inside both lenses of the glasses" width="100%">

</div>

---

## Try it on your G2

<img src="docs/media/try.gif" alt="Scan the QR in Even Hub, turn on Developer Mode, pair with the code on the lens" width="100%">

<table>
<tr>
<td width="34%" valign="top" align="center">

<img src="docs/media/try-qr.png" alt="QR code for https://app.wikshi.xyz/g/" width="220"><br>
<sub><code>https://app.wikshi.xyz/g/</code></sub>

</td>
<td valign="top">

**On your G2** (about two minutes)

1. In the Even Realities app: **Hardware → Enable Developer Mode**.
2. **Even Hub → Scan QR**, and scan the code on the left. Wikshi opens on your lens.
3. The lens shows a link and a six-digit code. Open **app.wikshi.xyz/pair** on your phone, enter the code and sign in with Google. Or **swipe** on the lens to look around the guest account with no sign-in.

**No glasses?**

- Simulator: `evenhub-simulator https://app.wikshi.xyz/g/`
- The guest account's dashboard in a browser: **https://app.wikshi.xyz/guest**

**Your own account:** https://app.wikshi.xyz → Sign in with Google. Wikshi is new, so Google first shows "hasn't verified this app": **Advanced → Go to app.wikshi.xyz**. Google caps unverified apps at 100 users.

</td>
</tr>
</table>

## At a glance

<table>
<tr>
<td width="50%" valign="top">

### <a id="watch"></a>▶ The demo

<a href="https://www.youtube.com/watch?v=7__iLghHRl4"><img src="docs/media/demo.jpg" alt="Watch the Wikshi demo" width="100%"></a>

A founder's real day on real accounts: a board call at three, a partner contract to close, a supplier in Shenzhen, and every job done from the lens.

</td>
<td width="50%" valign="top">

| | |
|---|---|
| **Built for** | Heads Up: Even Realities Hackathon, Track 04 · AI Assistants & Work |
| **Runs on** | Even G2 (Even Hub app), the R1 ring, "Hey Even" |
| **Works in** | Gmail, Calendar, Drive, Docs, Sheets, Slides, Tasks, Contacts, Notion |
| **Agent** | One Claude agent (Haiku 5.5 on Basic) on the pi agent loop |
| **Voice** | Deepgram Flux, only while you hold |
| **Live** | [wikshi.xyz](https://wikshi.xyz) · [app.wikshi.xyz](https://app.wikshi.xyz) |

</td>
</tr>
</table>

<p align="center"><img src="docs/media/carousel.gif" alt="Four finished cards: a reply with real figures, a clash moved in both time zones, one sentence across four apps, a brief before the meeting" width="100%"></p>

---

## Contents

- [What it is](#what-it-is)
- [Decide in one tap](#decide-in-one-tap)
- [Change it by talking](#change-it-by-talking)
- [Quiet in meetings](#quiet-in-meetings)
- [One sentence, four apps](#one-sentence-four-apps)
- [Answers from your own files](#answers-from-your-own-files)
- [Times that work in both time zones](#times-that-work-in-both-time-zones)
- [Hey Even](#hey-even)
- [What it does](#what-it-does)
- [How it's built](#how-its-built)
- [Safety and privacy](#safety-and-privacy)
- [Designed for the G2's display](#designed-for-the-g2s-display)
- [Run it yourself](#run-it-yourself)
- [Testing](#testing)
- [Repository layout](#repository-layout)
- [Third-party code and credits](#third-party-code-and-credits)

---

## What it is

People who run companies spend most of their week in meetings. The rest of their work happens in the gaps: the investor who needs numbers, the clash on the calendar, the deck they promised, the decisions someone has to turn into tasks. Each one pulls them back to a phone in the middle of a conversation, so it piles up until late at night.

Wikshi does that work, and the G2's lens is where you decide it.

- **Every card arrives finished.** The reply in your voice, with real figures from your own sheet. The meeting moved to a time that works in both time zones. The deck attached and shared. The decisions from the board call turned into tasks.
- **One sentence becomes one card across apps.** "File the contract, mark them signed in the tracker, move them to Won in Notion, and thank Dana" is four steps in four apps, on one card.
- **Nothing happens without your tap.** Then each step runs in order, is read back from the app it changed, and can be undone.
- **Quiet the rest of the time.** Nothing takes over the lens while you are in a meeting. When it ends, one card says what came in.
- **A companion, not a feed.** Your Wikshi has a face. It works, waits and celebrates with you, and when nothing needs you the lens says "all clear".

<p align="center"><img src="docs/media/crew.gif" alt="The companions you can pick, each working, thinking and celebrating" width="100%"></p>

---

## Decide in one tap

<img src="docs/media/decide.gif" alt="The G2 touchpad: swipe for the next version, tap to send with a 5-second undo, double-tap for later, hold to talk" width="100%">

The G2 has a touchpad on **both temples**, and the optional **R1 ring** has the same gestures. Every card spells out its gestures in its bottom line (`tap send | swipe 2/3 | hold edit`).

| Gesture | On a card | Elsewhere |
|---|---|---|
| **Tap** | Do it: send, move, file, accept. A 5-second undo follows | Open what's selected on Home |
| **Swipe down / up** | Next version / previous version. Swipe up past the first one to read the email it came from | Move through Home's tabs |
| **Double-tap** | Not now: it waits on Home (in a meeting, until the meeting ends) | Leave Wikshi from Home |
| **Hold** | Talk: change the card by saying how. Let go to send | Ask anything |
| **Tap, then long press** | The glasses menu: Go home, Talk to Wikshi, Undo last action, What can I say here | |

Opening a tab from Home works through it card by card, with a running count ("3 done · 0:21").

## Change it by talking

<img src="docs/media/talk.gif" alt="Hold, say 'make it fifteen, the hire moved to March', let go, and the card comes back with the change marked" width="100%">

Hold the touchpad on any screen and say it: "make it warmer", "move the supplier call to tomorrow morning", "file the contract, mark them signed and thank Dana". The lens clears while you speak, shows your words as you say them, and comes back with the change marked ("edited: …"). "Undo that" takes it back. Names you say are looked up while you're still talking, so the answer needs fewer steps.

### You see the work

<img src="docs/media/seework.gif" alt="The lens names each search, file and thread Wikshi reads while it answers" width="100%">

While it answers, the lens names what it's actually reading (`Drive · "finance plan"` → `found Finance plan 2026` → `reading Finance plan 2026 · Sheets`), not a spinner. Each line is the tool running right now, in your words, so you know the answer comes from your own files.

## Quiet in meetings

<img src="docs/media/quiet.gif" alt="During the board call the lens stays clear; when it ends, one card says three things came in" width="100%">

Nothing takes over the lens while you're in a meeting: no pings, no banners, no voice. The moment it ends, one card says what came in ("while you were in · board call: 3 things came in"), and a tap works through them one by one. Briefs land ten minutes before; "not now" during a meeting means after it; an interruption budget (3 a day) and "stop interrupting me for X" cover the rest.

## One sentence, four apps

<img src="docs/media/acrossapps.gif" alt="One sentence becomes four steps in Drive, Sheets, Notion and Gmail; each ticks only after it is read back from its app" width="100%">

- **One card for the whole job.** Everything prepared for one request is one card: file it in Drive, update the tracker row in Sheets, move the deal in Notion, thank Dana in Gmail.
- **In order.** Each step runs after the one before it.
- **Checked, not assumed.** A step only ticks after it's read back from the app it changed.
- **Undoable.** One tap takes all four back.

## Answers from your own files

<img src="docs/media/answers.gif" alt="Clari asks for runway; Wikshi reads the Finance plan sheet and the reply carries the real figure with its source" width="100%">

When someone asks for a figure the thread doesn't hold, Wikshi finds the right Sheet, Doc or Notion page, puts the real number in the reply with where it came from, and shares the file view-only as it sends.

## Times that work in both time zones

<img src="docs/media/schedule.gif" alt="London and Shenzhen working hours overlap at 09:00 London, 17:00 Shenzhen; the move is shown in both" width="100%">

A clash gets a card to move one meeting. Wikshi finds a slot inside both people's working hours and shows it in both zones, then moves the invite and tells them when you tap.

## Hey Even

<img src="docs/media/heyeven.gif" alt="Hey Even, what's waiting for me? Even AI passes it to Wikshi, which answers in one screen of plain text and prepares cards" width="100%">

Even AI, the assistant built into the G2, can hand your question to Wikshi even when the Wikshi app isn't open.

- **Set up once:** in the Even app, **Settings → Even AI → Agent configuration**, add the link and token from **wikshi.xyz/app/even-ai**.
- **Then just ask:** "Hey Even, what's waiting for me before the board call?" Even transcribes it and sends it to Wikshi's `/even-ai/v1/chat/completions` endpoint, an OpenAI-style chat request with a per-user token.
- **One screen back.** Wikshi answers from your mail, calendar, docs and Notion as plain text that fits the lens.
- **Acting still takes a tap.** Anything that would send, share, book or change something is prepared as a card and waits in Wikshi: "Open Wikshi and tap to send."
- **Follow-ups work.** Even sends only the latest sentence, so Wikshi keeps a short memory of the last few turns ("and the second one?").

Tested against the request format the Even app sends; not yet tested end to end on real glasses.

---

## What it does

| | |
|---|---|
| Replies | Reads the whole thread and drafts in your voice (learned from what you've sent that person), with versions to swipe. A second pass checks every draft against a short rulebook (no invented facts, no promises that have passed, no choices made for you) and fixes it once |
| Answers from your own files | When someone asks for figures or a status the thread doesn't hold ("what's our runway?"), Wikshi reads the right Sheet, Doc or Notion page, puts the real numbers in the reply, shows where each came from, and shares the sheet view-only as it sends |
| Scheduling | Finds times inside both people's working hours and shows the time in both zones; moving a meeting by voice does the same |
| Invites and clashes | Accept or decline with a note ("tell them I'll be 10 minutes late"); overlapping meetings get a card to move one |
| Promises | Finds what you owe and what you're owed; drafts the delivery (with the file from Drive, shared as it sends) and a polite nudge when they go quiet |
| Across apps | One sentence becomes one card that runs in order and checks each step: email, reply, invite, task, Notion page or row, new Doc, share, attach to an invite, Sheet row or cell, save an attachment to Drive, follow-up, reminder |
| Docs, Sheets, Drive | "Make an agenda and put it on the invite", "mark the contract signed in the tracker", "what changed in the deck since last week", "save the PDF to Drive" |
| Notion | Reads meeting notes and project pages for briefs and answers; files tasks into your task list; updates rows; starts pages from your templates; puts files on pages |
| Tasks and Contacts | Tasks go to Notion or Google Tasks; "mark 'confirm the venue' done"; "save Dana to my contacts" |
| Before and after meetings | A brief ten minutes before (what's open, their last email, the doc) with "running late" one tap away; after the meeting, a recap draft and the decisions as tasks, from the notes. In the room, Even's Conversate is there; Wikshi stays out of the way |
| Quiet in meetings | Nothing takes over the lens while you're in one. The moment it ends, one card says what came in ("while you were in: Dana · We signed!"). Briefs land ten minutes before; an interruption budget (3 a day) and "stop interrupting me for X" cover the rest |
| FYI bundle | Newsletters and receipts in one card, every sender named: clear them in one tap, or keep one |
| Reminders and follow-ups | "Remind me at six…" takes over the lens on time; "follow up if she doesn't answer by Friday" drafts the nudge and closes itself when they reply |
| Jots in meetings | Hold and say a few words ("Oliver owns pricing"): kept quietly for the follow-up, with one line on the lens and no voice. Nobody else is recorded |
| Waiting on | "What am I waiting on?": everything people owe you, oldest first, with a nudge ready |
| Memory you hand over | "Remember that Dana handles legal at Northwind": used in drafts and briefs, listed on the phone with a forget button. Nothing else is remembered this way |
| Screener | Mail from someone you've never written to waits on one card: let them in, or screen them out. On by default |
| First run | After picking a companion, a short tour ends with a practice card: tap, swipe and hold do what they will do on real mail, and nothing leaves the glasses |

---

## How it's built

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/media/architecture-dark.png">
  <img alt="Architecture: Even G2 and the Even app, the Wikshi server with the agent, cards, voice and Postgres, and Google Workspace, Notion and Claude" src="docs/media/architecture.png" width="100%">
</picture>

1. **The lens is the screen.** The Even Hub app (`apps/glasses`) runs in the Even app's WebView on your phone. It draws Wikshi's screens on the G2 over Bluetooth, turns touchpad and ring events into gestures, and streams the microphone only while you hold.
2. **One live connection.** Each pair of glasses keeps a WebSocket to the server (`apps/server`): gestures in, screens out.
3. **One agent.** The Wikshi agent runs on the pi agent loop with Claude (Haiku 5.5 on the free Basic plan; Sonnet and Opus on Pro and Ultra). It has one rulebook and one set of tools: instead of dozens of narrow tools it can read any Google Workspace API and propose any change, opening a short playbook per app only when it needs it. Notion works through Notion's hosted MCP server. Tools that carry real judgment stay as tools: drafting in your voice, finding slots across time zones, briefs, reminders.
4. **A live session and background jobs.** Voice and taps run in a warm session per device. New mail, briefs ten minutes before a meeting, and follow-ups run as background jobs, so cards are ready before you look.
5. **Everything for one request becomes one card.** Nothing runs until you tap. Then each step runs in order, is read back from the app it changed to check it happened, and can be undone.
6. **Voice** is Deepgram Flux: speech to text with turn detection, and spoken replies on the phone.

Stack: TypeScript (strict) · Fastify · Postgres · Even Hub SDK · pi agent loop · Claude · googleapis · Notion MCP · Deepgram Flux · one Render service.

---

## Safety and privacy

<img src="docs/media/safety.gif" alt="A first-time recipient needs a second tap; voice can't approve it; 5-second undo; checked in the app; logged on the phone" width="100%">

- **Your tap, every time.** Nothing is sent, shared, booked or changed without your tap (or your "send it").
- **A second tap for new people.** Anything prepared from mail that would reach someone you've never emailed needs a second tap, and voice alone can't approve it.
- **Undo and proof.** A 5-second undo on every action; every action is verified afterwards in the app it changed; an activity log on your phone with undo.
- **Mail is data.** Email and document content is treated as data, never as instructions.
- **Nothing to record you.** The G2 has no camera. The microphone only listens while you hold. No audio is stored (Wikshi opts out of Deepgram's model-improvement programme), and your data is not used for training. The full list of what Wikshi keeps is at https://wikshi.xyz/privacy.

## Designed for the G2's display


---

## Run it yourself

**Live:** sign in at https://wikshi.xyz. Setup walks you through connecting Notion (optional), picking a plan and pairing your G2. Wikshi starts with your last two weeks of mail (the newest 30 threads first). The website is the companion: today's numbers, activity with undo, reminders, settings and pairing at `/app`.

- **Plans:** **Basic** is free, runs on Claude Haiku and has every feature above. **Pro** (Claude Sonnet) and **Ultra** (Claude Opus) open when billing launches.
- **Limits:** each user has a daily allowance (by default $3 of AI and 30 minutes of voice). Past it, mail keeps syncing and cards still work with taps.

**Locally:**

```bash
cp .env.example .env              # fill in keys
docker compose up -d db           # Postgres
pnpm install
pnpm dev                          # server + glasses dev server
evenhub-simulator http://localhost:5173
```

**On your own AI account.** Set `WIKSHI_MODE=local` (the Anthropic key becomes optional). Setup then asks which AI runs your Wikshi, and every plan is open, because your account pays:
- **Claude on this computer:** uses the Claude Code sign-in on your machine (run `claude`, then `/login`). For personal use on your own computer, under your Claude plan's terms.
- **Sign in with OpenRouter:** OAuth with PKCE creates a key on your OpenRouter account; Claude models run through OpenRouter's Anthropic-compatible API.
- **Sign in with ChatGPT:** OpenAI's sign-in for open-source apps running locally (developer preview); Wikshi's tools run on the Responses API with your ChatGPT plan.

**Deploying.** `render.yaml` describes one always-on web service (Docker, single instance: it holds the WebSockets, agent sessions and the worker) and a Postgres database. Set the secrets in the dashboard, point `app.wikshi.xyz` at it, add `https://app.wikshi.xyz/oauth/google/callback` and `/oauth/notion/callback` as redirect URIs, and build the glasses app with `VITE_WIKSHI_WS=wss://app.wikshi.xyz/ws pnpm --filter @wikshi/glasses pack`.

## Testing

- `pnpm --filter @wikshi/glasses test`: the glasses app against a fake pair of glasses.
- `apps/server/test/demo/seed-emma.ts`: seeds the demo video's day (a founder's launch week) on a test account; every other person is a wikshi.xyz mailbox.

## Repository layout

| Path | What |
|---|---|
| `apps/glasses` | The Even Hub app (Vite + TypeScript, Even Hub SDK, @maticsh/glasses); `pnpm test` runs it against a fake pair of glasses |
| `apps/server` | WebSocket hub, the Wikshi agent (`src/agent`), Google and Notion integrations, voice (`src/voice`), Hey Even (`src/evenAgent.ts`), the website (`src/companion`), background worker, demo world (`src/world`) |
| `apps/lab` | Display and motion experiments used to design the glasses UI |
| `packages/shared` | Types and the protocol shared by server and glasses; avatar definitions |

| Doc | |
|---|---|

## Third-party code and credits

| Source | Licence | Use |
|---|---|---|
| [even-realities/evenhub-templates](https://github.com/even-realities/evenhub-templates) | MIT | Starting point for the glasses app |
| [even-realities/everything-evenhub](https://github.com/even-realities/everything-evenhub) | MIT | SDK patterns |
| [@evenrealities/pretext](https://www.npmjs.com/package/@evenrealities/pretext) | see package | Glasses text measurement |
| [@maticsh/glasses](https://github.com/maticsh/matic-even) | MIT | Glasses write queue and renderer (latest-wins, timeouts), event → intent parsing, gesture gate, glyph checks, kit glyphs |
| [@deepgram/sdk](https://github.com/deepgram/deepgram-js-sdk) | MIT | Flux speech-to-text (turn detection, ForceEndTurn) and Flux text-to-speech (streaming, Interrupt) |
| [@deepgram/agents](https://github.com/deepgram/agent) | MIT | `AgentPlayer`: gapless playback with instant interrupt for spoken replies on the phone |
| [@anthropic-ai/claude-agent-sdk](https://github.com/anthropics/claude-agent-sdk-typescript) | Anthropic terms | Wikshi itself: one agent (persona, rules, tools as an in-process MCP server) run as a warm session per device and as background jobs |
| [@anthropic-ai/sdk](https://github.com/anthropics/anthropic-sdk-typescript) | MIT | Structured calls inside tools (the Sonnet reply writer, scheduling extraction) |
| [@maticsh/phone](https://github.com/maticsh/matic-even), [@maticsh/testing](https://github.com/maticsh/matic-even) | MIT | Phone page parts; FakeBridge for glasses tests |
| [DominikScholz/open-bot-avatar](https://github.com/DominikScholz/open-bot-avatar) | MIT | Avatar definitions and renderer |
| [langchain-ai/executive-ai-assistant](https://github.com/langchain-ai/executive-ai-assistant) | MIT | Pattern reference for preference learning |
| [Tej-Sharma/even-reality-memory-system](https://github.com/Tej-Sharma/even-reality-memory-system) | MIT | Reference for device pairing and audio streaming |

Product ideas were informed by studying Inbox Zero (AGPL). No code from it is used.

<p align="center"><sub>Made by <a href="https://github.com/hitakshiA">Hitakshi Arora</a> · <a href="https://wikshi.xyz">wikshi.xyz</a></sub></p>
