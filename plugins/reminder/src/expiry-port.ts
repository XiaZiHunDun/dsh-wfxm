import type { ExpiryItem, ExpiryKind, ExpiryRepeat, ReminderStore } from './store.js'

export interface ExpiryPortView {
  id: string
  name: string
  kind: ExpiryKind
  dueDate: string
  repeat: ExpiryRepeat
  leadDays: number
  status: ExpiryItem['status']
  lastDoneAt: string | null
}

export interface ExpiryPortLike {
  upsert(input: {
    name: string
    dueDate: string
    repeat: ExpiryRepeat
    leadDays: number
    kind: ExpiryKind
    threadId: string
  }): { item: ExpiryPortView; updated: boolean }
  list(limit?: number): ExpiryPortView[]
  complete(name: string): ExpiryPortView | null
  remove(name: string): boolean
}

function toView(item: ExpiryItem): ExpiryPortView {
  return {
    id: item.id,
    name: item.name,
    kind: item.kind,
    dueDate: item.dueDate,
    repeat: item.repeat,
    leadDays: item.leadDays,
    status: item.status,
    lastDoneAt: item.lastDoneAt,
  }
}

/** J11 foreground port: writes only `expiry_items`, no external action. */
export function createExpiryPort(store: ReminderStore): ExpiryPortLike {
  return {
    upsert(input) {
      const result = store.expiry.upsert({
        name: input.name,
        dueDate: input.dueDate,
        repeat: input.repeat,
        leadDays: input.leadDays,
        kind: input.kind,
        threadId: input.threadId,
      })
      return { item: toView(result.item), updated: result.updated }
    },
    list(limit = 50) {
      return store.expiry.list(limit).map(toView)
    },
    complete(name) {
      const item = store.expiry.complete(name)
      return item === null ? null : toView(item)
    },
    remove(name) {
      return store.expiry.remove(name)
    },
  }
}
