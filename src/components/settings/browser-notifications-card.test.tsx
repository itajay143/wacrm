// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { act, fireEvent, renderWithIntl, screen } from '@/test/dom'
import { BROWSER_NOTIFY_STORAGE_KEY } from '@/lib/notifications/browser-notify'
import { BrowserNotificationsCard } from './browser-notifications-card'

class FakeNotification {
  static permission: NotificationPermission = 'default'
  static requestPermission = vi.fn(async () => {
    FakeNotification.permission = 'granted'
    return 'granted' as NotificationPermission
  })
  static instances: Array<{ title: string; options?: NotificationOptions }> = []
  constructor(title: string, options?: NotificationOptions) {
    FakeNotification.instances.push({ title, options })
  }
}

const TOGGLE_LABEL = 'Notify me about new customer messages'

function toggle(): HTMLElement {
  return screen.getByRole('switch', { name: TOGGLE_LABEL })
}

beforeEach(() => {
  window.localStorage.clear()
  FakeNotification.permission = 'default'
  FakeNotification.requestPermission = vi.fn(async () => {
    FakeNotification.permission = 'granted'
    return 'granted' as NotificationPermission
  })
  FakeNotification.instances = []
})

afterEach(() => {
  vi.unstubAllGlobals()
  window.localStorage.clear()
})

describe('BrowserNotificationsCard', () => {
  it('explains that the browser is unsupported when Notification is unavailable', () => {
    renderWithIntl(<BrowserNotificationsCard />)
    expect(screen.getByText("This browser doesn't support desktop notifications.")).toBeTruthy()
    expect(screen.queryByRole('switch', { name: TOGGLE_LABEL })).toBeNull()
  })

  it('re-reads the browser permission when the tab regains focus or becomes visible', () => {
    vi.stubGlobal('Notification', FakeNotification)
    FakeNotification.permission = 'default'
    renderWithIntl(<BrowserNotificationsCard />)
    expect(screen.getByText('Turning this on will ask your browser for permission.')).toBeTruthy()
    expect(toggle().getAttribute('aria-disabled')).not.toBe('true')

    FakeNotification.permission = 'granted'
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(screen.getByText('Allowed by your browser.')).toBeTruthy()

    FakeNotification.permission = 'denied'
    act(() => {
      window.dispatchEvent(new Event('focus'))
    })
    expect(screen.getByText('Blocked in browser settings')).toBeTruthy()
    expect(toggle().getAttribute('aria-disabled')).toBe('true')
    expect(screen.getByText(/Allow notifications for this site/)).toBeTruthy()
  })

  it('requests permission when enabling, persists the device preference and sends a test', async () => {
    vi.stubGlobal('Notification', FakeNotification)
    FakeNotification.permission = 'default'
    renderWithIntl(<BrowserNotificationsCard />)

    await act(async () => {
      fireEvent.click(toggle())
    })
    expect(FakeNotification.requestPermission).toHaveBeenCalledTimes(1)
    expect(window.localStorage.getItem(BROWSER_NOTIFY_STORAGE_KEY)).toBe('1')
    expect(screen.getByText('Allowed by your browser.')).toBeTruthy()
    expect(toggle().getAttribute('aria-checked')).toBe('true')

    const testButton = screen.getByRole('button', { name: 'Send test notification' }) as HTMLButtonElement
    expect(testButton.disabled).toBe(false)
    fireEvent.click(testButton)
    expect(FakeNotification.instances).toHaveLength(1)
    expect(FakeNotification.instances[0]).toMatchObject({
      title: 'Test notification',
      options: expect.objectContaining({ tag: 'wacrm-test-notification' }),
    })

    // Toggling off clears the stored preference.
    await act(async () => {
      fireEvent.click(toggle())
    })
    expect(window.localStorage.getItem(BROWSER_NOTIFY_STORAGE_KEY)).toBeNull()
    expect(toggle().getAttribute('aria-checked')).toBe('false')
  })

  it('enables immediately when the permission was already granted', async () => {
    vi.stubGlobal('Notification', FakeNotification)
    FakeNotification.permission = 'granted'
    renderWithIntl(<BrowserNotificationsCard />)

    await act(async () => {
      fireEvent.click(toggle())
    })
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled()
    expect(window.localStorage.getItem(BROWSER_NOTIFY_STORAGE_KEY)).toBe('1')
    expect(toggle().getAttribute('aria-checked')).toBe('true')
  })
})
