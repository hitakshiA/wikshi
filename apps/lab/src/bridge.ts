import {
  waitForEvenAppBridge,
  type EvenAppBridge,
  CreateStartUpPageContainer,
  RebuildPageContainer,
  TextContainerUpgrade,
  ImageRawDataUpdate,
} from '@evenrealities/even_hub_sdk'

export const W = 576
export const H = 288

export const bridge: EvenAppBridge = await waitForEvenAppBridge()

// Every bridge call goes through one serial queue: concurrent calls can
// drop the BLE link on hardware.
let chain: Promise<unknown> = Promise.resolve()
export function serial<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.then(fn, fn)
  chain = next.catch(() => undefined)
  return next
}

export const log = (...args: unknown[]) => console.log('[lab]', ...args)

export async function timed<T>(_label: string, fn: () => Promise<T>): Promise<[T, number]> {
  const t0 = performance.now()
  const out = await fn()
  const ms = performance.now() - t0
  return [out, ms]
}

let created = false
export async function showPage(page: {
  textObject?: any[]
  imageObject?: any[]
  listObject?: any[]
}) {
  const total =
    (page.textObject?.length ?? 0) + (page.imageObject?.length ?? 0) + (page.listObject?.length ?? 0)
  if (!created) {
    created = true
    const [res, ms] = await timed('create', () =>
      serial(() =>
        bridge.createStartUpPageContainer(new CreateStartUpPageContainer({ containerTotalNum: total, ...page })),
      ),
    )
    log(`createStartUpPageContainer -> ${res} in ${ms.toFixed(0)}ms`)
    // After a WebView reload the host already has a page: create returns
    // 1 (invalid), so fall through to rebuild.
    if (res === 0) return res
  }
  const [res, ms] = await timed('rebuild', () =>
    serial(() => bridge.rebuildPageContainer(new RebuildPageContainer({ containerTotalNum: total, ...page }))),
  )
  log(`rebuildPageContainer -> ${res} in ${ms.toFixed(0)}ms`)
  return res
}

export function setText(containerID: number, containerName: string, content: string, textColor?: number) {
  return serial(() =>
    bridge.textContainerUpgrade(
      new TextContainerUpgrade({ containerID, containerName, content, ...(textColor === undefined ? {} : { textColor }) }),
    ),
  )
}

export function setImage(containerID: number, containerName: string, imageData: Uint8Array) {
  return serial(() => bridge.updateImageRawData(new ImageRawDataUpdate({ containerID, containerName, imageData })))
}
