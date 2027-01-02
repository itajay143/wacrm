import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  afterCallbacks: [] as Array<() => unknown>,
  resolveConversationByPhone: vi.fn(),
  sendMessageToConversation: vi.fn(),
  dispatchWebhookEvent: vi.fn(),
  supabase: { __client: true },
}));

vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (callback: () => unknown) => {
    mocks.afterCallbacks.push(callback);
  },
}));

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: vi.fn(async () => ({
    supabase: mocks.supabase,
    accountId: 'account-1',
  })),
}));

vi.mock('@/lib/whatsapp/resolve-conversation', () => ({
  resolveConversationByPhone: mocks.resolveConversationByPhone,
}));

vi.mock('@/lib/whatsapp/send-message', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/whatsapp/send-message')>()),
  sendMessageToConversation: mocks.sendMessageToConversation,
}));

vi.mock('@/lib/webhooks/deliver', () => ({
  dispatchWebhookEvent: mocks.dispatchWebhookEvent,
}));

import { SendMessageError } from '@/lib/whatsapp/send-message';
import { POST } from './route';

function sendRequest() {
  return new Request('https://x.test/api/v1/messages', {
    method: 'POST',
    body: JSON.stringify({ to: '+14155550123', text: 'Hi', name: 'Jane' }),
  });
}

beforeEach(() => {
  mocks.afterCallbacks = [];
  mocks.resolveConversationByPhone.mockReset();
  mocks.sendMessageToConversation.mockReset();
  mocks.dispatchWebhookEvent.mockReset();
  mocks.sendMessageToConversation.mockResolvedValue({
    messageId: 'm1',
    whatsappMessageId: 'wamid.1',
  });
});

describe('POST /api/v1/messages', () => {
  it('dispatches conversation.created when the API opens a new conversation', async () => {
    mocks.resolveConversationByPhone.mockResolvedValue({
      conversationId: 'cv1',
      contactId: 'c1',
      contactCreated: true,
      conversationCreated: true,
    });

    const res = await POST(sendRequest());
    expect(res.status).toBe(201);

    expect(mocks.afterCallbacks).toHaveLength(1);
    await mocks.afterCallbacks[0]();
    expect(mocks.dispatchWebhookEvent).toHaveBeenCalledWith(
      mocks.supabase,
      'account-1',
      'conversation.created',
      { conversation_id: 'cv1', contact_id: 'c1' }
    );
  });

  it('does not dispatch conversation.created for an existing conversation', async () => {
    mocks.resolveConversationByPhone.mockResolvedValue({
      conversationId: 'cv1',
      contactId: 'c1',
      contactCreated: false,
      conversationCreated: false,
    });

    const res = await POST(sendRequest());
    expect(res.status).toBe(201);
    expect(mocks.afterCallbacks).toHaveLength(0);
    expect(mocks.dispatchWebhookEvent).not.toHaveBeenCalled();
  });

  it('returns the provider message id unchanged, whatever its format', async () => {
    // The contract is provider-neutral: a WhatsApp Web (Baileys) key id
    // must pass through the response exactly like a Meta wamid does.
    mocks.resolveConversationByPhone.mockResolvedValue({
      conversationId: 'cv1',
      contactId: 'c1',
      contactCreated: false,
      conversationCreated: false,
    });
    mocks.sendMessageToConversation.mockResolvedValue({
      messageId: 'm1',
      whatsappMessageId: '3EB0ABC123DEF',
    });

    const res = await POST(sendRequest());
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data.whatsapp_message_id).toBe('3EB0ABC123DEF');
  });

  it.each([
    ['whatsapp_provider_unavailable', 503],
    ['whatsapp_not_configured', 400],
    ['send_failed', 502],
    ['template_malformed', 500],
    ['whatsapp_not_connected', 503],
    ['baileys_error', 409],
    ['baileys_error', 502],
    ['baileys_unsupported', 501],
    ['db_error', 500],
    ['bad_request', 400],
    ['not_found', 404],
  ])('maps the %s domain error to HTTP %i in the envelope', async (code, status) => {
    mocks.resolveConversationByPhone.mockResolvedValue({
      conversationId: 'cv1',
      contactId: 'c1',
      contactCreated: false,
      conversationCreated: false,
    });
    mocks.sendMessageToConversation.mockRejectedValue(
      new SendMessageError(code, 'provider said no', status)
    );

    const res = await POST(sendRequest());
    expect(res.status).toBe(status);
    const body = await res.json();
    expect(body).toEqual({ error: { code, message: 'provider said no' } });
  });

  it('rejects an invalid message shape before creating a contact or conversation', async () => {
    const res = await POST(
      new Request('https://x.test/api/v1/messages', {
        method: 'POST',
        body: JSON.stringify({ to: '+14155550123', type: 'text' }),
      })
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('bad_request');
    expect(mocks.resolveConversationByPhone).not.toHaveBeenCalled();
    expect(mocks.sendMessageToConversation).not.toHaveBeenCalled();
  });

  it('rejects a malformed reply_to_message_id before creating a contact or conversation', async () => {
    for (const reply of ['not-a-uuid', 42]) {
      const res = await POST(
        new Request('https://x.test/api/v1/messages', {
          method: 'POST',
          body: JSON.stringify({
            to: '+14155550123',
            type: 'text',
            text: 'Hi',
            reply_to_message_id: reply,
          }),
        })
      );
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error.code).toBe('bad_request');
      expect(body.error.message).toContain('reply_to_message_id');
    }
    expect(mocks.resolveConversationByPhone).not.toHaveBeenCalled();
    expect(mocks.sendMessageToConversation).not.toHaveBeenCalled();
    expect(mocks.afterCallbacks).toHaveLength(0);
  });

  it('forwards a valid reply_to_message_id UUID to the send core', async () => {
    const parentId = '3f2b8c1e-9a4d-4e2f-b6a1-0c9d8e7f6a5b';
    mocks.resolveConversationByPhone.mockResolvedValue({
      conversationId: 'cv1',
      contactId: 'c1',
      contactCreated: false,
      conversationCreated: false,
    });
    const res = await POST(
      new Request('https://x.test/api/v1/messages', {
        method: 'POST',
        body: JSON.stringify({
          to: '+14155550123',
          type: 'text',
          text: 'Replying',
          reply_to_message_id: parentId,
        }),
      })
    );
    expect(res.status).toBe(201);
    expect(mocks.sendMessageToConversation).toHaveBeenCalledWith(
      mocks.supabase,
      'account-1',
      expect.objectContaining({ replyToMessageId: parentId })
    );
  });
});
