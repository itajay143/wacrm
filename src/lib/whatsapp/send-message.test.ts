import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  sendMessageToConversation,
  SendMessageError,
  type SendMessageParams,
} from './send-message';

// A db that explodes if touched — these tests cover the param
// validation that MUST short-circuit before any query runs.
function noDb(): SupabaseClient {
  return {
    from() {
      throw new Error('db should not be queried for invalid params');
    },
  } as unknown as SupabaseClient;
}

async function expectSendError(
  params: SendMessageParams,
  status: number,
  messageMatch?: RegExp
) {
  await expect(
    sendMessageToConversation(noDb(), 'acct-1', params)
  ).rejects.toBeInstanceOf(SendMessageError);
  await sendMessageToConversation(noDb(), 'acct-1', params).catch(
    (e: SendMessageError) => {
      expect(e.status).toBe(status);
      if (messageMatch) expect(e.message).toMatch(messageMatch);
    }
  );
}

describe('sendMessageToConversation — param validation (pre-DB)', () => {
  const base = { conversationId: 'cv-1' };

  it('requires conversation_id and message_type', async () => {
    await expectSendError({ conversationId: '', messageType: 'text' }, 400);
    await expectSendError({ conversationId: 'cv-1', messageType: '' }, 400);
  });

  it('rejects an unsupported message_type', async () => {
    await expectSendError(
      { ...base, messageType: 'carrier-pigeon' },
      400,
      /Unsupported message_type/
    );
  });

  it('requires content_text for text messages', async () => {
    await expectSendError(
      { ...base, messageType: 'text' },
      400,
      /content_text is required/
    );
  });

  it('requires template_name for template messages', async () => {
    await expectSendError(
      { ...base, messageType: 'template' },
      400,
      /template_name is required/
    );
  });

  it('requires media_url for media kinds', async () => {
    for (const kind of ['image', 'video', 'document', 'audio']) {
      await expectSendError(
        { ...base, messageType: kind },
        400,
        /media_url is required/
      );
    }
  });

  it('rejects an over-long media caption (non-audio)', async () => {
    await expectSendError(
      {
        ...base,
        messageType: 'image',
        mediaUrl: 'https://x/y.jpg',
        contentText: 'a'.repeat(1025),
      },
      400,
      /1024-character limit/
    );
  });

  it('requires a valid interactive payload for interactive messages', async () => {
    // Missing payload entirely.
    await expectSendError(
      { ...base, messageType: 'interactive' },
      400,
      /payload is required/
    );
    // Too many buttons.
    await expectSendError(
      {
        ...base,
        messageType: 'interactive',
        interactivePayload: {
          kind: 'buttons',
          body: 'Pick one',
          buttons: [
            { id: 'a', title: 'A' },
            { id: 'b', title: 'B' },
            { id: 'c', title: 'C' },
            { id: 'd', title: 'D' },
          ],
        },
      },
      400,
      /at most 3 buttons/
    );
    // Over-long button title.
    await expectSendError(
      {
        ...base,
        messageType: 'interactive',
        interactivePayload: {
          kind: 'buttons',
          body: 'Pick one',
          buttons: [{ id: 'a', title: 'x'.repeat(21) }],
        },
      },
      400,
      /20-character limit/
    );
  });

  it('allows a long "caption" on audio (audio carries none) — so it reaches the DB', async () => {
    // Audio is exempt from the caption cap, so validation passes and we
    // proceed to the conversation lookup — proven by the stub throwing.
    const spy = vi.fn(() => {
      throw new Error('reached DB');
    });
    const db = { from: spy } as unknown as SupabaseClient;
    await expect(
      sendMessageToConversation(db, 'acct-1', {
        ...base,
        messageType: 'audio',
        mediaUrl: 'https://x/y.ogg',
        contentText: 'a'.repeat(2000),
      })
    ).rejects.toThrow('reached DB');
    expect(spy).toHaveBeenCalledWith('conversations');
  });
});

describe('SendMessageError', () => {
  it('carries a machine code and an HTTP status', () => {
    const e = new SendMessageError('baileys_error', 'boom', 502);
    expect(e.code).toBe('baileys_error');
    expect(e.status).toBe(502);
    expect(e).toBeInstanceOf(Error);
  });
});

// ============================================================
// Full send path — what actually lands in `messages` (issue #483).
// ============================================================

