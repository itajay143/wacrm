import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const h = vi.hoisted(() => ({
  sendText: vi.fn(),
  sendTemplate: vi.fn(),
  sendMedia: vi.fn(),
  sendInteractiveButtons: vi.fn(),
  sendInteractiveList: vi.fn(),
  sendReaction: vi.fn(),
  sendTyping: vi.fn(),
  config: {
    id: 'cfg-1',
    account_id: 'acct-1',
  } as Record<string, unknown>,
  templateRows: [] as unknown[],
  contact: { id: 'ct-1', phone: '', wa_jid: null, wa_lid: '123456@lid' } as Record<
    string,
    unknown
  >,
  capturedMessage: null as Record<string, unknown> | null,
  capturedConversation: null as Record<string, unknown> | null,
  parentMessage: null as Record<string, unknown> | null,
}));

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      const b: Record<string, unknown> = {};
      b.select = () => b;
      b.eq = () => b;
      b.update = () => b;
      b.then = (resolve: (v: unknown) => unknown) => resolve({ error: null });
      b.single = async () =>
        table === 'whatsapp_config'
          ? { data: h.config, error: null }
          : { data: null, error: null };
      b.maybeSingle = async () => ({ data: null, error: null });
      return b;
    },
  }),
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => v,
  encrypt: (v: string) => v,
  isLegacyFormat: () => false,
}));

vi.mock('@/lib/whatsapp/message-status-sync', () => ({
  applyPendingMessageStatuses: vi.fn(async () => []),
}));

vi.mock('@/lib/whatsapp/transport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./transport')>();
  return {
    ...actual,
    getTransport: vi.fn(async () => ({
      sendText: h.sendText,
      sendTemplate: h.sendTemplate,
      sendMedia: h.sendMedia,
      sendInteractiveButtons: h.sendInteractiveButtons,
      sendInteractiveList: h.sendInteractiveList,
      sendReaction: h.sendReaction,
      sendTyping: h.sendTyping,
    })),
  };
});

import { applyPendingMessageStatuses } from '@/lib/whatsapp/message-status-sync';
import { sendMessageToConversation, SendMessageError } from './send-message';

function db(): SupabaseClient {
  return {
    from(table: string) {
      const b: Record<string, unknown> = {};
      b.select = () => b;
      b.eq = () => b;
      b.insert = (row: Record<string, unknown>) => {
        if (table === 'messages') h.capturedMessage = row;
        return b;
      };
      b.update = (row: Record<string, unknown>) => {
        if (table === 'conversations') h.capturedConversation = row;
        return b;
      };
      b.maybeSingle = async () => ({
        data: table === 'messages' ? h.parentMessage : null,
        error: null,
      });
      b.single = async () => {
        if (table === 'conversations') {
          return {
            data: { id: 'cv-1', account_id: 'acct-1', contact: h.contact, last_inbound_at: new Date().toISOString() },
            error: null,
          };
        }
        if (table === 'messages') {
          return { data: { id: 'msg-1' }, error: null };
        }
        return { data: null, error: null };
      };
      b.then = (resolve: (r: { data: unknown[]; error: null }) => unknown) =>
        resolve({ data: table === 'message_templates' ? h.templateRows : [], error: null });
      return b;
    },
  } as unknown as SupabaseClient;
}

const LOCAL_TEMPLATE = {
  id: 'tpl-1',
  user_id: 'u-1',
  name: 'promo',
  category: 'Marketing',
  language: 'en_US',
  body_text: 'Hello {{1}}',
  status: 'APPROVED',
  created_at: '2027-01-01T00:00:00Z',
};

beforeEach(() => {
  h.sendText.mockReset();
  h.sendTemplate.mockReset();
  h.sendMedia.mockReset();
  h.config = {
    id: 'cfg-1',
    account_id: 'acct-1',
  };
  h.templateRows = [];
  h.contact = { id: 'ct-1', phone: '', wa_jid: null, wa_lid: '123456@lid' };
  h.capturedMessage = null;
  h.capturedConversation = null;
  h.parentMessage = null;
  vi.mocked(applyPendingMessageStatuses).mockClear();
});

