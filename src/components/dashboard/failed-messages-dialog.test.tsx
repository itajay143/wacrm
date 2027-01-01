// @vitest-environment jsdom
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, renderWithIntl, screen } from '@/test/dom'
import type { FailedMessage } from '@/lib/dashboard/overview'
import { FailedMessagesDialog } from './failed-messages-dialog'

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    onClick,
    ...rest
  }: {
    href: string
    children: ReactNode
    onClick?: (event: React.MouseEvent<HTMLAnchorElement>) => void
  } & Record<string, unknown>) => (
    <a
      href={href}
      onClick={(event) => {
        onClick?.(event)
        event.preventDefault()
      }}
      {...rest}
    >
      {children}
    </a>
  ),
}))

function message(overrides: Partial<FailedMessage> = {}): FailedMessage {
  return {
    id: 'fm-1',
    conversationId: 'conv-1',
    contactName: 'Ada Lovelace',
    contactPhone: '+15550001111',
    preview: 'Your order has shipped',
    errorCode: 132000,
    errorTitle: 'Template rejected',
    at: '2027-01-02T14:05:00.000Z',
    ...overrides,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('FailedMessagesDialog', () => {
  it('renders nothing while closed', () => {
    renderWithIntl(
      <FailedMessagesDialog
        open={false}
        onOpenChange={vi.fn()}
        messages={[message()]}
        total={1}
      />,
    )

    expect(screen.queryByText('Failed messages')).toBeNull()
    expect(screen.queryByText('Ada Lovelace')).toBeNull()
  })

  it('renders the empty state when there are no failed messages', async () => {
    renderWithIntl(
      <FailedMessagesDialog open onOpenChange={vi.fn()} messages={[]} total={0} />,
    )

    expect(await screen.findByText('Failed messages')).toBeTruthy()
    expect(
      screen.getByText("Messages WhatsApp didn't deliver in the last 24 hours."),
    ).toBeTruthy()
    expect(screen.getByText('No failed messages in the last 24 hours.')).toBeTruthy()
    expect(screen.queryByText(/Showing the latest/)).toBeNull()
  })

  it('renders message rows with reasons, codes, previews and display-safe names', async () => {
    const messages: FailedMessage[] = [
      message(),
      message({
        id: 'fm-2',
        conversationId: 'conv-2',
        contactName: '123456789012345@lid',
        contactPhone: '+15550002222',
        preview: null,
        errorCode: null,
        errorTitle: 'Recipient blocked',
      }),
      message({
        id: 'fm-3',
        conversationId: 'conv-3',
        contactName: null,
        contactPhone: null,
        preview: null,
        errorCode: 131047,
        errorTitle: null,
      }),
    ]
    renderWithIntl(
      <FailedMessagesDialog open onOpenChange={vi.fn()} messages={messages} total={5} />,
    )

    expect(await screen.findByText('Ada Lovelace')).toBeTruthy()
    expect(screen.getByText('Template rejected (error 132000)')).toBeTruthy()
    expect(screen.getByText('Your order has shipped')).toBeTruthy()

    expect(screen.getByText('+15550002222')).toBeTruthy()
    expect(screen.queryByText(/@lid/)).toBeNull()
    expect(screen.getByText('Recipient blocked')).toBeTruthy()

    expect(screen.getByText('Unknown contact')).toBeTruthy()
    expect(screen.getByText("WhatsApp didn't give a reason.")).toBeTruthy()

    expect(screen.getByText('Showing the latest 3 of 5.')).toBeTruthy()
    const links = screen.getAllByRole('link')
    expect(links[0].getAttribute('href')).toBe('/inbox?c=conv-1')
    expect(links[1].getAttribute('href')).toBe('/inbox?c=conv-2')
    expect(links[2].getAttribute('href')).toBe('/inbox?c=conv-3')

    const times = document.querySelectorAll('time')
    expect(times).toHaveLength(3)
    expect(times[0].getAttribute('dateTime')).toBe('2027-01-02T14:05:00.000Z')
    expect(times[0].textContent?.length).toBeGreaterThan(0)
  })

  it('omits the latest-N footer when all messages are shown', async () => {
    renderWithIntl(
      <FailedMessagesDialog
        open
        onOpenChange={vi.fn()}
        messages={[message()]}
        total={1}
      />,
    )

    expect(await screen.findByText('Ada Lovelace')).toBeTruthy()
    expect(screen.queryByText(/Showing the latest/)).toBeNull()
  })

  it('closes when a failed message is opened', async () => {
    const onOpenChange = vi.fn()
    renderWithIntl(
      <FailedMessagesDialog
        open
        onOpenChange={onOpenChange}
        messages={[message()]}
        total={1}
      />,
    )

    fireEvent.click(await screen.findByRole('link', { name: /Ada Lovelace/ }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
