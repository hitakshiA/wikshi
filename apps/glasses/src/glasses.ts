import { MenuContainerProperty,
  CreateStartUpPageContainer,
  RebuildPageContainer,
  type TextContainerProperty,
  type ImageContainerProperty,
  type ListContainerProperty,
} from '@evenrealities/even_hub_sdk'
import { createRenderer, createWriteQueue, type GlassesBridge } from '@maticsh/glasses'

// All glasses writes go through @maticsh/glasses: one write at a time with a
// timeout (overlapping writes drop the BLE link), latest-wins per container
// (a burst of streamed text collapses into one write), unchanged text skipped,
// text before images. Built from any bridge-like object so tests can pass a
// FakeBridge; bridge.ts wires it to the real SDK bridge.

export const W = 576
export const H = 288

/** Minimum gap between two image sends at the bridge. */
export const IMAGE_GAP_MS = 110

/** Longest a caller waits for its write before moving on (a superseded or skipped write never reaches the bridge). */
export const WRITE_WAIT_MS = 1500

export function createGlasses(b: GlassesBridge) {
  // Per-container completion. The renderer coalesces writes (latest wins) and
  // its flush() waits for the whole queue to go idle, which never happens while
  // the avatar animates; so each caller waits only for its own container: once
  // the bridge finishes a write for it, every request made before that write
  // started is on the glasses (or superseded by something newer that is).
  const requested = new Map<string, number>()
  const landed = new Map<string, number>()
  const waiters = new Map<string, { seq: number; done: () => void }[]>()
  const ask = (name: string) => { const n = (requested.get(name) ?? 0) + 1; requested.set(name, n); return n }
  const land = (name: string, seq: number) => {
    if ((landed.get(name) ?? 0) < seq) landed.set(name, seq)
    const ws = waiters.get(name) ?? []
    waiters.set(name, ws.filter(w => (w.seq <= seq ? (w.done(), false) : true)))
  }
  const until = (name: string, seq: number) => {
    if ((landed.get(name) ?? 0) >= seq) return Promise.resolve()
    return new Promise<void>(done => {
      const list = waiters.get(name) ?? []
      list.push({ seq, done })
      waiters.set(name, list)
      setTimeout(done, WRITE_WAIT_MS)
    })
  }
  /** Wraps a bridge write so it marks its container landed (even on failure: the caller must not hang). */
  const tracked = <C extends { containerName?: string }, R>(write: (c: C) => Promise<R>) => async (c: C) => {
    const name = c.containerName ?? ''
    const seq = requested.get(name) ?? 0 // the renderer always sends the newest content
    try { return await write(c) } finally { land(name, seq) }
  }

  /**
   * The SDK paces image sends: one arriving within 100 ms of the previous is held
   * until the NEXT image send, which never comes in a one-at-a-time queue. Space
   * them >= 110 ms at the bridge so every queue built on it is safe.
   */
  let lastImageAt = 0
  const paced: GlassesBridge = {
    createStartUpPageContainer: c => b.createStartUpPageContainer(c),
    rebuildPageContainer: c => b.rebuildPageContainer(c),
    textContainerUpgrade: tracked(c => b.textContainerUpgrade(c)),
    shutDownPageContainer: c => b.shutDownPageContainer(c),
    setLocalStorage: (k, v) => b.setLocalStorage(k, v),
    getLocalStorage: k => b.getLocalStorage(k),
    onEvenHubEvent: cb => b.onEvenHubEvent(cb),
    onDeviceStatusChanged: cb => b.onDeviceStatusChanged(cb),
    audioControl: (...a) => b.audioControl(...a),
    imuControl: (...a) => b.imuControl(...a),
    updateImageRawData: tracked(async data => {
      const wait = IMAGE_GAP_MS - (Date.now() - lastImageAt)
      if (wait > 0) await new Promise(r => setTimeout(r, wait))
      lastImageAt = Date.now()
      return b.updateImageRawData(data)
    }),
  }

  const renderer = createRenderer(paced, {
    queue: createWriteQueue({ timeoutMs: 4000 }),
    onError: e => console.warn('glasses write', e.op, 'name' in e ? e.name : '', String(e.error)),
  })

  const lastImage = new Map<string, Uint8Array>()

  /** Shows a page built from raw SDK containers (we need zOrderIndex, which page specs don't carry). */
  async function showPage(page: { textObject?: TextContainerProperty[]; imageObject?: ImageContainerProperty[]; listObject?: ListContainerProperty[]; menuObject?: MenuContainerProperty }) {
    const all = [...(page.textObject ?? []), ...(page.imageObject ?? [])]
    // a native list (boxed selection the glasses draw themselves) is sent with the page; it's never updated in place
    const containerTotalNum = all.length + (page.listObject?.length ?? 0)
    const refs = Object.fromEntries(all.map(c => [c.containerName!, { containerID: c.containerID!, containerName: c.containerName! }]))
    const kinds = Object.fromEntries([
      ...(page.textObject ?? []).map(c => [c.containerName!, 'text'] as const),
      ...(page.imageObject ?? []).map(c => [c.containerName!, 'image'] as const),
    ])
    const boxes = Object.fromEntries(all.map(c => [c.containerName!, { x: c.xPosition!, y: c.yPosition!, width: c.width!, height: c.height! }]))
    lastImage.clear()
    shown.clear()
    for (const t of page.textObject ?? []) shown.set(t.containerName!, { c: t.content || ' ', ink: t.textColor })
    // a new page drops whatever was pending: nobody waits on it
    for (const [name, seq] of requested) land(name, seq)
    await renderer.mount({
      create: new CreateStartUpPageContainer({ containerTotalNum, ...page }),
      rebuild: new RebuildPageContainer({ containerTotalNum, ...page }),
      refs, kinds, boxes,
    })
  }

  const shown = new Map<string, { c: string; ink?: number }>() // last text requested per container
  /** Flicker-free text update. Resolves once this container shows it (or something newer). */
  function setText(_id: number, name: string, content: string, ink?: number) {
    const c = content || ' '
    const prev = shown.get(name)
    // no ink means "keep the current one", as in the renderer
    const same = prev && prev.c === c && (ink === undefined || ink === prev.ink)
    if (same && (landed.get(name) ?? 0) >= (requested.get(name) ?? 0)) return Promise.resolve(true)
    shown.set(name, { c, ink: ink ?? prev?.ink })
    const seq = ask(name)
    renderer.text(name, c, ink)
    return until(name, seq).then(() => true)
  }

  /** Image update; frames come from a cache, so the same frame is the same object and is skipped. */
  function setImage(_id: number, name: string, data: Uint8Array) {
    if (lastImage.get(name) === data) return Promise.resolve('success')
    lastImage.set(name, data)
    const seq = ask(name)
    renderer.image(name, data)
    return until(name, seq).then(() => 'success')
  }

  // dev: ?slot=2 keeps a separate pairing, so several simulators can run side by side
  const slot = import.meta.env?.DEV && typeof location !== 'undefined' ? new URLSearchParams(location.search).get('slot') : null
  const key = (k: string) => (slot ? `${k}#${slot}` : k)
  const store = {
    get: async (k0: string) => {
      const k = key(k0)
      try { return (await b.getLocalStorage(k)) || localStorage.getItem(k) || '' } catch { return localStorage.getItem(k) ?? '' }
    },
    set: async (k0: string, v: string) => {
      const k = key(k0)
      try { localStorage.setItem(k, v) } catch {}
      try { await b.setLocalStorage(k, v) } catch {}
    },
  }

  return { showPage, setText, setImage, store }
}
