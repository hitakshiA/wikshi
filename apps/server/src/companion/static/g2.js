// The landing page's G2: Even Realities' own G2 A model (the one Even's virtual
// try-on loads), simplified and meshopt-compressed for the web (/static/g2.glb,
// ~0.3 MB), with Wikshi's real lens UI rendered live inside the wearer's
// right lens. The camera sits just behind the frames, so the lens reads the
// way it does for the wearer. Below it, the prompt area shows what you say.
import * as THREE from 'three'
import { RoomEnvironment } from '/vendor/three/RoomEnvironment.js'
import { GLTFLoader } from '/vendor/three/loaders/GLTFLoader.js'
import { MeshoptDecoder } from '/vendor/three/libs/meshopt_decoder.module.js'

const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches
const $ = id => document.getElementById(id)
const sleep = ms => new Promise(r => setTimeout(r, ms))

// ---- the lens: 576 × 288, the same layout as the glasses ------------------------------------
const W = 576, H = 288
const lens = document.createElement('canvas')
lens.width = W * 2; lens.height = H * 2 // drawn at 2x for a crisp texture
const g = lens.getContext('2d')
const INK = [0, 0.42, 0.62, 0.82, 1] // the G2's brightness levels, as alpha
let onLensChange = () => {}
const avatarImg = {}
function avatar(state) {
  const key = state
  if (!avatarImg[key]) { const im = new Image(); im.src = `/lens/avatar.svg?s=${state}&t=dark&id=wikshi&size=64`; im.onload = () => draw(); avatarImg[key] = im }
  return avatarImg[key]
}
const FONT = '"Hanken Grotesk", system-ui, sans-serif'
function text(str, x, y, ink, size = 21) {
  g.font = `400 ${size}px ${FONT}`
  g.fillStyle = `rgba(78, 255, 110, ${INK[ink]})`
  g.shadowColor = `rgba(78, 255, 110, ${INK[ink] * 0.55})`; g.shadowBlur = 6
  g.fillText(str, x, y)
  g.shadowBlur = 0
}
function wrap(str, width, size = 21) {
  g.font = `400 ${size}px ${FONT}`
  const words = str.split(' '), lines = []; let cur = ''
  for (const w of words) { const t = cur ? cur + ' ' + w : w; if (g.measureText(t).width > width && cur) { lines.push(cur); cur = w } else cur = t }
  if (cur) lines.push(cur)
  return lines
}
const fitLine = (str, width, size = 21) => { g.font = `400 ${size}px ${FONT}`; if (g.measureText(str).width <= width) return str; let s = str; while (s.length && g.measureText(s + '…').width > width) s = s.slice(0, -1); return s + '…' }
const right = (str, xr, y, ink, size = 21) => { g.font = `400 ${size}px ${FONT}`; text(str, xr - g.measureText(str).width, y, ink, size) }

// what the lens shows right now
const view = { screen: 'home', status: '10:30  Design review', meta: '3', glance: 'Maya is waiting · reply', list: ['▶ 3 need you'],
  ask: '', draft: '', typed: 0, read: '', bar: 'tap open   |   swipe next   |   hold talk', av: 'idle', listen: '', level: 0, undo: 0, result: '' }

function draw() {
  g.setTransform(2, 0, 0, 2, 0, 0)
  g.clearRect(0, 0, W, H) // black = off = see-through
  const v = view
  text(fitLine(v.status, 420), 12, 22, 2)
  if (v.meta) right(v.meta, 524, 22, 1)
  const im = avatar(v.av); if (im.complete && im.naturalWidth) {
    // the lens art is already green with dark eyes (dark is see-through on the G2)
    g.save(); g.shadowColor = 'rgba(78,255,110,.5)'; g.shadowBlur = 6; g.drawImage(im, 538, 0, 34, 34); g.restore()
  }
  if (v.screen === 'home') {
    text(fitLine(v.glance, 540), 12, 62, 3)
    v.list.forEach((l, i) => text(l, 12, 104 + i * 28, i ? 2 : 4))
  } else if (v.screen === 'card' || v.screen === 'undo' || v.screen === 'result') {
    text(fitLine(v.ask, 548), 12, 62, 2)
    const lines = wrap(v.screen === 'result' ? v.result : v.draft.slice(0, v.typed) + (v.typed < v.draft.length ? '▌' : ''), 540).slice(0, 4)
    lines.forEach((l, i) => text(l, 12, 106 + i * 28, v.screen === 'result' ? 3 : 4))
    if (v.screen === 'undo') { const n = 26, f = Math.round(v.undo * n); text('━'.repeat(f) + '─'.repeat(n - f), 12, 236, 2) }
    else if (v.read) text(fitLine(v.read, 548), 12, 236, 1)
  } else if (v.screen === 'answer') {
    text(fitLine('you: ' + v.ask, 520), 12, 22, 1)
    wrap(v.draft.slice(0, v.typed), 540).slice(0, 5).forEach((l, i) => text(l, 12, 100 + i * 28, 4))
  }
  // the bottom line: action bar, or what it's hearing
  if (v.screen === 'listen') {
    text(fitLine(v.status, 420), 12, 22, 2)
    const bars = '▁▂▃▅▇'.slice(0, 1 + v.level) // a speaking meter
    text(bars, 12, 274, 4)
    text(fitLine(v.listen ? `"${v.listen}"` : 'listening… release to send', 470), 80, 274, 3)
  } else text(fitLine(v.bar, 552), 12, 274, 1)
  onLensChange()
}