describe('sendMessageToConversation — WhatsApp Web (Baileys)', () => {
  it('sends a local template through the Baileys transport and persists its key', async () => {
    h.templateRows = [LOCAL_TEMPLATE];
    h.sendTemplate.mockResolvedValue({
      providerMessageId: '3EB0KEY',
      key: { remoteJid: '123456@lid', id: '3EB0KEY', fromMe: true },
    });

    const result = await sendMessageToConversation(db(), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'template',
      templateName: 'promo',
      templateParams: ['Ada'],
    });

    expect(result).toEqual({ messageId: 'msg-1', whatsappMessageId: '3EB0KEY' });
    // LID-only contact → addressed by its LID JID.
    expect(h.sendTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '123456@lid',
        accountId: 'acct-1',
        templateName: 'promo',
        template: expect.objectContaining({ name: 'promo' }),
        params: ['Ada'],
      })
    );
    expect(h.capturedMessage).toMatchObject({
      content_type: 'template',
      content_text: 'Hello Ada',
      message_id: '3EB0KEY',
      whatsapp_message_key: { remoteJid: '123456@lid', id: '3EB0KEY', fromMe: true },
    });
    expect(h.capturedMessage).not.toHaveProperty('whatsapp_message_parts');
  });

  it('persists every template part key/id and applies receipts for all parts', async () => {
    h.templateRows = [LOCAL_TEMPLATE];
    h.sendTemplate.mockResolvedValue({
      providerMessageId: 'PART-1',
      key: { remoteJid: '123456@lid', id: 'PART-1', fromMe: true },
      timestamp: 1_700_000_200,
      parts: [
        {
          providerMessageId: 'PART-1',
          key: { remoteJid: '123456@lid', id: 'PART-1', fromMe: true },
          timestamp: 1_700_000_200,
        },
        {
          providerMessageId: 'PART-2',
          key: { remoteJid: '123456@lid', id: 'PART-2', fromMe: true },
          timestamp: 1_700_000_201,
        },
      ],
    });

    await sendMessageToConversation(db(), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'template',
      templateName: 'promo',
      templateParams: ['Ada'],
    });

    expect(h.capturedMessage).toMatchObject({
      message_id: 'PART-1',
      whatsapp_message_key: { remoteJid: '123456@lid', id: 'PART-1', fromMe: true },
      whatsapp_message_parts: [
        {
          providerMessageId: 'PART-1',
          key: { remoteJid: '123456@lid', id: 'PART-1', fromMe: true },
          timestamp: 1_700_000_200,
        },
        {
          providerMessageId: 'PART-2',
          key: { remoteJid: '123456@lid', id: 'PART-2', fromMe: true },
          timestamp: 1_700_000_201,
        },
      ],
    });
    expect(applyPendingMessageStatuses).toHaveBeenCalledTimes(2);
    expect(applyPendingMessageStatuses).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      'PART-1'
    );
    expect(applyPendingMessageStatuses).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      'PART-2'
    );
  });

  it('persists the quick-reply interactive payload for a local template send', async () => {
    h.templateRows = [
      {
        ...LOCAL_TEMPLATE,
        buttons: [
          { type: 'QUICK_REPLY', text: 'Yes' },
          { type: 'QUICK_REPLY', text: 'No' },
        ],
      },
    ];
    h.sendTemplate.mockResolvedValue({
      providerMessageId: '3EB0QR',
      key: { remoteJid: '123456@lid', id: '3EB0QR', fromMe: true },
    });

    await sendMessageToConversation(db(), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'template',
      templateName: 'promo',
      templateParams: ['Ada'],
    });

    expect(h.capturedMessage).toMatchObject({
      content_type: 'template',
      interactive_payload: {
        kind: 'buttons',
        body: 'Hello Ada',
        buttons: [
          { id: 'quick_reply_1', title: 'Yes' },
          { id: 'quick_reply_2', title: 'No' },
        ],
      },
    });
  });

  it('rejects a template that does not exist locally with an actionable 400', async () => {
    h.templateRows = [];
    await expect(
      sendMessageToConversation(db(), 'acct-1', {
        conversationId: 'cv-1',
        messageType: 'template',
        templateName: 'missing',
      })
    ).rejects.toMatchObject({
      code: 'template_not_found',
      status: 400,
      message: expect.stringContaining('Settings → Templates'),
    });
    expect(h.sendTemplate).not.toHaveBeenCalled();
  });

  it('points local-template repair at Settings', async () => {
    h.templateRows = [
      { id: 'broken', name: 'promo', language: 'en_US' },
    ];
    await expect(
      sendMessageToConversation(db(), 'acct-1', {
        conversationId: 'cv-1',
        messageType: 'template',
        templateName: 'promo',
      })
    ).rejects.toMatchObject({
      code: 'template_malformed',
      status: 500,
    });
    await expect(
      sendMessageToConversation(db(), 'acct-1', {
        conversationId: 'cv-1',
        messageType: 'template',
        templateName: 'promo',
      })
    ).rejects.toThrow(/Settings → Templates/);
    expect(h.sendTemplate).not.toHaveBeenCalled();
  });

  it('sends text to a LID-only contact through the transport', async () => {
    h.sendText.mockResolvedValue({
      providerMessageId: '3EB0TXT',
      key: { remoteJid: '123456@lid', id: '3EB0TXT', fromMe: true },
    });
    await sendMessageToConversation(db(), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'Hi there',
    });
    expect(h.sendText).toHaveBeenCalledWith({
      to: '123456@lid',
      text: 'Hi there',
      contextMessageId: undefined,
      contextKey: undefined,
    });
    expect(h.capturedMessage).toMatchObject({
      content_type: 'text',
      content_text: 'Hi there',
    });
  });

  it('quotes the replied-to message by its stored Baileys key', async () => {
    h.parentMessage = {
      message_id: '3EB0PARENT',
      conversation_id: 'cv-1',
      sender_type: 'customer',
      whatsapp_message_key: {
        remoteJid: '123456@lid',
        id: '3EB0PARENT',
        fromMe: false,
      },
    };
    h.sendText.mockResolvedValue({
      providerMessageId: '3EB0REPLY',
      key: { remoteJid: '123456@lid', id: '3EB0REPLY', fromMe: true },
    });

    await sendMessageToConversation(db(), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'Thanks!',
      replyToMessageId: 'parent-row-1',
    });

    expect(h.sendText).toHaveBeenCalledWith({
      to: '123456@lid',
      text: 'Thanks!',
      contextMessageId: '3EB0PARENT',
      contextKey: {
        remoteJid: '123456@lid',
        id: '3EB0PARENT',
        fromMe: false,
      },
    });
  });

  it('sends without quote context and warns when the reply target has no provider message_id', async () => {
    h.parentMessage = {
      message_id: null,
      conversation_id: 'cv-1',
      sender_type: 'agent',
      whatsapp_message_key: null,
    };
    h.sendText.mockResolvedValue({
      providerMessageId: '3EB0REPLY',
      key: { remoteJid: '123456@lid', id: '3EB0REPLY', fromMe: true },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await sendMessageToConversation(db(), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'text',
      contentText: 'Thanks!',
      replyToMessageId: 'parent-row-1',
    });

    expect(result.whatsappMessageId).toBe('3EB0REPLY');
    expect(h.sendText).toHaveBeenCalledWith({
      to: '123456@lid',
      text: 'Thanks!',
      contextMessageId: undefined,
      contextKey: undefined,
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('reply target has no provider message_id')
    );
    warn.mockRestore();
  });

  it('maps a Baileys transport failure to a typed SendMessageError', async () => {
    const { BaileysTransportError } = await import('./transport-baileys');
    h.sendText.mockRejectedValue(
      new BaileysTransportError('not_connected', 'session disconnected', 503)
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      sendMessageToConversation(db(), 'acct-1', {
        conversationId: 'cv-1',
        messageType: 'text',
        contentText: 'Hi',
      })
    ).rejects.toBeInstanceOf(SendMessageError);
    await expect(
      sendMessageToConversation(db(), 'acct-1', {
        conversationId: 'cv-1',
        messageType: 'text',
        contentText: 'Hi',
      })
    ).rejects.toMatchObject({ code: 'whatsapp_not_connected', status: 503 });
  });
});