const h = vi.hoisted(() => ({
  sendText: vi.fn(async () => ({ providerMessageId: 'wamid.text' })),
  sendTemplate: vi.fn(async () => ({ providerMessageId: 'wamid.1' })),
  sendMedia: vi.fn(async () => ({ providerMessageId: 'wamid.media' })),
  sendInteractiveButtons: vi.fn(async () => ({ providerMessageId: 'wamid.btn' })),
  sendInteractiveList: vi.fn(async () => ({ providerMessageId: 'wamid.list' })),
}));

vi.mock('@/lib/whatsapp/transport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./transport')>();
  return {
    ...actual,
    getTransport: vi.fn(async () => ({ provider: 'baileys', ...h })),
  };
});

const adminConfig = vi.hoisted(() => ({
  enforce24hWindow: undefined as boolean | undefined,
}));
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      const b: Record<string, unknown> = {};
      b.select = () => b;
      b.eq = () => b;
      b.update = () => b;
      b.single = async () =>
        table === 'whatsapp_config'
          ? {
              data: {
                id: 'cfg-1',
                provider: 'baileys',
                ...(adminConfig.enforce24hWindow !== undefined
                  ? { enforce_24h_window: adminConfig.enforce24hWindow }
                  : {}),
              },
              error: null,
            }
          : { data: null, error: null };
      b.maybeSingle = async () => ({ data: null, error: null });
      b.then = (resolve: (v: unknown) => unknown) => resolve({ error: null });
      return b;
    },
  }),
}));

const applyPendingMessageStatuses = vi.hoisted(() => vi.fn(async () => []));
vi.mock('@/lib/whatsapp/message-status-sync', () => ({
  applyPendingMessageStatuses,
}));

interface CapturedWrites {
  message?: Record<string, unknown>;
  conversation?: Record<string, unknown>;
}

/**
 * Supabase fake covering the tables the send path touches. Each table
 * gets a builder that is both chainable and awaitable, so the same
 * object serves `.single()` lookups and the bare `select().eq().eq()`
 * the template resolver uses.
 */
function sendPathDb(
  templateRows: unknown[],
  captured: CapturedWrites,
  contact: Record<string, unknown> = { id: 'ct-1', phone: '+15551234567' },
  configOverrides: Record<string, unknown> = {},
  conversationOverrides: Record<string, unknown> = {}
): SupabaseClient {
  const conversation = {
    id: 'cv-1',
    contact,
    last_inbound_at: new Date().toISOString(),
    ...conversationOverrides,
  };
  const config = {
    id: 'cfg-1',
    provider: 'baileys',
    ...configOverrides,
  };

  return {
    from(table: string) {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        insert: (row: Record<string, unknown>) => {
          if (table === 'messages') captured.message = row;
          return builder;
        },
        update: (row: Record<string, unknown>) => {
          if (table === 'conversations') captured.conversation = row;
          return builder;
        },
        maybeSingle: async () => ({ data: null, error: null }),
        single: async () => {
          if (table === 'conversations') {
            return { data: conversation, error: null };
          }
          if (table === 'whatsapp_config') return { data: config, error: null };
          if (table === 'messages') {
            return { data: { id: 'msg-1' }, error: null };
          }
          return { data: null, error: null };
        },
        // Bare-await result — only message_templates is read this way.
        then: (resolve: (r: { data: unknown[]; error: null }) => unknown) =>
          resolve({
            data: table === 'message_templates' ? templateRows : [],
            error: null,
          }),
      };
      return builder;
    },
  } as unknown as SupabaseClient;
}

const TEMPLATE_ROW = {
  id: 'tpl-1',
  user_id: 'u-1',
  name: 'order_update',
  category: 'Utility',
  language: 'en',
  body_text: 'Your order {{1}} ships on {{2}}',
  source: 'local',
  created_at: '2026-01-01T00:00:00Z',
};

