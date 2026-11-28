import type { ClientMsg, ServerMsg } from '@wikshi/shared'
import { store } from './bridge.ts'

// One WebSocket to the server with heartbeats and backoff reconnect. The
// glasses never talk to Google/Notion directly; they only render ServerMsgs.

const SERVER = (import.meta.env.VITE_WIKSHI_WS as string | undefined) ?? 'ws://localhost:8790/ws'
const VERSION = '0.1.0'

type Listener = (m: ServerMsg) => void
type StatusListener = (online: boolean) => void

export function connect(onMsg: Listener, onStatus: StatusListener) {
  let ws: WebSocket | null = null
  let backoff = 500
  let ping: ReturnType<typeof setInterval> | undefined
  let lastRx = Date.now()
  let reopening = false
  // A socket can go half-dead (server restart, BLE/network handoff) without a
  // close event. The server answers every ping; silence for 45 s means reconnect.
  setInterval(() => {
    if (ws && Date.now() - lastRx > 45_000 && !reopening) {
      reopening = true
      try { ws.onclose = null; ws.close() } catch {}
      onStatus(false)
      void open().finally(() => { reopening = false })
    }
  }, 10_000)

  async function open() {
    let nonce = await store.get('wk.nonce')
    if (!nonce) { nonce = crypto.randomUUID(); await store.set('wk.nonce', nonce) }
    const deviceToken = (await store.get('wk.token')) || undefined
    ws = new WebSocket(SERVER)
    ws.onopen = () => {
      backoff = 500
      lastRx = Date.now()
      onStatus(true)
      send({ t: 'hello', deviceToken, deviceNonce: nonce!, app: 'glasses', version: VERSION })
      clearInterval(ping)
      ping = setInterval(() => send({ t: 'ping' }), 20_000)
    }
    ws.onmessage = async ev => {
      lastRx = Date.now()
      const m = JSON.parse(String(ev.data)) as ServerMsg
      if (m.t === 'pong') return
      if (m.t === 'paired') await store.set('wk.token', m.deviceToken)
      if (m.t === 'unpaired') await store.set('wk.token', '')
      onMsg(m)
    }
    ws.onclose = () => {
      clearInterval(ping)
      onStatus(false)
      setTimeout(open, backoff)
      backoff = Math.min(backoff * 2, 15_000)
    }
    ws.onerror = () => ws?.close()
  }

  function send(m: ClientMsg) {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m))
  }

  void open()
  return {
    send,
    /** Force a fresh connection (e.g. after the app returns to the foreground on Android). */
    reconnect: () => ws?.close(),
  }
}
