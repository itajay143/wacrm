import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  sendMessageToConversation,
  SendMessageError,
  type SendMessageParams,
} from './send-message';
import { decrypt, isLegacyFormat } from './encryption';

afterEach(() => {
  adminConfig.provider = undefined;
  adminConfig.enforce24hWindow = undefined;
  vi.mocked(isLegacyFormat).mockReset().mockReturnValue(false);
  vi.mocked(decrypt).mockReset().mockImplementation((v: string) => v);
});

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
    const e = new SendMessageError('meta_error', 'boom', 502);
    expect(e.code).toBe('meta_error');
    expect(e.status).toBe(502);
    expect(e).toBeInstanceOf(Error);
  });
});

// ============================================================
// Full send path — what actually lands in `messages` (issue #483).
// ============================================================

const sendTemplateMessage = vi.fn(async () => ({ messageId: 'wamid.1' }));

// Stub only the senders — the module also exports INTERACTIVE_LIMITS,
// which `interactive.ts` needs for the payload validation covered above.
vi.mock('@/lib/whatsapp/meta-api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendTextMessage: vi.fn(async () => ({ messageId: 'wamid.text' })),
  sendTemplateMessage: (...args: unknown[]) =>
    (sendTemplateMessage as unknown as (...a: unknown[]) => unknown)(...args),
  sendMediaMessage: vi.fn(async () => ({ messageId: 'wamid.media' })),
  sendInteractiveButtons: vi.fn(async () => ({ messageId: 'wamid.btn' })),
  sendInteractiveList: vi.fn(async () => ({ messageId: 'wamid.list' })),
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn((v: string) => v),
  encrypt: vi.fn((v: string) => v),
  isLegacyFormat: vi.fn(() => false),
}));

const workerSendMock = vi.hoisted(() =>
  vi.fn(async () => ({
    providerMessageId: 'OUT-W',
    key: { remoteJid: '15551234567@s.whatsapp.net', id: 'OUT-W', fromMe: true },
    timestamp: 1_700_000_200,
  }))
);
vi.mock('./worker-client', () => ({
  workerSend: workerSendMock,
  WorkerClientError: class WorkerClientError extends Error {
    code: string;
    httpStatus: number;
    failure = null;
    action = null;
    retryable = null;
    constructor(code: string, message: string, httpStatus: number) {
      super(message);
      this.code = code;
      this.httpStatus = httpStatus;
    }
  },
  WorkerUnavailableError: class WorkerUnavailableError extends Error {},
}));

