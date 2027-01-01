import { describe, expect, it } from 'vitest'
import { QrStore } from './qr'

describe('QrStore', () => {
  it('holds a QR snapshot with an expiry and clears it on demand', () => {
    const now = 1_000_000
    const store = new QrStore({ ttlMs: 60_000, now: () => now })
    expect(store.snapshot()).toBeNull()

    const snapshot = store.set('2@qr-string,abc')
    expect(snapshot).toEqual({
      value: '2@qr-string,abc',
      expiresAt: new Date(1_060_000).toISOString(),
    })
    expect(store.has()).toBe(true)

    store.clear()
    expect(store.snapshot()).toBeNull()
    expect(store.has()).toBe(false)
  })

  it('expires the QR after its TTL without persisting anything', () => {
    let now = 0
    const store = new QrStore({ ttlMs: 20_000, now: () => now })
    store.set('2@short-lived')
    now = 19_999
    expect(store.snapshot()?.value).toBe('2@short-lived')
    now = 20_000
    expect(store.snapshot()).toBeNull()
    expect(store.has()).toBe(false)
  })

  it('replaces the previous QR when a new one arrives', () => {
    let now = 0
    const store = new QrStore({ ttlMs: 20_000, now: () => now })
    store.set('first')
    now = 5_000
    const second = store.set('second', 10_000)
    expect(second.value).toBe('second')
    expect(second.expiresAt).toBe(new Date(15_000).toISOString())
    expect(store.snapshot()?.value).toBe('second')
  })
})
