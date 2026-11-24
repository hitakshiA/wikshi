// Writes raw open-bot-avatar SVG frames for inspection.
import { writeFileSync } from 'node:fs'
import { renderAvatarSvg, type AvatarDefinition } from 'open-bot-avatar'
import { GALLERY } from '@wikshi/shared'
const out = process.argv[2]!
const pick = (id: string) => GALLERY.find(g => g.id === id) as AvatarDefinition
for (const [id, state, mood] of [['wikshi', 'idle', 'neutral'], ['cat', 'idle', 'neutral'], ['ghost', 'thinking', 'neutral'], ['rocket', 'idle', 'happy']] as const) {
  writeFileSync(`${out}/${id}-${state}.svg`, renderAvatarSvg(pick(id), { color: '#5c5c5c', eyeColor: '#ffffff', size: 144, state, mood, time: 1.3, depth: 4 }))
}