describe('sendMessageToConversation — template persistence (#483)', () => {
  it('stores the substituted body when the caller sends no text', async () => {
    const captured: CapturedWrites = {};
    const result = await sendMessageToConversation(
      sendPathDb([TEMPLATE_ROW], captured),
      'acct-1',
      {
        conversationId: 'cv-1',
        messageType: 'template',
        templateName: 'order_update',
        templateParams: ['A123', 'Friday'],
      }
    );

    expect(result.whatsappMessageId).toBe('wamid.1');
    // Was NULL before the fix — the Inbox rendered an empty bubble.
    expect(captured.message?.content_text).toBe(
      'Your order A123 ships on Friday'
    );
    expect(captured.message?.template_name).toBe('order_update');
    // …and the conversation-list preview reads the body, not '[template]'.
    expect(captured.conversation?.last_message_text).toBe(
      'Your order A123 ships on Friday'
    );
  });

  it('records which teammate sent the message', async () => {
    const captured: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], captured), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'template',
      templateName: 'order_update',
      templateMessageParams: { body: ['A1', 'Friday'] },
      senderId: 'user-42',
    });
    expect(captured.message?.sender_id).toBe('user-42');
  });

  it('leaves sender_id empty when no teammate is known', async () => {
    const captured: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], captured), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'template',
      templateName: 'order_update',
      templateMessageParams: { body: ['A1', 'Friday'] },
    });
    expect(captured.message?.sender_id).toBeNull();
  });

  it('reads body values out of the structured params shape too', async () => {
    const captured: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], captured), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'template',
      templateName: 'order_update',
      templateMessageParams: { body: ['B456', 'Monday'] },
    });
    expect(captured.message?.content_text).toBe(
      'Your order B456 ships on Monday'
    );
  });

  it("does not override the composer's pre-rendered text", async () => {
    const captured: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], captured), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'template',
      templateName: 'order_update',
      templateParams: ['A123', 'Friday'],
      contentText: 'rendered by the composer',
    });
    expect(captured.message?.content_text).toBe('rendered by the composer');
  });

  it("sends the local row's language when the caller names none", async () => {
    h.sendTemplate.mockClear();
    const captured: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], captured), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'template',
      templateName: 'order_update',
      templateParams: ['A123', 'Friday'],
    });
    // Previously pinned to 'en_US', which matched no row.
    expect(
      (h.sendTemplate.mock.calls[0] as unknown as [{ language: string }])[0]
        .language
    ).toBe('en');
  });

  it('rejects a template send when the account has no local template row', async () => {
    const captured: CapturedWrites = {};
    await expect(
      sendMessageToConversation(sendPathDb([], captured), 'acct-1', {
        conversationId: 'cv-1',
        messageType: 'template',
        templateName: 'never_synced',
        templateParams: ['A123'],
      })
    ).rejects.toMatchObject({ code: 'template_not_found', status: 400 });
    expect(captured.message).toBeUndefined();
  });

  it('stores the header image so the Inbox can render it (#655)', async () => {
    const captured: CapturedWrites = {};
    await sendMessageToConversation(
      sendPathDb(
        [
          {
            ...TEMPLATE_ROW,
            header_type: 'image',
            header_media_url: 'https://cdn.example.com/banner.png',
          },
        ],
        captured
      ),
      'acct-1',
      {
        conversationId: 'cv-1',
        messageType: 'template',
        templateName: 'order_update',
        templateParams: ['A123', 'Friday'],
      }
    );
    expect(captured.message?.media_url).toBe(
      'https://cdn.example.com/banner.png'
    );
  });

  it('stores the resolved text header so the Inbox bubble has no raw {{1}}', async () => {
    const captured: CapturedWrites = {};
    await sendMessageToConversation(
      sendPathDb(
        [
          {
            ...TEMPLATE_ROW,
            header_type: 'text',
            header_content: 'Order {{1}} update',
          },
        ],
        captured
      ),
      'acct-1',
      {
        conversationId: 'cv-1',
        messageType: 'template',
        templateName: 'order_update',
        templateMessageParams: {
          body: ['A123', 'Friday'],
          headerText: 'A123',
        },
      }
    );
    expect(captured.message?.template_header_text).toBe('Order A123 update');
    expect(captured.message?.media_url).toBeNull();
  });

  it('stores no media for a template without a media header', async () => {
    const captured: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], captured), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'template',
      templateName: 'order_update',
      templateParams: ['A123', 'Friday'],
      mediaUrl: 'https://cdn.example.com/ignored.png',
    });
    expect(captured.message?.media_url).toBeNull();
  });
});

// ============================================================
// Send target resolution (phone / WhatsApp Web JID / legacy BSUID)
//
// WhatsApp Web addresses contacts by phone number or JID/LID. A legacy
// Meta BSUID is not an addressable target any more: a BSUID-only contact
// fails with a clear 400 until the data migration resolves it.
// ============================================================

const BSUID = 'US.13491208655302741918';

