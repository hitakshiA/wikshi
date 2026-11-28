// Wikshi glasses app: a thin renderer. The server decides what to show; the
// lens draws it and sends gestures back.
import { createGate, toIntent, type Intent } from '@maticsh/glasses'
import type { Gesture, ServerMsg } from '@wikshi/shared'
import { bridge, store } from './bridge.ts'
import { connect } from './net.ts'
import * as ui from './ui.ts'
import * as player from './player.ts'
import { mountPhone, type PhoneState } from './phone.ts'

await ui.mount()

// the phone page mounts after the connection opens: keep its latest state until then
let phone: Awaited<ReturnType<typeof mountPhone>> | undefined
let phoneState: PhoneState = { kind: 'connecting' }
const setPhone = (st: PhoneState) => { phoneState = st; phone?.set(st) }

// Render server messages strictly in order: overlapping screen updates race
// (e.g. card.clear's fade-out blanking the next home view).
let renderChain: Promise<unknown> = Promise.resolve()
let pendingHome: import('@wikshi/shared').HomeView | null = null
const net = connect(
  (m: ServerMsg) => {
    // audio never waits behind BLE screen updates
    if (m.t === 'speak.chunk') return player.enqueue(m.pcm)
    if (m.t === 'speak.stop') return player.stop()
    if (import.meta.env.DEV && m.t !== 'answer.delta' && m.t !== 'listen.partial') console.log('[wk] msg', m.t, 'on', ui.screen)
    renderChain = renderChain.then(() => handle(m)).catch(err => console.error('render', err))
  },
  online => void ui.setOnline(online),
)

async function handle(m: ServerMsg) {
  switch (m.t) {
    case 'hello': ui.resetScreen(); net.send({ t: 'voice.out', enabled: player.sound.on }); setPhone(m.paired ? { kind: 'in', name: m.name, demo: m.demo } : { kind: 'pair' }); break
    case 'pair.code': setPhone({ kind: 'pair', code: m.code, url: m.url }); return ui.showPair(m.code, m.url)
    case 'paired': setPhone({ kind: 'in', name: m.name, demo: m.demo }); return ui.showToast(m.demo ? 'guest demo' : 'paired')
    case 'unpaired': ui.resetScreen(); setPhone({ kind: 'pair' }); return ui.showToast('signed out')
    case 'home':
      pendingHome = m.view
      if (ui.inVoice()) return // shown when the conversation hands the lens back
      if (ui.screen === 'home' || ui.screen === 'boot' || ui.screen === 'pair' || ui.screen === 'result') return ui.showHome(m.view)
      return
    case 'card.show':
      // mid-conversation a card that changed waits: the lens moves to it once you've read the answer
      if (ui.inVoice()) return ui.deferCard(m.card, m.position)
      if (ui.screen === 'home') await ui.transition('in') // avatar hands you the card
      return ui.showCard(m.card, m.position, m.run)
    case 'original': if (m.cardId === ui.currentCardId) return ui.showOriginal(m); return
    case 'card.clear':
      if (ui.inVoice()) return ui.deferClear()
      await ui.transition('out')
      await ui.clearCard()
      // the home view often lands during the transition: show it now instead of an empty lens
      if (pendingHome && ui.screen === 'boot') await ui.showHome(pendingHome)
      return
    // something is running: that always shows at once, so its undo is in reach
    case 'undo.start': ui.exitVoice(); clearTimeout(voiceReturn); return ui.showUndo(m.label, m.ms)
    case 'result': ui.exitVoice(); clearTimeout(voiceReturn); return ui.showResult(m.ok, m.text)
    case 'avatar': return ui.avatar(m.state)
    case 'avatar.set': return ui.setAvatarId(m.id)
    case 'prefs': ui.setPrefs(m.prefs); if (!m.prefs.voiceOut) player.stop(); return
    case 'onboard': return ui.showPicker()
    case 'listen.partial': if (!listening) await ui.showListening('hold'); return ui.setListenText(m.text) // audio injected by the test harness
    case 'listen.final':
      if (m.text) return ui.showThinking(m.text)
      // heard nothing: back to where you were, and say so (otherwise it looks like nothing happened)
      await leaveVoice()
      return ui.showToast("didn't catch that")
    case 'answer.start': return ui.answerStart(m.question, m.mode)
    case 'answer.delta': return ui.answerDelta(m.text)
    case 'answer.reset': return ui.answerReset()
    case 'answer.end':
      await ui.answerEnd()
      if (m.followUp && ui.prefs.handsFree) void followUp()
      // once there's been time to read it, the lens moves on to what changed (or back); a tap does it now.
      // A question at the end ("Send it?") is answered on the card itself: tap, or hold to talk
      else if (ui.inVoice()) { clearTimeout(voiceReturn); voiceReturn = setTimeout(() => void leaveVoice(), ui.readTime()) }
      return
    case 'answer.status': return ui.showStatus(m.text)
    case 'listen.close':
      if (listening === 'open') { listening = false; await bridge.audioControl(false) }
      if (!m.heard) { await ui.endListening(); if (ui.inVoice()) await leaveVoice() }
      return
    case 'answer': return ui.showAnswer(m.question, m.answer, m.detail, m.source)
    case 'trace': return ui.showTrace(m.lines)
    case 'toast': return ui.showToast(m.text)
    case 'error': return ui.showToast(m.text.slice(0, 14))
  }
}

