import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  config: { provider: 'baileys' } as Record<string, unknown> | null,
  templateRows: [] as unknown[],
  insertedMessage: null as Record<string, unknown> | null,
  sendTemplate: vi.fn(),
  sendText: vi.fn(),
}))

vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from(table: string) {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        update: () => builder,
        insert: (row: Record<string, unknown>) => {
          if (table === 'messages') state.insertedMessage = row
          return builder
        },
        maybeSingle: async () => {
          if (table === 'contacts') {
            return {
              data: {
                id: 'ct-1',
                phone: '15551234567',
                wa_user_id: null,
                wa_jid: null,
                wa_lid: null,
              },
              error: null,
            }
          }
          if (table === 'conversations')
            return {
              data: { id: 'cv-1', last_inbound_at: new Date().toISOString() },
              error: null,
            }
          return { data: null, error: null }
        },
        single: async () => {
          if (table === 'whatsapp_config') {
            return state.config
              ? { data: state.config, error: null }
              : { data: null, error: { message: 'no rows' } }
          }
          return { data: null, error: null }
        },
        then: (resolve: (r: { data: unknown; error: null }) => unknown) =>
          resolve({
            data: table === 'message_templates' ? state.templateRows : null,
            error: null,
          }),
      }
      return builder
    },
  }),
}))

vi.mock('@/lib/whatsapp/transport', () => {
  class WhatsAppNotConfiguredError extends Error {}
  return {
    WhatsAppNotConfiguredError,
    getTransport: vi.fn(async (_accountId: string, opts?: { config?: { provider?: string } }) => {
      if (opts?.config?.provider === 'cloud_api') {
        throw new WhatsAppNotConfiguredError(
          'WhatsApp Cloud API is no longer supported. Connect your WhatsApp number via WhatsApp Web in Settings → WhatsApp.',
        )
      }
      return {
        provider: 'baileys',
        sendTemplate: state.sendTemplate,
        sendText: state.sendText,
      }
    }),
  }
})

import { engineSendTemplate, engineSendText } from './engine-send'

const BASE_ROW = {
  id: 'tpl-1',
  user_id: 'u-1',
  name: 'order_update',
  category: 'Utility',
  language: 'en_US',
  body_text: 'Your order {{1}} ships on {{2}}',
  source: 'local',
  created_at: '2026-01-01T00:00:00Z',
}

const SEND_ARGS = {
  accountId: 'acct-1',
  userId: 'u-1',
  conversationId: 'cv-1',
  contactId: 'ct-1',
  templateName: 'order_update',
  language: 'en_US',
  params: ['A123', 'Friday'],
}

beforeEach(() => {
  state.config = { provider: 'baileys' }
  state.templateRows = []
  state.insertedMessage = null
  state.sendTemplate.mockReset()
  state.sendTemplate.mockResolvedValue({ providerMessageId: 'wamid.auto' })
  state.sendText.mockReset()
  state.sendText.mockResolvedValue({ providerMessageId: 'wamid.text' })
})

