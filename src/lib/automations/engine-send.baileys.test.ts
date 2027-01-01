import { beforeEach, describe, expect, it, vi } from 'vitest';

// ============================================================
// Automation sends on WhatsApp Web (Baileys): local template
// rendering + persisting the returned message key.
// ============================================================

const h = vi.hoisted(() => ({
  inserted: [] as Record<string, unknown>[],
  sent: [] as { method: string; args: Record<string, unknown> }[],
  templates: [] as unknown[],
  contact: {
    id: 'ct-1',
    phone: '',
    wa_user_id: null,
    wa_jid: null,
    wa_lid: '123456789012345@lid',
  } as Record<string, unknown>,
  config: {
    provider: 'baileys',
    phone_number_id: null,
    access_token: null,
  } as Record<string, unknown>,
  transport: {
    provider: 'baileys',
    sendText: vi.fn(),
    sendTemplate: vi.fn(),
  },
  lastInboundAt: new Date().toISOString() as string | null,
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => v,
  isLegacyFormat: () => false,
}));

vi.mock('@/lib/whatsapp/transport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/whatsapp/transport')>();
  return {
    ...actual,
    getTransport: vi.fn(async () => h.transport),
  };
});

vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from(table: string) {
      const b: Record<string, unknown> = {};
      b.select = () => b;
      b.eq = () => b;
      b.update = () => b;
      b.insert = (row: Record<string, unknown>) => {
        if (table === 'messages') h.inserted.push(row);
        return b;
      };
      b.maybeSingle = async () => {
        if (table === 'contacts') return { data: h.contact, error: null };
        if (table === 'conversations')
          return { data: { id: 'conv-1', last_inbound_at: h.lastInboundAt }, error: null };
        return { data: null, error: null };
      };
      b.single = async () => {
        if (table === 'whatsapp_config') return { data: h.config, error: null };
        return { data: null, error: null };
      };
      b.then = (resolve: (r: { data: unknown; error: null }) => unknown) =>
        resolve({
          data: table === 'message_templates' ? h.templates : null,
          error: null,
        });
      return b;
    },
  }),
}));

import { engineSendTemplate, engineSendText } from './engine-send';

const ARGS = {
  accountId: 'acct-1',
  userId: 'user-1',
  conversationId: 'conv-1',
  contactId: 'ct-1',
};

const KEY = {
  remoteJid: '123456789012345@lid',
  id: 'BAE5AUTO1',
  fromMe: true,
};

const TEMPLATE_ROW = {
  id: 'tpl-1',
  user_id: 'user-1',
  name: 'order_update',
  category: 'Utility',
  language: 'en_US',
  body_text: 'Hi {{1}}, your order shipped.',
  source: 'local',
  created_at: '2026-01-01T00:00:00Z',
};

beforeEach(() => {
  h.lastInboundAt = new Date().toISOString();
  h.inserted = [];
  h.sent = [];
  h.templates = [];
  h.contact = {
    id: 'ct-1',
    phone: '',
    wa_user_id: null,
    wa_jid: null,
    wa_lid: '123456789012345@lid',
  };
  h.config = { provider: 'baileys', phone_number_id: null, access_token: null };
  h.transport.provider = 'baileys';
  h.transport.sendText = vi.fn(async (args: Record<string, unknown>) => {
    h.sent.push({ method: 'sendText', args });
    return { providerMessageId: KEY.id, key: KEY };
  });
  h.transport.sendTemplate = vi.fn(async (args: Record<string, unknown>) => {
    h.sent.push({ method: 'sendTemplate', args });
    return { providerMessageId: KEY.id, key: KEY };
  });
});