// ---- the story: a real moment, start to finish ------------------------------------------------
const MOMENTS = [
  { say: "What came in overnight?", name: 'maya chen · harbor ventures', ask: 'Can I get the updated pricing deck before Thursday?',
    draft: "Hi Maya, here's the updated pricing deck ahead of Thursday's partner meeting. Happy to walk you through it.", read: '→ maya@harbor.vc · + Pricing deck v3', go: 'send', browse: '1/3', done: '✓ shared the deck and sent · checked in Gmail' },
  { say: "Find thirty minutes with Raj next week", name: 'raj patel · acme', ask: 'Raj wants 30 minutes next week, New York time.',
    draft: 'Hi Raj, how about Monday at 9:00 New York time? Invite on its way.', read: '→ raj@acme.com · hold Mon 9:00 NY / 19:30 here', go: 'send + invite', browse: '1/3', done: '✓ sent · invite on both calendars' },
  { say: "Mark Brightline as signed", name: 'sheet · pipeline', ask: 'Brightline (row 7)',
    draft: 'Stage: Pilot → Signed', read: '→ Pipeline › Q4', go: 'update sheet', browse: 'next', done: '✓ sheet updated · checked' },
  { say: "What's my next meeting?", answer: 'Pricing check-in with Maya in 10 minutes. You owe her the deck; it is attached to the invite.' },
]
let run = 0, idx = 0, autoplay = true
// every play has a run number; a newer one (a visitor's click) makes the older one stop at its next beat
class Stop extends Error {}
let current = 0
const beat = async ms => { await sleep(ms); if (current !== run) throw new Stop() }
const prompt = $('g2-prompt-text') ?? { textContent: '' }

async function typeInto(setter, str, speed) {
  if (reduced) return setter(str.length)
  for (let i = 0; i <= str.length; i += 3) { setter(i); draw(); await beat(speed) }
  setter(str.length); draw()
}
async function play(m) {
  current = ++run
  try { await scene(m) } catch (e) { if (!(e instanceof Stop)) throw e; return }
}
async function scene(m) {
  // 1. you hold and talk: the prompt area transcribes, the lens shows it's listening
  document.body.classList.add('g2-talking')
  Object.assign(view, { screen: 'listen', status: 'listening', listen: '', av: 'listen' }); draw()
  prompt.textContent = ''
  const words = m.say.split(' ')
  for (let i = 1; i <= words.length; i++) {
    const t = words.slice(0, i).join(' ')
    prompt.textContent = t; view.listen = t; view.level = 1 + (i % 4); draw()
    await beat(reduced ? 40 : 240)
  }
  document.body.classList.remove('g2-talking')
  view.level = 0; view.av = 'think'; view.status = 'thinking…'; draw()
  await beat(reduced ? 200 : 900)
  if (m.answer) {
    Object.assign(view, { screen: 'answer', ask: m.say, draft: m.answer, typed: 0, bar: 'tap home   |   hold ask', av: 'idle', meta: '' })
    await typeInto(n => view.typed = n, m.answer, 24)
    await beat(reduced ? 1500 : 4200)
  } else {
    // 2. the prepared card, typed in
    Object.assign(view, { screen: 'card', status: m.name, meta: '1/3', ask: m.ask, draft: m.draft, typed: 0, read: m.read, bar: `tap ${m.go}   |   swipe ${m.browse}   |   hold edit`, av: 'needs' })
    await typeInto(n => view.typed = n, m.draft, 20)
    await beat(reduced ? 1200 : 3000)
    // 3. one tap, a short undo window, verified
    view.screen = 'undo'; view.bar = 'tap undo   |   hold change'; view.av = 'think'
    for (let t = 1; t >= 0; t -= reduced ? 1 : 0.08) { view.undo = Math.max(0, t); draw(); await beat(90) }
    Object.assign(view, { screen: 'result', result: m.done, bar: ' ', av: 'done' }); draw()
    await beat(reduced ? 1500 : 2600)
  }
  Object.assign(view, { screen: 'home', status: '10:30  Design review', meta: '2', glance: 'Raj is waiting · reply', av: 'idle', bar: 'tap open   |   swipe next   |   hold talk' }); draw()
  prompt.textContent = 'Hold to talk, or pick one below'
}
document.querySelectorAll('[data-say]').forEach(b => b.addEventListener('click', () => { autoplay = false; const m = MOMENTS[Number(b.dataset.say)]; if (m) play(m) }))
const stage = $('g2-stage')
async function loop() {
  await sleep(1600)
  for (;;) {
    if (autoplay && !document.hidden && visible) await play(MOMENTS[idx++ % MOMENTS.length])
    if (!autoplay) return // a visitor took over: the moments are theirs to pick
    await sleep(1800)
  }
}

