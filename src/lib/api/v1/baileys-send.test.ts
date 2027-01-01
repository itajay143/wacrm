import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageTemplate } from '@/types';

const h = vi.hoisted(() => ({
  getTransport: vi.fn(),
  transport: {
    provider: 'baileys' as const,
    sendText: vi.fn(),
    sendMedia: vi.fn(),
    sendTemplate: vi.fn(),
    sendInteractiveButtons: vi.fn(),
    sendInteractiveList: vi.fn(),
    sendReaction: vi.fn(),
    sendTyping: vi.fn(),
  },
  config: {
    id: 'cfg-1',
    provider: 'baileys',
    phone_number_id: null,
    access_token: null,
  } as Record<string, unknown>,
  captured: {
    message: null as Record<string, unknown> | null,
    conversation: null as Record<string, unknown> | null,
  },
  applyPendingMessageStatuses: vi.fn(async () => []),
}));

vi.mock('@/lib/whatsapp/transport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/transport')>()),
  getTransport: h.getTransport,
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => v,
  encrypt: (v: string) => v,
  isLegacyFormat: () => false,
}));

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        update: () => builder,
        maybeSingle: async () => ({ data: null, error: null }),
        single: async () =>
          table === 'whatsapp_config'
            ? { data: h.config, error: null }
            : { data: null, error: null },
        then: (resolve: (v: unknown) => unknown) => resolve({ error: null }),
      };
      return builder;
    },
  }),
}));

vi.mock('@/lib/whatsapp/message-status-sync', () => ({
  applyPendingMessageStatuses: h.applyPendingMessageStatuses,
}));

import { BaileysTransportError } from '@/lib/whatsapp/transport-baileys';
import { sendMessageToConversation, SendMessageError } from '@/lib/whatsapp/send-message';

const CONTACT = { id: 'ct-1', phone: '+15551234567' };
const TEMPLATE_ROW: MessageTemplate = {
  id: 'tpl-1',
  user_id: 'u-1',
  name: 'order_update',
  category: 'Utility',
  language: 'en_US',
  body_text: 'Your order {{1}} ships on {{2}}',
  source: 'local',
  created_at: '2027-01-01T00:00:00Z',
};

interface DbOptions {
  templateRows?: unknown[];
  parentMessage?: Record<string, unknown> | null;
  contact?: Record<string, unknown>;
}

function fakeDb(options: DbOptions = {}): SupabaseClient {
  const conversation = {
    id: 'cv-1',
    contact: options.contact ?? CONTACT,
    last_inbound_at: new Date().toISOString(),
  };
  return {
    from(table: string) {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        insert: (row: Record<string, unknown>) => {
          if (table === 'messages') h.captured.message = row;
          return builder;
        },
        update: (row: Record<string, unknown>) => {
          if (table === 'conversations') h.captured.conversation = row;
          return builder;
        },
        maybeSingle: async () => ({
          data: table === 'messages' ? (options.parentMessage ?? null) : null,
          error: null,
        }),
        single: async () => {
          if (table === 'conversations') return { data: conversation, error: null };
          if (table === 'messages') return { data: { id: 'msg-1' }, error: null };
          return { data: null, error: null };
        },
        then: (resolve: (v: unknown) => unknown) =>
          resolve({
            data: table === 'message_templates' ? (options.templateRows ?? []) : [],
            error: null,
          }),
      };
      return builder;
    },
  } as unknown as SupabaseClient;
}

function baileysKey(id: string, to = '15551234567') {
  return { remoteJid: `${to}@s.whatsapp.net`, id, fromMe: true };
}

beforeEach(() => {
  h.captured.message = null;
  h.captured.conversation = null;
  h.config = { id: 'cfg-1', provider: 'baileys', phone_number_id: null, access_token: null };
  for (const fn of Object.values(h.transport)) {
    if (typeof fn === 'function') fn.mockReset();
  }
  h.transport.sendText.mockResolvedValue({
    providerMessageId: '3EB0TEXT',
    key: baileysKey('3EB0TEXT'),
  });
  h.transport.sendTemplate.mockResolvedValue({
    providerMessageId: '3EB0TPL',
    key: baileysKey('3EB0TPL'),
  });
  h.transport.sendMedia.mockResolvedValue({
    providerMessageId: '3EB0MEDIA',
    key: baileysKey('3EB0MEDIA'),
  });
  h.transport.sendInteractiveButtons.mockResolvedValue({
    providerMessageId: '3EB0BTN',
    key: baileysKey('3EB0BTN'),
  });
  h.transport.sendInteractiveList.mockResolvedValue({
    providerMessageId: '3EB0LIST',
    key: baileysKey('3EB0LIST'),
  });
  h.getTransport.mockReset();
  h.getTransport.mockResolvedValue(h.transport);
});