describe('engineSendTemplate — Baileys transport dispatch', () => {
  it.each(['image', 'video', 'document'] as const)(
    'sends the template with its stored %s header row through the transport',
    async (headerType) => {
      const row = {
        ...BASE_ROW,
        header_type: headerType,
        header_media_url: `https://cdn.example.com/header.${headerType}`,
      }
      state.templateRows = [row]

      const result = await engineSendTemplate(SEND_ARGS)

      expect(result).toEqual({ whatsapp_message_id: 'wamid.auto' })
      expect(state.sendTemplate).toHaveBeenCalledTimes(1)
      expect(state.sendTemplate).toHaveBeenCalledWith({
        to: '15551234567',
        accountId: 'acct-1',
        templateName: 'order_update',
        language: 'en_US',
        template: row,
        params: ['A123', 'Friday'],
      })
      expect(state.insertedMessage).toMatchObject({
        content_type: 'template',
        template_name: 'order_update',
        message_id: 'wamid.auto',
        provider: 'baileys',
        media_url: `https://cdn.example.com/header.${headerType}`,
      })
    },
  )

  it('persists the per-send headerMediaUrl override on the stored message', async () => {
    state.templateRows = [
      {
        ...BASE_ROW,
        header_type: 'image',
        header_media_url: 'https://cdn.example.com/static.png',
      },
    ]

    await engineSendTemplate({
      ...SEND_ARGS,
      messageParams: { headerMediaUrl: 'https://cdn.example.com/override.png' },
    })

    expect(state.sendTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        messageParams: { headerMediaUrl: 'https://cdn.example.com/override.png' },
      }),
    )
    expect(state.insertedMessage?.media_url).toBe(
      'https://cdn.example.com/override.png',
    )
  })

  it('fails before calling transport when a text header variable has no value', async () => {
    state.templateRows = [
      { ...BASE_ROW, header_type: 'text', header_content: 'Hi {{1}}' },
    ]

    await expect(engineSendTemplate(SEND_ARGS)).rejects.toThrow(
      /Template requires values for: \{\{1\}\}/,
    )
    expect(state.sendTemplate).not.toHaveBeenCalled()
  })

  it('persists the static text header on the stored message', async () => {
    state.templateRows = [
      { ...BASE_ROW, header_type: 'text', header_content: 'Order update' },
    ]

    await engineSendTemplate(SEND_ARGS)

    expect(state.insertedMessage?.template_header_text).toBe('Order update')
  })

  it('persists the resolved variable text header on the stored message', async () => {
    state.templateRows = [
      { ...BASE_ROW, header_type: 'text', header_content: 'Order {{1}} update' },
    ]

    await engineSendTemplate({
      ...SEND_ARGS,
      messageParams: { body: ['A123', 'Friday'], headerText: 'A123' },
    })

    expect(state.insertedMessage?.template_header_text).toBe('Order A123 update')
  })

  it('persists the substituted body for the inbox preview', async () => {
    state.templateRows = [BASE_ROW]

    await engineSendTemplate(SEND_ARGS)

    expect(state.insertedMessage).toMatchObject({
      content_type: 'template',
      content_text: 'Your order A123 ships on Friday',
      sender_type: 'bot',
    })
  })

  it('fails with an actionable error before sending when the template row is missing', async () => {
    await expect(engineSendTemplate(SEND_ARGS)).rejects.toThrow(
      /Template not found locally/,
    )
    expect(state.sendTemplate).not.toHaveBeenCalled()
  })

  it('fails before sending when the local template row is malformed', async () => {
    state.templateRows = [{ id: 'broken-row', language: 'en_US' }]

    await expect(engineSendTemplate(SEND_ARGS)).rejects.toThrow(/Settings → Templates/)
    expect(state.sendTemplate).not.toHaveBeenCalled()
  })

  it('rejects legacy Cloud API accounts with the removal error', async () => {
    state.config = { provider: 'cloud_api' }

    await expect(engineSendTemplate(SEND_ARGS)).rejects.toThrow(
      /Cloud API is no longer supported/,
    )
    expect(state.sendTemplate).not.toHaveBeenCalled()
  })
})

describe('engineSendText — Baileys transport dispatch', () => {
  it('sends text through the transport and persists the row', async () => {
    const result = await engineSendText({
      accountId: 'acct-1',
      userId: 'u-1',
      conversationId: 'cv-1',
      contactId: 'ct-1',
      text: 'Hello there',
    })

    expect(result).toEqual({ whatsapp_message_id: 'wamid.text' })
    expect(state.sendText).toHaveBeenCalledWith({ to: '15551234567', text: 'Hello there' })
    expect(state.insertedMessage).toMatchObject({
      content_type: 'text',
      content_text: 'Hello there',
      message_id: 'wamid.text',
      provider: 'baileys',
    })
  })
})
