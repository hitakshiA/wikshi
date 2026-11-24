import { waitForEvenAppBridge, type EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { createGlasses } from './glasses.ts'

// The app's one glasses connection: the real SDK bridge, wrapped by createGlasses
// (paced image sends, one write at a time, latest-wins per container).

export { W, H } from './glasses.ts'

export const bridge: EvenAppBridge = await waitForEvenAppBridge()

export const { showPage, setText, setImage, store } = createGlasses(bridge)