// ---- input --------------------------------------------------------------------
// Normalisation from the community G2 design system: drop swipes within 350ms of
// the last one, drop a tap within 200ms after any non-tap gesture.
const swipeGate = createGate(350) // one long swipe can arrive as several scroll events
let lastNonTap = 0
function accept(g: Gesture) {
  const now = Date.now()
  if (g === 'up' || g === 'down') {
    lastNonTap = now
    return swipeGate(now)
  }
  if (g === 'tap') return now - lastNonTap >= 200
  lastNonTap = now
  return true
}

// ---- voice -------------------------------------------------------------------
// hold anywhere to talk; release sends. Talking over Wikshi (barge-in) cuts it
// off. When Wikshi ends on a question the mic reopens by itself ('open') and
// the server hears when you're done; tap or swipe to skip.
let listening: false | 'hold' | 'open' = false
let followUpSeq = 0
async function startListening(mode: 'hold' | 'open') {
  if (listening === mode) return
  const wasOpen = listening === 'open'
  listening = mode
  player.stop() // barge-in: stop talking the moment the user does
  await ui.showListening(mode)
  net.send({ t: 'audio.start', mode })
  if (wasOpen) return // mic already on
  const ok = await bridge.audioControl(true)
  if (!ok) { listening = false; await ui.endListening(); await ui.showToast('no mic') }
}
async function stopListening() {
  if (listening !== 'hold') return
  listening = false
  await bridge.audioControl(false)
  net.send({ t: 'audio.end' })
  await ui.showThinking('')
}
async function cancelListening() {
  if (listening !== 'open') return
  listening = false
  await bridge.audioControl(false)
  net.send({ t: 'audio.cancel' })
  await ui.endListening()
}
/** Wikshi asked something: let it finish speaking, then listen without a press. */
async function followUp() {
  if (!ui.prefs.handsFree) return // the wearer turned hands-free off in Settings
  const seq = ++followUpSeq
  await player.idle()
  const s = ui.screen
  if (seq !== followUpSeq || listening || s === 'pair' || s === 'boot' || s === 'onboard' || s === 'tour') return
  await startListening('open')
}
function onAudio(pcm: Uint8Array, role?: string) {
  if (!listening) return
  // hands-free: ignore the person across the table (the SDK tags each frame)
  if (listening === 'open' && role === 'other') return
  // level meter from RMS of s16le samples
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  let sum = 0
  const n = Math.floor(pcm.byteLength / 2)
  for (let i = 0; i < n; i++) { const v = view.getInt16(i * 2, true); sum += v * v }
  const rms = Math.sqrt(sum / Math.max(1, n))
  void ui.setListenLevel(Math.min(4, Math.round(Math.log10(1 + rms) * 1.1)))
  let bin = ''
  for (let i = 0; i < pcm.length; i++) bin += String.fromCharCode(pcm[i]!)
  net.send({ t: 'audio.chunk', pcm: btoa(bin) })
}

