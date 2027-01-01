import { afterEach, vi } from 'vitest'
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
  type RenderOptions,
  type RenderResult,
} from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement, ReactNode } from 'react'

import messages from '@app-messages'

if (typeof window !== 'undefined') {
  if (!window.matchMedia) {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia
  }
  if (!('ResizeObserver' in window)) {
    class ResizeObserverStub {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    ;(window as unknown as Record<string, unknown>).ResizeObserver = ResizeObserverStub
    ;(globalThis as unknown as Record<string, unknown>).ResizeObserver = ResizeObserverStub
  }
  if (!('IntersectionObserver' in window)) {
    class IntersectionObserverStub {
      root = null
      rootMargin = ''
      thresholds = []
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return []
      }
    }
    ;(window as unknown as Record<string, unknown>).IntersectionObserver =
      IntersectionObserverStub
    ;(globalThis as unknown as Record<string, unknown>).IntersectionObserver =
      IntersectionObserverStub
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {}
  }
  if (!Element.prototype.scrollTo) {
    Element.prototype.scrollTo = (() => {}) as unknown as typeof Element.prototype.scrollTo
  }
  if (typeof window.requestAnimationFrame !== 'function') {
    window.requestAnimationFrame = ((cb: FrameRequestCallback) =>
      setTimeout(() => cb(Date.now()), 0) as unknown as number) as typeof window.requestAnimationFrame
    window.cancelAnimationFrame = ((id: number) => clearTimeout(id)) as typeof window.cancelAnimationFrame
  }
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false
  }
  if (!Element.prototype.setPointerCapture) {
    Element.prototype.setPointerCapture = () => {}
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = () => {}
  }
  if (!Element.prototype.getAnimations) {
    Element.prototype.getAnimations = () => []
  }
}

afterEach(() => {
  cleanup()
})

export function intlWrapper(locale = 'en', localeMessages: Record<string, unknown> = messages) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <NextIntlClientProvider locale={locale} messages={localeMessages} timeZone="UTC">
        {children}
      </NextIntlClientProvider>
    )
  }
}

export function renderWithIntl(
  ui: ReactElement,
  options: RenderOptions & { locale?: string } = {},
): RenderResult {
  const { locale = 'en', ...rest } = options
  return render(ui, { wrapper: intlWrapper(locale), ...rest })
}

export function renderHookWithIntl<T>(
  hook: () => T,
  options: { locale?: string } = {},
) {
  const { locale = 'en' } = options
  return renderHook(hook, { wrapper: intlWrapper(locale) })
}

export function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
    headers: new Headers(),
  } as unknown as Response
}

export { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within }
