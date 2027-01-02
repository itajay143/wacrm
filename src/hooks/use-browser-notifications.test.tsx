// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { act, renderHookWithIntl, waitFor } from '@/test/dom'
import { createSupabaseMock, type QueryCall } from '@/test/supabase-mock'
import {
  BROWSER_NOTIFY_STORAGE_KEY,
  writeBrowserNotifyPref,
} from '@/lib/notifications/browser-notify'
import { useBrowserNotifications } from './use-browser-notifications'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  push: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
}))

class FakeNotification {
  static permission: NotificationPermission = 'granted'
  static instances: FakeNotification[] = []
  title: string
  options: NotificationOptions
  onclick: (() => void) | null = null
  closed = false
  close = vi.fn(() => {
    this.closed = true
  })

  constructor(title: string, options: NotificationOptions = {}) {
    this.title = title
    this.options = options
    FakeNotification.instances.push(this)
    if (FakeNotification.throwOnConstruct) throw new Error('not supported')
  }

  static throwOnConstruct = false
}

interface NotificationState {
  visibility: DocumentVisibilityState
}

function installNotification(state: NotificationState) {
  Object.defineProperty(window, 'Notification', {
    configurable: true,
    writable: true,
    value: FakeNotification,
  })
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => state.visibility,
  })
}

function setupSupabase(contact: Record<string, unknown> | null = {
  name: '123456789012345@lid',
  wa_username: 'sweta_wa',
  wa_lid: '123456789012345@lid',
  phone: null,
}) {
  const supabase = createSupabaseMock({
    resolve: (call: QueryCall) => {
      if (call.table === 'conversations') {
        return { data: { contact }, error: null }
      }
      return undefined
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)
  return supabase
}

function inboundMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: 'msg-1',
    conversation_id: 'conv-1',
    sender_type: 'customer',
    content_type: 'text',
    content_text: 'Hello there',
    ...overrides,
  }
}

let consoleErrorSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.push.mockReset()
  FakeNotification.instances = []
  FakeNotification.permission = 'granted'
  FakeNotification.throwOnConstruct = false
  window.localStorage.clear()
  window.history.replaceState({}, '', '/dashboard')
  installNotification({ visibility: 'hidden' })
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  consoleErrorSpy.mockRestore()
  window.localStorage.clear()
  delete (window as unknown as Record<string, unknown>).Notification
})

