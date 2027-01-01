import { beforeEach, describe, expect, it, vi } from 'vitest';

// ============================================================
// Engine sends persist the Baileys message key.
//
// Quoting and reacting to a bot/flow message later needs the exact
// chat (PN vs LID) it went out on. The transport returns a
// `ProviderMessageKey` for Baileys; the engine must store it in
// `messages.whatsapp_message_key` (and leave Cloud API rows without
// the column, exactly as before).
// ============================================================

const h = vi.hoisted(() => ({
  inserted: [] as Record<string, unknown>[],
  sent: [] as { method: string; args: Record<string, unknown> }[],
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
    sendMedia: vi.fn(),
    sendInteractiveButtons: vi.fn(),
    sendInteractiveList: vi.fn(),
  },
  decryptThrows: false,
  lastInboundAt: new Date().toISOString() as string | null,
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => {
    if (h.decryptThrows) throw new Error('keyring unavailable');
    return v;
  },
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
      return b;
    },
  }),
}));

import {
  engineSendInteractiveButtons,
  engineSendMedia,
  engineSendText,
  loadAccountMetaCredentials,
} from './meta-send';

const ARGS = {
  accountId: 'acct-1',
  userId: 'user-1',
  conversationId: 'conv-1',
  contactId: 'ct-1',
};

const KEY = {
  remoteJid: '123456789012345@lid',
  id: 'BAE5FLOW1',
  fromMe: true,
};

beforeEach(() => {
  h.decryptThrows = false;
  h.lastInboundAt = new Date().toISOString();
  h.inserted = [];
  h.sent = [];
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
  h.transport.sendMedia = vi.fn(async (args: Record<string, unknown>) => {
    h.sent.push({ method: 'sendMedia', args });
    return { providerMessageId: KEY.id, key: KEY };
  });
  h.transport.sendInteractiveButtons = vi.fn(
    async (args: Record<string, unknown>) => {
      h.sent.push({ method: 'sendInteractiveButtons', args });
      return { providerMessageId: KEY.id, key: KEY };
    },
  );
});

describe('flows engine sends — Baileys key persistence', () => {
  it('addresses a LID-only contact by JID and persists the returned key', async () => {
    await engineSendText({ ...ARGS, text: 'Hello from the flow' });

    expect(h.sent[0]).toEqual({
      method: 'sendText',
      args: { to: '123456789012345@lid', text: 'Hello from the flow' },
    });
    expect(h.inserted).toHaveLength(1);
    expect(h.inserted[0]).toMatchObject({
      content_type: 'text',
      message_id: KEY.id,
      provider: 'baileys',
      whatsapp_message_key: KEY,
    });
  });

  it('persists the key on media sends', async () => {
    await engineSendMedia({
      ...ARGS,
      kind: 'image',
      link: 'https://cdn.example.com/a.png',
      caption: 'pic',
    });

    expect(h.inserted[0]).toMatchObject({
      content_type: 'image',
      provider: 'baileys',
      whatsapp_message_key: KEY,
    });
  });

  it('persists the key on interactive sends', async () => {
    await engineSendInteractiveButtons({
      ...ARGS,
      bodyText: 'Pick one',
      buttons: [{ id: 'yes', title: 'Yes' }],
    });

    expect(h.inserted[0]).toMatchObject({
      content_type: 'interactive',
      provider: 'baileys',
      whatsapp_message_key: KEY,
    });
  });

  it('never decrypts a retained Meta token for a Baileys account', async () => {
    h.decryptThrows = true;
    h.config = {
      provider: 'baileys',
      phone_number_id: null,
      access_token: 'retained-meta-token',
    };

    const creds = await loadAccountMetaCredentials(
      {
        from: () => {
          const b: Record<string, unknown> = {};
          b.select = () => b;
          b.eq = () => b;
          b.single = async () => ({ data: h.config, error: null });
          return b;
        },
      } as never,
      'acct-1',
    );
    expect(creds).toEqual({
      provider: 'baileys',
      phoneNumberId: '',
      accessToken: '',
      enforce24hWindow: null,
    });
  });

  it('leaves Cloud API rows without a whatsapp_message_key column', async () => {
    h.config = {
      provider: 'cloud_api',
      phone_number_id: 'pn-1',
      access_token: 'token',
    };
    h.contact = {
      id: 'ct-1',
      phone: '15551230000',
      wa_user_id: null,
      wa_jid: null,
      wa_lid: null,
    };
    h.transport.provider = 'cloud_api';
    h.transport.sendText = vi.fn(async (args: Record<string, unknown>) => {
      h.sent.push({ method: 'sendText', args });
      return { providerMessageId: 'wamid.cloud' };
    });

    await engineSendText({ ...ARGS, text: 'hi' });

    expect(h.inserted[0]).toMatchObject({
      message_id: 'wamid.cloud',
      provider: 'cloud_api',
    });
    expect(h.inserted[0]).not.toHaveProperty('whatsapp_message_key');
  });
});

describe('flows engine sends — 24-hour guardrail', () => {
  it('rejects a free-form send outside the customer-service window', async () => {
    h.lastInboundAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    await expect(
      engineSendText({ ...ARGS, text: 'Too late' }),
    ).rejects.toThrow(/24-hour customer service window/);
    expect(h.sent).toHaveLength(0);
    expect(h.inserted).toHaveLength(0);
  });

  it('allows a free-form send when the account switched the guardrail off', async () => {
    h.lastInboundAt = null;
    h.config = {
      provider: 'baileys',
      phone_number_id: null,
      access_token: null,
      enforce_24h_window: false,
    };
    await engineSendText({ ...ARGS, text: 'Allowed' });
    expect(h.sent).toHaveLength(1);
  });
});
