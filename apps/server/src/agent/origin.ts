import { AsyncLocalStorage } from 'node:async_hooks'

// Where an action came from. A card made while the wearer is talking to Wikshi was asked for;
// anything else (new mail, a brief, a follow-up job) was prompted by content Wikshi read, which
// can carry instructions from strangers. Cards check this before sharing or writing to new people.
const live = new AsyncLocalStorage<{ live: true }>()
export const inConversation = <T>(fn: () => Promise<T>) => live.run({ live: true }, fn)
export const isLive = () => live.getStore()?.live === true
