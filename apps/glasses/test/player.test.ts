// src/player.ts with AgentPlayer stubbed (no AudioContext in Node): what reaches queue().
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AgentPlayer } from '@deepgram/agents'

const queued: Uint8Array[] = []
AgentPlayer.prototype.queue = function (buf: ArrayBuffer) { queued.push(new Uint8Array(buf)) }
AgentPlayer.prototype.unmute = () => {}
AgentPlayer.prototype.mute = () => {}
AgentPlayer.prototype.interrupt = () => {}
const player = await import('../src/player.ts')

const b64 = (...bytes: number[]) => btoa(String.fromCharCode(...bytes))

test('enqueue carries the odd byte of a chunk into the next one', () => {
  player.unlock()
  queued.length = 0
  player.enqueue(b64(1, 2, 3)) // 3 bytes: one sample, byte 3 carried
  player.enqueue(b64(4, 5, 6)) // 3 + carry = 4 bytes: two samples
  player.enqueue(b64(7)) // carry 7 alone: nothing to queue yet
  player.enqueue(b64(8)) // 7 + 8: one sample
  assert.deepEqual(queued.map(q => [...q]), [[1, 2], [3, 4, 5, 6], [7, 8]])
  for (const q of queued) assert.equal(q.byteLength % 2, 0)
})

test('stop drops the carried byte; nothing is queued while sound is off', () => {
  player.unlock()
  queued.length = 0
  player.enqueue(b64(1, 2, 3))
  player.stop()
  player.enqueue(b64(4, 5))
  assert.deepEqual(queued.map(q => [...q]), [[1, 2], [4, 5]])
  player.disable()
  player.enqueue(b64(6, 7))
  assert.equal(queued.length, 2)
})