describe('useBrowserNotifications', () => {
  it('does nothing until the device preference is enabled', async () => {
    const supabase = setupSupabase()
    const { result } = renderHookWithIntl(() => useBrowserNotifications())
    expect(supabase.client.channel).not.toHaveBeenCalled()
    expect(result.current).toBeUndefined()

    act(() => {
      writeBrowserNotifyPref(true)
    })
    expect(supabase.client.channel).toHaveBeenCalledWith('browser-notifications')
    expect(supabase.channelHandlers).toHaveLength(1)
    expect(supabase.channelHandlers[0].event).toBe('postgres_changes')
    expect(supabase.channelHandlers[0].filter).toEqual({
      event: 'INSERT',
      schema: 'public',
      table: 'messages',
    })
  })

  it('shows a desktop notification for inbound customer messages and focuses the thread on click', async () => {
    window.localStorage.setItem(BROWSER_NOTIFY_STORAGE_KEY, '1')
    const supabase = setupSupabase()
    const focusSpy = vi.spyOn(window, 'focus').mockImplementation(() => {})
    renderHookWithIntl(() => useBrowserNotifications())

    await waitFor(() => expect(supabase.channelHandlers).toHaveLength(1))
    act(() => {
      supabase.channelHandlers[0].callback({ new: inboundMessage() })
    })

    await waitFor(() => expect(FakeNotification.instances).toHaveLength(1))
    const notification = FakeNotification.instances[0]
    expect(notification.title).toBe('@sweta_wa')
    expect(notification.options).toMatchObject({
      body: 'Hello there',
      tag: 'conv-1',
      icon: '/icon',
    })
    expect(supabase.calls.find((call) => call.table === 'conversations')).toBeTruthy()

    act(() => {
      notification.onclick?.()
    })
    expect(focusSpy).toHaveBeenCalled()
    expect(mocks.push).toHaveBeenCalledWith('/inbox?c=conv-1')
    expect(notification.close).toHaveBeenCalled()
    focusSpy.mockRestore()
  })

  it('skips agent messages, visible open conversations, replays and denied permission', async () => {
    window.localStorage.setItem(BROWSER_NOTIFY_STORAGE_KEY, '1')
    const supabase = setupSupabase()
    const state = { visibility: 'visible' as DocumentVisibilityState }
    installNotification(state)
    window.history.replaceState({}, '', '/inbox?c=conv-1')
    renderHookWithIntl(() => useBrowserNotifications())
    await waitFor(() => expect(supabase.channelHandlers).toHaveLength(1))
    const emit = (msg: Record<string, unknown>) =>
      act(() => {
        supabase.channelHandlers[0].callback({ new: msg })
      })

    emit(inboundMessage({ id: 'agent-1', sender_type: 'agent' }))
    emit(inboundMessage({ id: 'visible-1', conversation_id: 'conv-1' }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(FakeNotification.instances).toHaveLength(0)

    emit(inboundMessage({ id: 'other-1', conversation_id: 'conv-2' }))
    await waitFor(() => expect(FakeNotification.instances).toHaveLength(1))
    expect(FakeNotification.instances[0].options.tag).toBe('conv-2')

    emit(inboundMessage({ id: 'other-1', conversation_id: 'conv-2' }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(FakeNotification.instances).toHaveLength(1)

    FakeNotification.permission = 'denied'
    emit(inboundMessage({ id: 'denied-1', conversation_id: 'conv-3' }))
    await act(async () => {
      await Promise.resolve()
    })
    expect(FakeNotification.instances).toHaveLength(1)
  })

  it('does not subscribe when the browser lacks Notification support', () => {
    window.localStorage.setItem(BROWSER_NOTIFY_STORAGE_KEY, '1')
    delete (window as unknown as Record<string, unknown>).Notification
    const supabase = setupSupabase()
    renderHookWithIntl(() => useBrowserNotifications())
    expect(supabase.client.channel).not.toHaveBeenCalled()
  })

  it('logs constructor failures without crashing', async () => {
    window.localStorage.setItem(BROWSER_NOTIFY_STORAGE_KEY, '1')
    FakeNotification.throwOnConstruct = true
    const supabase = setupSupabase()
    renderHookWithIntl(() => useBrowserNotifications())
    await waitFor(() => expect(supabase.channelHandlers).toHaveLength(1))

    act(() => {
      supabase.channelHandlers[0].callback({ new: inboundMessage() })
    })
    await waitFor(() => expect(consoleErrorSpy).toHaveBeenCalled())
    expect(FakeNotification.instances).toHaveLength(1)
  })

  it('falls back to the generic title and cleans up the channel on unmount', async () => {
    window.localStorage.setItem(BROWSER_NOTIFY_STORAGE_KEY, '1')
    const supabase = setupSupabase(null)
    const { unmount } = renderHookWithIntl(() => useBrowserNotifications())
    await waitFor(() => expect(supabase.channelHandlers).toHaveLength(1))

    act(() => {
      supabase.channelHandlers[0].callback({
        new: inboundMessage({ content_type: 'image', content_text: 'Look at this' }),
      })
    })
    await waitFor(() => expect(FakeNotification.instances).toHaveLength(1))
    expect(FakeNotification.instances[0].title).toBe('New message')
    expect(FakeNotification.instances[0].options.body).toBe('📷 Photo · Look at this')

    unmount()
    expect(supabase.client.removeChannel).toHaveBeenCalled()
  })

  it('tears down the subscription when the preference is turned off', async () => {
    window.localStorage.setItem(BROWSER_NOTIFY_STORAGE_KEY, '1')
    const supabase = setupSupabase()
    renderHookWithIntl(() => useBrowserNotifications())
    await waitFor(() => expect(supabase.channelHandlers).toHaveLength(1))

    act(() => {
      writeBrowserNotifyPref(false)
    })
    expect(supabase.client.removeChannel).toHaveBeenCalled()
  })
})