describe('automation engine sends — Baileys', () => {
  it('sends text to a LID-only contact and persists the key', async () => {
    await engineSendText({ ...ARGS, text: 'Automation says hi' });

    expect(h.sent[0]).toEqual({
      method: 'sendText',
      args: { to: '123456789012345@lid', text: 'Automation says hi' },
    });
    expect(h.inserted[0]).toMatchObject({
      content_type: 'text',
      message_id: KEY.id,
      provider: 'baileys',
      whatsapp_message_key: KEY,
    });
  });

  it('renders the local template row and persists the key', async () => {
    h.templates = [TEMPLATE_ROW];

    await engineSendTemplate({
      ...ARGS,
      templateName: 'order_update',
      language: 'en_US',
      params: ['Ada'],
    });

    expect(h.sent[0].method).toBe('sendTemplate');
    expect(h.sent[0].args).toMatchObject({
      to: '123456789012345@lid',
      templateName: 'order_update',
      template: TEMPLATE_ROW,
      params: ['Ada'],
    });
    expect(h.inserted[0]).toMatchObject({
      content_type: 'template',
      content_text: 'Hi Ada, your order shipped.',
      template_name: 'order_update',
      provider: 'baileys',
      whatsapp_message_key: KEY,
    });
  });

  it('persists every part key/id for a multi-part template send', async () => {
    h.templates = [TEMPLATE_ROW];
    const part1 = {
      remoteJid: '123456789012345@lid',
      id: 'PART-1',
      fromMe: true,
    };
    const part2 = {
      remoteJid: '123456789012345@lid',
      id: 'PART-2',
      fromMe: true,
    };
    h.transport.sendTemplate = vi.fn(async (args: Record<string, unknown>) => {
      h.sent.push({ method: 'sendTemplate', args });
      return {
        providerMessageId: 'PART-1',
        key: part1,
        parts: [
          { providerMessageId: 'PART-1', key: part1, timestamp: 1_700_000_200 },
          { providerMessageId: 'PART-2', key: part2, timestamp: 1_700_000_201 },
        ],
      };
    });

    await engineSendTemplate({
      ...ARGS,
      templateName: 'order_update',
      language: 'en_US',
      params: ['Ada'],
    });

    expect(h.inserted[0]).toMatchObject({
      message_id: 'PART-1',
      whatsapp_message_key: part1,
      whatsapp_message_parts: [
        { providerMessageId: 'PART-1', key: part1, timestamp: 1_700_000_200 },
        { providerMessageId: 'PART-2', key: part2, timestamp: 1_700_000_201 },
      ],
    });
  });

  it('persists the template quick-reply interactive payload on Baileys sends', async () => {
    h.templates = [
      {
        ...TEMPLATE_ROW,
        buttons: [{ type: 'QUICK_REPLY', text: 'Track order' }],
      },
    ];

    await engineSendTemplate({
      ...ARGS,
      templateName: 'order_update',
      language: 'en_US',
      params: ['Ada'],
    });

    expect(h.inserted[0]).toMatchObject({
      content_type: 'template',
      interactive_payload: {
        kind: 'buttons',
        body: 'Hi Ada, your order shipped.',
        buttons: [{ id: 'quick_reply_1', title: 'Track order' }],
      },
    });
  });

  it('rejects missing body / header / button values before sending', async () => {
    h.templates = [
      {
        ...TEMPLATE_ROW,
        header_type: 'text',
        header_content: 'Hi {{1}}',
        buttons: [{ type: 'URL', text: 'Shop', url: 'https://x.test/{{1}}' }],
      },
    ];

    await expect(
      engineSendTemplate({
        ...ARGS,
        templateName: 'order_update',
        language: 'en_US',
        params: [],
      }),
    ).rejects.toThrow(/\{\{1\}\}.*Shop/);
    expect(h.transport.sendTemplate).not.toHaveBeenCalled();
    expect(h.inserted).toHaveLength(0);
  });

  it('forwards header text and button params to the Baileys transport', async () => {
    h.templates = [
      {
        ...TEMPLATE_ROW,
        header_type: 'text',
        header_content: 'Hi {{1}}',
        buttons: [{ type: 'URL', text: 'Shop', url: 'https://x.test/{{1}}' }],
      },
    ];

    await engineSendTemplate({
      ...ARGS,
      templateName: 'order_update',
      language: 'en_US',
      params: ['Ada'],
      messageParams: {
        headerText: 'Welcome',
        buttonParams: { 0: 'summer' },
      },
    });

    expect(h.transport.sendTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        templateName: 'order_update',
        params: ['Ada'],
        messageParams: {
          headerText: 'Welcome',
          buttonParams: { 0: 'summer' },
        },
      }),
    );
  });

  it('fails before calling the transport when the local template row is missing', async () => {
    await expect(
      engineSendTemplate({
        ...ARGS,
        templateName: 'missing_template',
        language: 'en_US',
        params: [],
      }),
    ).rejects.toThrow();
    expect(h.transport.sendTemplate).not.toHaveBeenCalled();
    expect(h.inserted).toHaveLength(0);
  });
});

describe('automation engine sends — 24-hour guardrail', () => {
  it('rejects free-form text outside the window but still allows templates', async () => {
    h.lastInboundAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    await expect(
      engineSendText({ ...ARGS, text: 'Too late' }),
    ).rejects.toThrow(/24-hour customer service window/);
    expect(h.sent).toHaveLength(0);

    h.templates = [{ ...TEMPLATE_ROW, account_id: 'acct-1' }];
    await engineSendTemplate({
      ...ARGS,
      templateName: 'order_update',
      language: 'en_US',
      params: ['Ada'],
    });
    expect(h.sent[0]).toMatchObject({ method: 'sendTemplate' });
  });
});
