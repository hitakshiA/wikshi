// The phone screen, beside the lens: how to get started, who the glasses are signed in as, the one
// setting that needs the phone (audio: WebViews allow it only after a tap here), and the gestures.
// Built from @maticsh/phone parts; phone.css lays the dark Even look over the kit's stylesheet.
import { button, card, delegate, esc, heading, note, toggleRow } from '@maticsh/phone'
// the kit's own stylesheet, imported by name: the build drops the package's bare css import
import '@maticsh/phone/shell.css'
import './phone.css'

type Deps = {
  sound: { readonly on: boolean }
  /** Must run inside the tap (autoplay policy). */
  unlock: () => boolean
  disable: () => void
  store: { get: (k: string) => Promise<string>; set: (k: string, v: string) => Promise<void> }
  /** Tells the server whether to stream spoken replies. */
  voiceOut: (enabled: boolean) => void
  /** Enter the guest demo, or sign these glasses out. */
  guest: () => void
  signOut: () => void
}

/** What the phone knows about the glasses: still connecting, waiting to pair (with the code), or signed in. */
export type PhoneState =
  | { kind: 'connecting' }
  | { kind: 'pair'; code?: string; url?: string }
  | { kind: 'in'; name?: string; demo: boolean }

const row = (title: string, sub: string, right = '') =>
  `<div class="row"><span class="label"><b>${esc(title)}</b><span>${esc(sub)}</span></span>${right}</div>`

const GESTURES = card([
  row('Tap', 'Does what the bottom line says. Nothing sends without it, and you get a few seconds to undo.'),
  row('Swipe', 'Another draft of the reply. On Home: the next group.'),
  row('Swipe up on a card', 'The original email, in plain text.'),
  row('Hold', 'Talk: “reply yes”, “move it to Friday”, “what’s next?”'),
  row('Double-tap', 'Not now: the card waits on Home.'),
].join(''))

export async function mountPhone(root: HTMLElement, d: Deps) {
  let resume = false // sound was on last time; the WebView still needs one tap
  let state: PhoneState = { kind: 'connecting' }

  const render = () => {
    const sound = `${card(toggleRow({ title: 'Spoken replies', sub: resume ? 'Tap to resume' : 'Answers read aloud', on: d.sound.on, act: { name: 'sound' } }))}
  ${note('Replies play on this phone or your earbuds. The glasses have no speaker.')}`
    let body = ''
    if (state.kind === 'connecting') {
      body = `<p class="lead">Connecting to Wikshi…</p>${note('If this takes more than a few seconds, check that your phone is online.')}`
    } else if (state.kind === 'pair') {
      const host = (state.url ?? 'https://app.wikshi.xyz/pair').replace(/^https?:\/\//, '')
      const code = state.code ? `${state.code.slice(0, 3)} ${state.code.slice(3)}` : '…'
      body = `<p class="lead">Wikshi reads your mail, meetings and docs, and brings only what needs you to your glasses, with a reply ready.</p>
  ${heading('Use your own Google account')}
  ${card([
    row('1. Open the pairing page', host, `<a class="pill" href="${esc(state.url ?? 'https://app.wikshi.xyz/pair')}" target="_blank" rel="noopener">Open</a>`),
    row('2. Enter this code', 'It is on your glasses too, and changes every few minutes.', `<b class="code">${esc(code)}</b>`),
    row('3. Sign in with Google', 'Nothing is sent, shared or booked without your tap.'),
  ].join(''))}
  ${heading('Or look around first')}
  ${card(row('Guest demo', 'A sample day with mail, meetings and docs. Nothing reaches real people.', button({ label: 'Try it', act: { name: 'guest' } })))}`
    } else {
      const who = state.demo ? 'Guest demo' : state.name || 'Your account'
      body = `<p class="lead">Connected to your glasses.</p>
  ${card(row(who, state.demo ? 'A sample account. Approve, edit and talk freely: nothing reaches real people.' : 'Signed in on these glasses.', button({ label: state.demo ? 'Exit demo' : 'Sign out', variant: 'ghost', act: { name: 'signout' } })))}
  ${heading('Sound')}
  ${sound}
  ${heading('On your glasses')}
  ${GESTURES}`
    }
    root.innerHTML = `<main class="wk-phone"><h1>wikshi</h1>${body}</main>`
  }
  const toggle = async () => {
    // unlock() runs synchronously inside the click, before any await
    if (d.sound.on) { d.disable(); await d.store.set('wk.sound', '0') }
    else if (d.unlock()) await d.store.set('wk.sound', '1')
    resume = false
    render()
    d.voiceOut(d.sound.on)
  }
  delegate(root, { sound: () => void toggle(), guest: () => d.guest(), signout: () => d.signOut() })
  render()
  if ((await d.store.get('wk.sound')) === '1' && !d.sound.on) { resume = true; render() }
  return { set(s: PhoneState) { state = s; render() } }
}