async function gesture(g: Gesture) {
  if (import.meta.env.DEV) console.log('[wk] gesture', g, 'on', ui.screen, 'listening', listening)
  if (!accept(g)) return
  const s = ui.screen
  // the practice card at the end of the tour: every gesture is pretend and stays on the glasses
  if (s === 'tour' && ui.inPractice() && (g === 'tap' || g === 'up' || g === 'down' || g === 'hold')) {
    if (await ui.practiceGesture(g)) { await ui.transition('out'); if (pendingHome) await ui.showHome(pendingHome) }
    return
  }
  const talkable = s !== 'pair' && s !== 'boot' && s !== 'onboard' && s !== 'tour'
  if (g === 'hold' && talkable) { followUpSeq++; return void startListening('hold') }
  if (g === 'release') return void stopListening()
  if (listening === 'open') return void cancelListening() // any tap/swipe: never mind
  if (listening) return
  followUpSeq++ // a gesture means the user moved on; don't reopen the mic
  // privacy view: the first tap on a collapsed card only opens it
  if (s === 'card' && g === 'tap' && ui.isCollapsed()) return void ui.expand()
  if (s === 'card' && g === 'tap' && ui.cardJustArrived()) return void ui.showToast('tap again')
  if (s === 'card' && g === 'tap' && (await ui.nextCardPage())) return // read it all before acting
  // the answer view sits over whatever was underneath: a tap must never reach that card.
  // In voice mode it moves on to what changed, or back to where you were
  if (s === 'answer' && (g === 'tap' || g === 'double')) {
    if (ui.inVoice()) return void leaveVoice()
    return net.send({ t: 'gesture', g: 'double', screen: s })
  }
  if (s === 'answer' && (g === 'up' || g === 'down') && (await ui.pageAnswer(g === 'down' ? 1 : -1))) return
  if (s === 'pair') {
    if (g === 'down') net.send({ t: 'pair.demo' })
    if (g === 'double') await bridge.shutDownPageContainer(1)
    return
  }
  if (s === 'onboard') {
    if (g === 'up' || g === 'down') return void ui.movePick(g === 'down' ? 1 : -1)
    if (g === 'tap') {
      const id = await ui.choosePick()
      await ui.transition('in')
      await ui.showTour(0)
      net.send({ t: 'avatar.choose', id })
    }
    if (g === 'double') return void bridge.shutDownPageContainer(1)
    return
  }
  if (s === 'tour') {
    if (g === 'tap' && (await ui.nextTour())) {
      await ui.transition('out')
      if (pendingHome) await ui.showHome(pendingHome)
    }
    if (g === 'double') { await ui.transition('out'); if (pendingHome) await ui.showHome(pendingHome) }
    return
  }
  if (s === 'home') {
    if (g === 'double') return void bridge.shutDownPageContainer(1) // store rule: root double-tap exits
    if (g === 'up' || g === 'down') return void ui.moveHomeSelection(g === 'down' ? 1 : -1)
    if (g === 'tap' && ui.selectedSuggestion() === 'ask') return void ui.showToast('hold to talk')
    if (g === 'tap') return net.send({ t: 'gesture', g, screen: s, suggestionId: ui.selectedSuggestion() })
  }

  // the original email: swipes turn its pages (up from the first goes back), a tap returns to the card
  if (s === 'original') {
    if (g === 'up' || g === 'down') { if (!(await ui.pageOriginal(g === 'down' ? 1 : -1)) && g === 'up') await ui.backToCard(); return }
    if (g === 'tap' || g === 'double') return void ui.backToCard()
  }
  // swipe up past the first version of a card: the email it came from
  if (s === 'card' && g === 'up' && (ui.currentOption ?? 1) <= 1 && ui.currentCardId && !ui.cardCollapsed()) return openOriginal()

  net.send({ t: 'gesture', g, screen: s, cardId: ui.currentCardId ?? undefined, option: ui.currentOption })
}
function openOriginal() {
  if (!ui.currentCardId || (ui.screen !== 'card' && ui.screen !== 'original')) return void ui.showToast('open a card first')
  net.send({ t: 'original', cardId: ui.currentCardId })
}