describe('API v1 send path against a Baileys transport', () => {
  it('sends text, persists provider=baileys with the opaque id + message key', async () => {
    const result = await sendMessageToConversation(fakeDb(), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'Hello from the API',
    });

    expect(h.getTransport).toHaveBeenCalledWith('acct-1', { config: h.config });
    expect(h.transport.sendText).toHaveBeenCalledWith({
      to: '15551234567',
      text: 'Hello from the API',
      contextMessageId: undefined,
      contextKey: undefined,
    });
    expect(result).toEqual({ messageId: 'msg-1', whatsappMessageId: '3EB0TEXT' });
    expect(h.captured.message).toMatchObject({
      content_type: 'text',
      content_text: 'Hello from the API',
      message_id: '3EB0TEXT',
      status: 'sent',
      provider: 'baileys',
      whatsapp_message_key: baileysKey('3EB0TEXT'),
    });
  });

  it('sends a local template with structured params and persists the rendered body', async () => {
    await sendMessageToConversation(
      fakeDb({ templateRows: [TEMPLATE_ROW] }),
      'acct-1',
      {
        conversationId: 'cv-1',
        messageType: 'template',
        templateName: 'order_update',
        templateLanguage: 'en_US',
        templateMessageParams: { body: ['A123', 'Friday'] },
      }
    );

    expect(h.transport.sendTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '15551234567',
        templateName: 'order_update',
        language: 'en_US',
        template: expect.objectContaining({ name: 'order_update' }),
        messageParams: { body: ['A123', 'Friday'] },
      })
    );
    expect(h.captured.message).toMatchObject({
      content_type: 'template',
      content_text: 'Your order A123 ships on Friday',
      template_name: 'order_update',
      message_id: '3EB0TPL',
      provider: 'baileys',
      whatsapp_message_key: baileysKey('3EB0TPL'),
    });
  });

  it('sends media and interactive payloads through the Baileys transport', async () => {
    const db = fakeDb();
    await sendMessageToConversation(db, 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'image',
      mediaUrl: '/api/media/chat-media/account-1/inbound/photo.jpg',
      contentText: 'Caption',
    });
    expect(h.transport.sendMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '15551234567',
        kind: 'image',
        link: '/api/media/chat-media/account-1/inbound/photo.jpg',
        caption: 'Caption',
      })
    );
    expect(h.captured.message).toMatchObject({
      content_type: 'image',
      media_url: '/api/media/chat-media/account-1/inbound/photo.jpg',
      provider: 'baileys',
      message_id: '3EB0MEDIA',
    });

    h.captured.message = null;
    await sendMessageToConversation(fakeDb(), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'interactive',
      interactivePayload: {
        kind: 'buttons',
        body: 'Pick one',
        buttons: [
          { id: 'yes', title: 'Yes' },
          { id: 'no', title: 'No' },
        ],
      },
    });
    expect(h.transport.sendInteractiveButtons).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '15551234567',
        bodyText: 'Pick one',
        buttons: [
          { id: 'yes', title: 'Yes' },
          { id: 'no', title: 'No' },
        ],
      })
    );
    expect(h.captured.message).toMatchObject({
      content_type: 'interactive',
      content_text: 'Pick one',
      provider: 'baileys',
      message_id: '3EB0BTN',
    });
  });

  it('forwards the stored Baileys key as quote context for reply_to_message_id', async () => {
    await sendMessageToConversation(
      fakeDb({
        parentMessage: {
          message_id: '3EB0PARENT',
          conversation_id: 'cv-1',
          sender_type: 'customer',
          whatsapp_message_key: {
            remoteJid: '15551234567@s.whatsapp.net',
            id: '3EB0PARENT',
            fromMe: false,
          },
        },
      }),
      'acct-1',
      {
        conversationId: 'cv-1',
        messageType: 'text',
        contentText: 'Replying',
        replyToMessageId: 'parent-uuid',
      }
    );
    expect(h.transport.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        contextMessageId: '3EB0PARENT',
        contextKey: {
          remoteJid: '15551234567@s.whatsapp.net',
          id: '3EB0PARENT',
          fromMe: false,
        },
      })
    );
  });

  it('still allows free-form text outside the 24h window (API guardrail is documented as UI-only)', async () => {
    // The API does not reject text sends based on the customer-service
    // window; Cloud API lets Meta reject, WhatsApp Web delivers. This
    // locks the documented public contract.
    const result = await sendMessageToConversation(fakeDb(), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'Outside the window',
    });
    expect(result.whatsappMessageId).toBe('3EB0TEXT');
  });

  it('sends through the real Baileys transport over a stubbed worker RPC', async () => {
    const actualTransport = await vi.importActual<
      typeof import('@/lib/whatsapp/transport')
    >('@/lib/whatsapp/transport');
    h.getTransport.mockImplementation((accountId: string, options: unknown) =>
      actualTransport.getTransport(accountId, options as never)
    );
    vi.stubEnv('WHATSAPP_WORKER_URL', 'http://worker.internal:3100');
    vi.stubEnv('WHATSAPP_WORKER_SECRET', 'worker-secret');
    const rpcCalls: Array<{ url: string; body: unknown }> = [];
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      rpcCalls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
      return new Response(
        JSON.stringify({
          ok: true,
          result: { providerMessageId: '3EB0RPC', key: baileysKey('3EB0RPC') },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const result = await sendMessageToConversation(fakeDb(), 'acct-1', {
        conversationId: 'cv-1',
        messageType: 'text',
        contentText: 'via worker RPC',
      });
      expect(result.whatsappMessageId).toBe('3EB0RPC');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(rpcCalls[0].url).toBe('http://worker.internal:3100/internal/send');
      expect(rpcCalls[0].body).toMatchObject({
        accountId: 'acct-1',
        kind: 'text',
        to: '15551234567',
        text: 'via worker RPC',
      });
      expect(h.captured.message).toMatchObject({
        message_id: '3EB0RPC',
        provider: 'baileys',
        whatsapp_message_key: baileysKey('3EB0RPC'),
      });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it('maps a worker RPC not_connected failure to whatsapp_not_connected', async () => {
    const actualTransport = await vi.importActual<
      typeof import('@/lib/whatsapp/transport')
    >('@/lib/whatsapp/transport');
    h.getTransport.mockImplementation((accountId: string, options: unknown) =>
      actualTransport.getTransport(accountId, options as never)
    );
    vi.stubEnv('WHATSAPP_WORKER_URL', 'http://worker.internal:3100');
    vi.stubEnv('WHATSAPP_WORKER_SECRET', 'worker-secret');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error: { code: 'not_connected', message: 'WhatsApp session is disconnected' },
          }),
          { status: 503, headers: { 'content-type': 'application/json' } }
        )
      )
    );
    try {
      const err = await sendMessageToConversation(fakeDb(), 'acct-1', {
        conversationId: 'cv-1',
        messageType: 'text',
        contentText: 'Hi',
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SendMessageError);
      expect(err).toMatchObject({ code: 'whatsapp_not_connected', status: 503 });
      expect(h.captured.message).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ['not_connected', 503, 'whatsapp_not_connected', 503],
    ['worker_unavailable', 503, 'whatsapp_provider_unavailable', 503],
    ['send_failed', 502, 'baileys_error', 502],
    ['bad_request', 400, 'baileys_error', 400],
    ['locked', 409, 'baileys_error', 409],
    ['baileys_unsupported', 501, 'baileys_unsupported', 501],
  ])(
    'maps Baileys transport error %s (%i) to %s (%i)',
    async (transportCode, httpStatus, apiCode, apiStatus) => {
      h.transport.sendText.mockRejectedValue(
        new BaileysTransportError(transportCode, 'provider said no', httpStatus)
      );
      const err = await sendMessageToConversation(fakeDb(), 'acct-1', {
        conversationId: 'cv-1',
        messageType: 'text',
        contentText: 'Hi',
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SendMessageError);
      expect(err).toMatchObject({ code: apiCode, status: apiStatus });
      expect(h.captured.message).toBeNull();
    }
  );
});
