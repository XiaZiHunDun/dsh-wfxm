import type { ReminderStore, WatchSubscription } from './store.js'

export interface WatchPortView {
  id: string
  name: string
  url: string
  intervalMinutes: number
  lastCheckedAt: string | null
  lastChangedAt: string | null
  lastError: string | null
}

export interface WatchPortLike {
  upsert(input: {
    name: string
    url: string
    intervalMinutes: number
    threadId: string
  }): { item: WatchPortView; updated: boolean }
  list(limit?: number): WatchPortView[]
  remove(name: string): boolean
}

function toView(item: WatchSubscription): WatchPortView {
  return {
    id: item.id,
    name: item.name,
    url: item.url,
    intervalMinutes: item.intervalMinutes,
    lastCheckedAt: item.lastCheckedAt,
    lastChangedAt: item.lastChangedAt,
    lastError: item.lastError,
  }
}

/** J8 foreground port: manages local subscriptions only; fetching happens in patrol. */
export function createWatchPort(store: ReminderStore): WatchPortLike {
  return {
    upsert(input) {
      const result = store.watch.upsert({
        name: input.name,
        url: input.url,
        intervalMinutes: input.intervalMinutes,
        threadId: input.threadId,
      })
      return { item: toView(result.item), updated: result.updated }
    },
    list(limit = 50) {
      return store.watch.list(limit).map(toView)
    },
    remove(name) {
      return store.watch.remove(name)
    },
  }
}
