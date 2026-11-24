// Validates every bundled avatar definition with open-bot-avatar's validator.
import { validateAvatar } from 'open-bot-avatar'
import { GALLERY } from '@wikshi/shared'
let bad = 0
for (const d of GALLERY) {
  const r = validateAvatar(d)
  if (!r.ok) { bad++; console.log('INVALID', d.id, r.errors) }
}
console.log(`${GALLERY.length - bad}/${GALLERY.length} valid`)
