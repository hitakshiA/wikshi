// The glasses write path (src/glasses.ts) against @maticsh/testing's FakeBridge.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TextContainerProperty, ImageContainerProperty, type ImageRawDataUpdate, type TextContainerUpgrade } from '@evenrealities/even_hub_sdk'
import { FakeBridge } from '@maticsh/testing'
import { createGlasses, IMAGE_GAP_MS, WRITE_WAIT_MS } from '../src/glasses.ts'

const page = () => ({
  textObject: [new TextContainerProperty({
    xPosition: 0, yPosition: 0, width: 576, height: 100, containerID: 1, containerName: 'body', content: 'hello', isEventCapture: 1,
  })],
  imageObject: ['a', 'b', 'c'].map((name, i) => new ImageContainerProperty({
    xPosition: 10 + i * 100, yPosition: 150, width: 64, height: 64, containerID: 9 + i, containerName: name,
  })),
})
const img = () => new Uint8Array(64 * 64 / 2)
const calls = (b: FakeBridge, method: string) => b.calls.filter(c => c.method === method)

test('image sends are spaced >= 110 ms even when queued back to back', async () => {
  const b = new FakeBridge()
  const at: number[] = []
  const send = b.updateImageRawData.bind(b)
  b.updateImageRawData = (d: ImageRawDataUpdate) => { at.push(Date.now()); return send(d) }
  const g = createGlasses(b)
  await g.showPage(page())
  await Promise.all([g.setImage(9, 'a', img()), g.setImage(10, 'b', img()), g.setImage(11, 'c', img())])
  assert.equal(at.length, 3)
  // -1: Date.now() rounds to whole ms, so a full 110 ms wait can read as 109
  for (let i = 1; i < at.length; i++) assert.ok(at[i]! - at[i - 1]! >= IMAGE_GAP_MS - 1, `gap ${at[i]! - at[i - 1]!} ms`)
  assert.equal(b.images.size, 3)
  b.assertNoViolations()
})

test('a burst of setText to one container collapses, latest wins; unchanged text is not re-sent', async () => {
  const b = new FakeBridge()
  const g = createGlasses(b)
  await g.showPage(page())
  await g.setText(1, 'body', 'hello') // same as the page was built with
  assert.equal(calls(b, 'textContainerUpgrade').length, 0)
  await Promise.all(['one', 'two', 'three', 'four'].map(t => g.setText(1, 'body', t)))
  const ups = calls(b, 'textContainerUpgrade')
  assert.equal(ups.length, 1)
  assert.equal((ups[0]!.arg as TextContainerUpgrade).content, 'four')
  assert.equal(b.text('body'), 'four')
  await g.setText(1, 'body', 'four')
  assert.equal(calls(b, 'textContainerUpgrade').length, 1)
  b.assertNoViolations()
})

test('setImage with the identical Uint8Array object is skipped', async () => {
  const b = new FakeBridge()
  const g = createGlasses(b)
  await g.showPage(page())
  const frame = img()
  await g.setImage(9, 'a', frame)
  await g.setImage(9, 'a', frame)
  assert.equal(calls(b, 'updateImageRawData').length, 1)
  await g.setImage(9, 'a', img()) // equal bytes, new object: sent
  assert.equal(calls(b, 'updateImageRawData').length, 2)
  await g.showPage(page()) // a new page forgets what was on the old one
  await g.setImage(9, 'a', frame)
  assert.equal(calls(b, 'updateImageRawData').length, 3)
  b.assertNoViolations()
})

test('showPage falls back to a rebuild when the startup page is refused', async () => {
  // pageFromBefore: the glasses still hold a page from before a WebView reload, so create is refused
  const b = new FakeBridge({ pageFromBefore: true })
  const g = createGlasses(b)
  await g.showPage(page())
  assert.deepEqual(b.calls.map(c => c.method), ['createStartUpPageContainer', 'rebuildPageContainer'])
  assert.equal(b.text('body'), 'hello')
  await g.setText(1, 'body', 'after')
  assert.equal(b.text('body'), 'after')
  await g.showPage(page()) // once up, later pages rebuild directly
  assert.equal(calls(b, 'createStartUpPageContainer').length, 1)
  b.assertNoViolations()
})

test('a text write resolves promptly while an animation keeps the queue busy (no queue-wide flush)', async () => {
  const b = new FakeBridge()
  const g = createGlasses(b)
  await g.showPage(page())
  let animating = true
  const frames = (async () => { while (animating) await g.setImage(9, 'a', img()) })() // a new frame every turn, forever
  await new Promise(r => setTimeout(r, 300))
  const t0 = Date.now()
  await g.setText(1, 'body', 'card is up')
  const took = Date.now() - t0
  animating = false
  await frames
  assert.equal(b.text('body'), 'card is up')
  assert.ok(took < WRITE_WAIT_MS / 2, `setText took ${took} ms behind the animation`)
})

test('setting the text a page was built with resolves at once', async () => {
  const g = createGlasses(new FakeBridge())
  await g.showPage(page())
  const t0 = Date.now()
  await g.setText(1, 'body', 'hello')
  assert.ok(Date.now() - t0 < 50)
})