describe('sendMessageToConversation — recipient resolution', () => {
  it('sends to the phone number when the contact has one', async () => {
    const captured: CapturedWrites = {};
    h.sendText.mockClear();

    await sendMessageToConversation(
      sendPathDb([], captured, {
        id: 'ct-1',
        phone: '+15551234567',
        wa_user_id: BSUID,
      }),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
    );

    expect(h.sendText).toHaveBeenCalledWith(
      expect.objectContaining({ to: '15551234567' })
    );
  });

  it('sends to the stored WhatsApp Web JID when the contact has no phone', async () => {
    const captured: CapturedWrites = {};
    h.sendText.mockClear();

    await sendMessageToConversation(
      sendPathDb([], captured, {
        id: 'ct-1',
        phone: '',
        wa_user_id: BSUID,
        wa_jid: '15551234567@s.whatsapp.net',
      }),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
    );

    expect(h.sendText).toHaveBeenCalledWith(
      expect.objectContaining({ to: '15551234567@s.whatsapp.net' })
    );
  });

  it('sends to the stored LID when the contact only has a LID', async () => {
    const captured: CapturedWrites = {};
    h.sendText.mockClear();

    await sendMessageToConversation(
      sendPathDb([], captured, {
        id: 'ct-1',
        phone: '',
        wa_lid: '123456789012345@lid',
      }),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
    );

    expect(h.sendText).toHaveBeenCalledWith(
      expect.objectContaining({ to: '123456789012345@lid' })
    );
  });

  it('400s for a BSUID-only contact with no phone or WhatsApp Web address', async () => {
    const captured: CapturedWrites = {};
    await expect(
      sendMessageToConversation(
        sendPathDb([], captured, { id: 'ct-1', phone: '', wa_user_id: BSUID }),
        'acct-1',
        { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
      )
    ).rejects.toThrow(/no phone number or WhatsApp address/);
  });

  it('400s when the contact has neither a usable phone nor a JID', async () => {
    const captured: CapturedWrites = {};
    await expect(
      sendMessageToConversation(
        sendPathDb([], captured, { id: 'ct-1', phone: '' }),
        'acct-1',
        { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
      )
    ).rejects.toThrow(/no phone number or WhatsApp address/);
  });
});

describe('sendMessageToConversation — statuses that beat the insert', () => {
  it('applies any status delivered before the row existed', async () => {
    applyPendingMessageStatuses.mockClear();

    await sendMessageToConversation(
      sendPathDb([], {}, { id: 'ct-1', phone: '+15551234567' }),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
    );

    expect(applyPendingMessageStatuses).toHaveBeenCalledTimes(1);
    expect(applyPendingMessageStatuses).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
      'wamid.text'
    );
  });
});

describe('sendMessageToConversation — server-side 24-hour guardrail', () => {
  const OLD = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();

  it('rejects a free-form send outside the window with 403 window_expired', async () => {
    h.sendText.mockClear();
    const captured: CapturedWrites = {};
    await expect(
      sendMessageToConversation(
        sendPathDb([], captured, undefined, {}, { last_inbound_at: OLD }),
        'acct-1',
        { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
      )
    ).rejects.toMatchObject({
      code: 'window_expired',
      status: 403,
      message: expect.stringContaining('24-hour customer service window'),
    });
    expect(h.sendText).not.toHaveBeenCalled();
    expect(captured.message).toBeUndefined();
  });

  it('treats a conversation with no inbound message as expired', async () => {
    const captured: CapturedWrites = {};
    await expect(
      sendMessageToConversation(
        sendPathDb([], captured, undefined, {}, { last_inbound_at: null }),
        'acct-1',
        { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
      )
    ).rejects.toMatchObject({ code: 'window_expired', status: 403 });
  });

  it('still allows templates outside the window', async () => {
    const captured: CapturedWrites = {};
    const result = await sendMessageToConversation(
      sendPathDb([TEMPLATE_ROW], captured, undefined, {}, { last_inbound_at: OLD }),
      'acct-1',
      {
        conversationId: 'cv-1',
        messageType: 'template',
        templateName: 'order_update',
        templateParams: ['A123', 'Friday'],
      }
    );
    expect(result.whatsappMessageId).toBe('wamid.1');
  });

  it('honours the per-account guardrail switch', async () => {
    adminConfig.enforce24hWindow = false;
    h.sendText.mockClear();
    const captured: CapturedWrites = {};
    const result = await sendMessageToConversation(
      sendPathDb(
        [],
        captured,
        { id: 'ct-1', phone: '+15551234567' },
        { enforce_24h_window: false },
        { last_inbound_at: OLD }
      ),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'text', contentText: 'hello' }
    );
    expect(result.whatsappMessageId).toBe('wamid.text');
    expect(h.sendText).toHaveBeenCalled();
    adminConfig.enforce24hWindow = undefined;
  });
});