// ---- the G2 in three.js ---------------------------------------------------------------------
let visible = true
const canvas = $('g2-canvas')
function start3d() {
  let renderer
  try { renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true }) } catch { return false }
  renderer.setPixelRatio(Math.min(2, devicePixelRatio))
  renderer.toneMapping = THREE.ACESFilmicToneMapping
  renderer.outputColorSpace = THREE.SRGBColorSpace
  const scene = new THREE.Scene()
  const pmrem = new THREE.PMREMGenerator(renderer)
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture
  const camera = new THREE.PerspectiveCamera(30, 1, 1, 2000)

  // the frame is Even's model, scaled to millimetres; the lens UI sits in the wearer's right lens
  const SPAN = 150 // model width in mm, temples included
  const LX = -0.19 * SPAN, LY = 0 // wearer's right lens = viewer's left, as in the film
  const glasses = new THREE.Group()
  glasses.visible = false
  canvas.style.opacity = '0'; canvas.style.transition = 'opacity .6s ease'
  // the display: a 2:1 waveguide area in the wearer's right lens (the camera is behind, so it reads normally),
  // and the image it forms: a virtual screen floating a little ahead of the wearer, big enough to read
  const tex = new THREE.CanvasTexture(lens)
  tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = 8
  const dark = matchMedia('(prefers-color-scheme: dark)')
  // on a dark page the light adds, like the real waveguide; on a light page it prints as deep green ink
  const inkMat = () => new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, toneMapped: false })
  const hudMat = inkMat(), screenMat = inkMat()
  const paint = () => {
    for (const m of [hudMat, screenMat]) {
      m.blending = dark.matches ? THREE.AdditiveBlending : THREE.NormalBlending
      m.color.set(dark.matches ? 0xffffff : 0x14532a); m.needsUpdate = true
    }
    dirty = true
  }
  // a product shot from the front: the lens UI faces you, and the screen the wearer sees floats beside the frame
  const hud = new THREE.Mesh(new THREE.PlaneGeometry(40, 20), hudMat)
  hud.position.set(LX, LY, 2.5); hud.renderOrder = 3
  glasses.add(hud)
  const SW = 120
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(SW, SW / 2), screenMat)
  screen.renderOrder = 4
  glasses.add(screen)
  onLensChange = () => { tex.needsUpdate = true; dirty = true }

  // a soft contact shadow, so the frame sits on something instead of floating in a box
  const sh = document.createElement('canvas'); sh.width = sh.height = 256
  const sg = sh.getContext('2d'), grad = sg.createRadialGradient(128, 128, 0, 128, 128, 128)
  grad.addColorStop(0, 'rgba(0,0,0,0.55)'); grad.addColorStop(0.55, 'rgba(0,0,0,0.18)'); grad.addColorStop(1, 'rgba(0,0,0,0)')
  sg.fillStyle = grad; sg.fillRect(0, 0, 256, 256)
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(sh), transparent: true, depthWrite: false, toneMapped: false }))
  shadow.rotation.x = -Math.PI / 2; shadow.scale.set(170, 190, 1); shadow.position.set(0, -30, -62)
  shadow.visible = false
  scene.add(shadow)

  scene.add(glasses)
  const key = new THREE.DirectionalLight(0xffffff, 1.6); key.position.set(120, 160, 140); scene.add(key)
  const rim = new THREE.DirectionalLight(0xbfffd0, 0.9); rim.position.set(-140, 60, -120); scene.add(rim)

  // camera: a three-quarter front view, a little above. The whole frame, temples included, and the
  // floating screen always fit; the page fades the render out around them.
  const dir = new THREE.Vector3(0.62, 0.26, 1).normalize()
  // the screen hangs just above the frame, turned to face the viewer: what the wearer sees
  screen.position.set(4, 64, -24); screen.rotation.y = Math.atan2(dir.x, dir.z) * 0.9; screen.rotation.x = -0.12
  // fit to the real silhouette (a sample of every mesh's vertices), not the loose bounding box
  const pts = [], look = new THREE.Vector3()
  const measure = () => {
    pts.length = 0
    glasses.updateMatrixWorld(true)
    glasses.traverse(o => {
      const a = o.geometry?.attributes?.position; if (!a) return
      const step = Math.max(1, Math.floor(a.count / 60))
      for (let i = 0; i < a.count; i += step) pts.push(new THREE.Vector3().fromBufferAttribute(a, i).applyMatrix4(o.matrixWorld))
    })
    new THREE.Box3().setFromObject(glasses).getCenter(look)
  }
  let dist = 300, fit = 0.62
  const fitCamera = () => {
    // the shortest distance at which every corner lands inside the unfaded part of the render
    if (!pts.length) return
    let lo = 60, hi = 2000
    for (let i = 0; i < 24; i++) {
      const d = (lo + hi) / 2
      camera.position.copy(look).addScaledVector(dir, d); camera.lookAt(look); camera.updateMatrixWorld()
      const inside = pts.every(p => { const v = p.clone().project(camera); return Math.abs(v.x) <= fit && Math.abs(v.y) <= fit })
      if (inside) hi = d; else lo = d
    }
    dist = hi
  }
  let px = 0, py = 0, tx = 0, ty = 0, dirty = true
  addEventListener('pointermove', e => { tx = (e.clientX / innerWidth - 0.5); ty = (e.clientY / innerHeight - 0.5) }, { passive: true })
  const resize = () => {
    const r = canvas.getBoundingClientRect()
    renderer.setSize(r.width, r.height, false)
    camera.aspect = r.width / Math.max(1, r.height)
    // the canvas is 144% × 128% of the stage, so the stage itself is the middle ~70% of it.
    // Desktop keeps everything inside; a narrow phone may let the temples run into the fade.
    fit = r.width < 520 ? 0.8 : 0.78
    camera.updateProjectionMatrix(); fitCamera(); dirty = true
  }
  new ResizeObserver(resize).observe(canvas); resize()
  new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).load('/static/g2.glb', gltf => {
    const m = gltf.scene
    m.traverse(o => {
      if (!o.isMesh) return
      if (!o.geometry.attributes.normal) o.geometry.computeVertexNormals() // normals were dropped to keep the file small
      const mt = o.material; if (!mt) return
      mt.envMapIntensity = 1.25
      if (mt.transparent) { o.renderOrder = 2; mt.depthWrite = false }
    })
    const box = new THREE.Box3().setFromObject(m), size = box.getSize(new THREE.Vector3()), c = box.getCenter(new THREE.Vector3())
    const k = SPAN / size.x
    m.scale.setScalar(k)
    m.position.set(-c.x * k, -c.y * k, -box.max.z * k) // the front of the frame on z = 0
    glasses.add(m)
    shadow.position.y = (box.min.y - c.y) * k - 2; shadow.visible = true
    glasses.visible = true
    measure(); resize()
    canvas.style.opacity = '1'
  }, undefined, () => { document.body.classList.add('g2-flat'); $('g2-flat')?.appendChild(lens) })
  dark.addEventListener?.('change', paint); paint()
  new IntersectionObserver(([e]) => { visible = e.isIntersecting }).observe(canvas)
  const t0 = performance.now()
  const orbit = new THREE.Vector3()
  const frame = now => {
    requestAnimationFrame(frame)
    if (!visible || document.hidden) return
    const t = (now - t0) / 1000
    if (!reduced) { px += (tx - px) * 0.05; py += (ty - py) * 0.05 }
    // a slow drift and the pointer turn the view a few degrees around the glasses
    const yaw = reduced ? 0 : Math.sin(t * 0.3) * 0.05 + px * 0.12
    const pitch = reduced ? 0 : -py * 0.08
    orbit.copy(dir).applyAxisAngle(new THREE.Vector3(0, 1, 0), yaw)
    orbit.y += pitch; orbit.normalize()
    camera.position.copy(look).addScaledVector(orbit, dist * 1.03)
    camera.lookAt(look)
    if (!reduced) glasses.position.y = Math.sin(t * 0.9) * 0.8 // the faintest float
    renderer.render(scene, camera)
    dirty = false
  }
  requestAnimationFrame(frame)
  return true
}

const ok = canvas && start3d()
if (!ok) { document.body.classList.add('g2-flat'); $('g2-flat')?.appendChild(lens) } // no WebGL: the lens alone, still live
document.fonts?.ready.then(() => draw())
draw()
loop()