// Events → intents via @maticsh/glasses (taps with no eventType, either
// envelope, ring vs temple). Audio is read raw: we need its speaker tag.
const GESTURE: Partial<Record<Intent['kind'], Gesture>> = {
  tap: 'tap', doubleTap: 'double', scrollTop: 'up', scrollBottom: 'down', longPress: 'hold', longPressRelease: 'release',
}
bridge.onEvenHubEvent(ev => {
  if (ev.audioEvent?.audioPcm) return onAudio(ev.audioEvent.audioPcm, ev.audioEvent.speakerRole)
  if (ev.menuItemClickEvent?.itemID) return void menuPick(ev.menuItemClickEvent.itemID)
  // Home's native list: a tap carries the row the box is on (0 is left out of the payload)
  if (ev.listEvent && ui.screen === 'home' && !ev.listEvent.eventType) {
    ui.setHomeSelection(ev.listEvent.currentSelectItemIndex ?? 0)
    return void gesture('tap')
  }
  const intent = toIntent(ev)
  const g = intent && GESTURE[intent.kind]
  if (g) void gesture(g)
  // foregroundEnter also fires when the OS menu closes: not a resume signal
})

// ---- phone screen: the only place audio can be unlocked -------------------------
phone = await mountPhone(document.querySelector<HTMLDivElement>('#app')!, {
  sound: player.sound,
  unlock: player.unlock,
  disable: player.disable,
  store,
  voiceOut: enabled => net.send({ t: 'voice.out', enabled }),
  guest: () => net.send({ t: 'pair.demo' }),
  signOut: () => net.send({ t: 'unpair' }),
})
phone.set(phoneState)

// ---- leaving voice mode ----------------------------------------------------------
let voiceReturn: ReturnType<typeof setTimeout> | undefined
/** The conversation hands the lens back: to the card that changed, Home, or the card you were on. */
async function leaveVoice() {
  clearTimeout(voiceReturn)
  if (listening) return // you started talking again: stay in the conversation
  const to = ui.exitVoice()
  if (to.card) return ui.showCard(to.card.card, to.card.pos)
  if (to.home) { if (pendingHome) return ui.showHome(pendingHome); return net.send({ t: 'gesture', g: 'double', screen: 'answer' }) }
  if (to.back) return net.send({ t: 'gesture', g: 'double', screen: 'answer' }) // the server re-shows the card you were on
}

// ---- the Menu button ------------------------------------------------------------
/** A pick from the glasses' Menu: talk, ask, skip, go home, or a request Wikshi handles like speech. */
async function menuPick(id: number) {
  const m = ui.MENU.find(x => x.id === id)
  const s = ui.screen
  if (!m || s === 'pair' || s === 'boot' || s === 'onboard' || s === 'tour') return
  followUpSeq++
  if (m.act === 'talk') return void startListening('open')
  if (m.act === 'unpair') return void net.send({ t: 'unpair' })
  if (m.act === 'original') return openOriginal()
  if (m.act === 'home') { if (ui.inVoice()) ui.exitVoice(); return net.send({ t: 'gesture', g: 'double', screen: 'card' }) }
  if (m.act.startsWith('say:')) {
    const text = m.act.slice(4)
    await ui.showThinking(text)
    return net.send({ t: 'voice.text', text })
  }
}