const adminConfig = vi.hoisted(() => ({
  provider: undefined as string | undefined,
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
                phone_number_id: 'pn-1',
                access_token: 'token',
                ...(adminConfig.provider ? { provider: adminConfig.provider } : {}),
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
    phone_number_id: 'pn-1',
    access_token: 'token',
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
    sendTemplateMessage.mockClear();
    const captured: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([TEMPLATE_ROW], captured), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'template',
      templateName: 'order_update',
      templateParams: ['A123', 'Friday'],
    });
    // Previously pinned to 'en_US', which matched no row and made Meta
    // reject the send as a missing translation.
    expect(
      (sendTemplateMessage.mock.calls[0] as unknown as [{ language: string }])[0]
        .language
    ).toBe('en');
  });

  it('leaves content_text null when the account has no local template row', async () => {
    const captured: CapturedWrites = {};
    await sendMessageToConversation(sendPathDb([], captured), 'acct-1', {
      conversationId: 'cv-1',
      messageType: 'template',
      templateName: 'never_synced',
      templateParams: ['A123'],
    });
    // Nothing to render from — the bubble falls back to the template
    // name rather than inventing a body.
    expect(captured.message?.content_text).toBeNull();
    expect(captured.conversation?.last_message_text).toBe('[template]');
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
// Business-scoped user IDs (issue #519)
//
// Meta withholds the phone number for a customer who has adopted a
// WhatsApp username, so their contact row carries only `wa_user_id`.
// The send path used to reject those outright with "Contact phone
// number not found" — the business could receive their messages but
// never answer them.
// ============================================================

const BSUID = 'US.13491208655302741918';

describe('sendMessageToConversation — BSUID recipients (#519)', () => {
  it('sends to the BSUID when the contact has no phone number', async () => {
    const captured: CapturedWrites = {};
    const { sendTextMessage } = await import('@/lib/whatsapp/meta-api');
    vi.mocked(sendTextMessage).mockClear();

    await sendMessageToConversation(
      sendPathDb([], captured, { id: 'ct-1', phone: '', wa_user_id: BSUID }),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
    );

    expect(vi.mocked(sendTextMessage)).toHaveBeenCalledWith(
      expect.objectContaining({ to: BSUID })
    );
  });

  it('still prefers the phone number when the contact has both', async () => {
    const captured: CapturedWrites = {};
    const { sendTextMessage } = await import('@/lib/whatsapp/meta-api');
    vi.mocked(sendTextMessage).mockClear();

    await sendMessageToConversation(
      sendPathDb([], captured, {
        id: 'ct-1',
        phone: '+15551234567',
        wa_user_id: BSUID,
      }),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
    );

    // Only the phone path supports the trunk-prefix variant retry, so
    // it wins whenever we have a usable number.
    expect(vi.mocked(sendTextMessage)).toHaveBeenCalledWith(
      expect.objectContaining({ to: '15551234567' })
    );
  });

  it('falls back to the BSUID when the stored phone is unusable', async () => {
    const captured: CapturedWrites = {};
    const { sendTextMessage } = await import('@/lib/whatsapp/meta-api');
    vi.mocked(sendTextMessage).mockClear();

    await sendMessageToConversation(
      sendPathDb([], captured, {
        id: 'ct-1',
        phone: 'not-a-number',
        wa_user_id: BSUID,
      }),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
    );

    expect(vi.mocked(sendTextMessage)).toHaveBeenCalledWith(
      expect.objectContaining({ to: BSUID })
    );
  });

  it('400s when the contact has neither a usable phone nor a BSUID', async () => {
    const captured: CapturedWrites = {};
    await expect(
      sendMessageToConversation(
        sendPathDb([], captured, { id: 'ct-1', phone: '' }),
        'acct-1',
        { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
      )
    ).rejects.toThrow(/no phone number or WhatsApp user ID/);
  });

  it('ignores a wa_user_id that is not BSUID-shaped', async () => {
    const captured: CapturedWrites = {};
    await expect(
      sendMessageToConversation(
        sendPathDb([], captured, {
          id: 'ct-1',
          phone: '',
          wa_user_id: 'garbage',
        }),
        'acct-1',
        { conversationId: 'cv-1', messageType: 'text', contentText: 'hi' }
      )
    ).rejects.toThrow(/no phone number or WhatsApp user ID/);
  });
});

describe('sendMessageToConversation — statuses that beat the insert', () => {
  it('applies any status Meta delivered before the row existed', async () => {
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


describe('sendMessageToConversation — Baileys provider and retained Meta token', () => {
  it('never decrypts a retained Meta access token on a Baileys send', async () => {
    adminConfig.provider = 'baileys';
    vi.mocked(isLegacyFormat).mockReturnValueOnce(true);
    vi.mocked(decrypt).mockClear();
    workerSendMock.mockClear();
    const captured: CapturedWrites = {};

    const result = await sendMessageToConversation(
      sendPathDb([], captured, { id: 'ct-1', phone: '+15551234567' }, { provider: 'baileys' }),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'text', contentText: 'hello' }
    );

    expect(result.whatsappMessageId).toBe('OUT-W');
    expect(workerSendMock).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'text', to: '15551234567', text: 'hello' })
    );
    expect(decrypt).not.toHaveBeenCalled();
  });

  it('swallows a legacy self-heal decrypt failure on Cloud API sends', async () => {
    adminConfig.provider = 'cloud_api';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(isLegacyFormat).mockReturnValueOnce(true);
    vi.mocked(decrypt)
      .mockImplementationOnce((v: string) => v)
      .mockImplementationOnce(() => {
        throw new Error('keyring unavailable');
      });
    const captured: CapturedWrites = {};

    const result = await sendMessageToConversation(
      sendPathDb([], captured, { id: 'ct-1', phone: '+15551234567' }, { provider: 'cloud_api' }),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'text', contentText: 'hello' }
    );

    expect(result.whatsappMessageId).toBe('wamid.text');
    expect(warn).toHaveBeenCalledWith(
      '[send-message] legacy access_token self-heal skipped:',
      'keyring unavailable'
    );
    warn.mockRestore();
  });

  it('returns template_not_found when a Baileys template has no local row', async () => {
    adminConfig.provider = 'baileys';
    workerSendMock.mockClear();
    const captured: CapturedWrites = {};
    await expect(
      sendMessageToConversation(
        sendPathDb([], captured, { id: 'ct-1', phone: '+15551234567' }, { provider: 'baileys' }),
        'acct-1',
        {
          conversationId: 'cv-1',
          messageType: 'template',
          templateName: 'missing_template',
        }
      )
    ).rejects.toMatchObject({ code: 'template_not_found', status: 400 });
    expect(workerSendMock).not.toHaveBeenCalled();
  });
});

describe('sendMessageToConversation — server-side 24-hour guardrail', () => {
  const OLD = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();

  it('rejects a free-form send outside the window with 403 window_expired', async () => {
    const { sendTextMessage } = await import('@/lib/whatsapp/meta-api');
    vi.mocked(sendTextMessage).mockClear();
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
    expect(vi.mocked(sendTextMessage)).not.toHaveBeenCalled();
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

  it('honours the Baileys per-account guardrail switch', async () => {
    adminConfig.provider = 'baileys';
    adminConfig.enforce24hWindow = false;
    workerSendMock.mockClear();
    const captured: CapturedWrites = {};
    const result = await sendMessageToConversation(
      sendPathDb(
        [],
        captured,
        { id: 'ct-1', phone: '+15551234567' },
        { provider: 'baileys', enforce_24h_window: false },
        { last_inbound_at: OLD }
      ),
      'acct-1',
      { conversationId: 'cv-1', messageType: 'text', contentText: 'hello' }
    );
    expect(result.whatsappMessageId).toBe('OUT-W');
    expect(workerSendMock).toHaveBeenCalled();
  });
});
