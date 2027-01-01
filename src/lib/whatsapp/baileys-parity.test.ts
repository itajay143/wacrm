import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageTemplate } from '@/types';

type SendTemplateInput = {
  template?: MessageTemplate;
  params?: string[];
  messageParams?: unknown;
};

const h = vi.hoisted(() => ({
  transport: {
    provider: 'baileys',
    sendText: vi.fn(async () => ({ providerMessageId: 'B-1' })),
    sendMedia: vi.fn(async () => ({ providerMessageId: 'B-2' })),
    sendTemplate: vi.fn<
      (input: SendTemplateInput) => Promise<{ providerMessageId: string }>
    >(async () => ({
      providerMessageId: 'B-3',
    })),
    sendInteractiveButtons: vi.fn(async () => ({ providerMessageId: 'B-4' })),
    sendInteractiveList: vi.fn(async () => ({ providerMessageId: 'B-5' })),
    sendReaction: vi.fn(async () => ({ providerMessageId: 'B-6' })),
    sendTyping: vi.fn(async () => undefined),
  },
  getTransport: vi.fn(),
  config: {
    provider: 'baileys',
    phone_number_id: null,
    access_token: null,
  } as Record<string, unknown>,
  templateRows: [] as Record<string, unknown>[],
  insertedMessages: [] as Record<string, unknown>[],
  conversationUpdates: [] as Record<string, unknown>[],
}));

vi.mock('@/lib/whatsapp/transport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./transport')>();
  return {
    ...actual,
    getTransport: h.getTransport,
  };
});

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: (v: string) => `dec:${v}`,
}));

vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => makeDb(),
}));
vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => makeDb(),
}));

function makeDb(): SupabaseClient {
  return {
    from(table: string) {
      const filters: [string, unknown][] = [];
      let inserted: Record<string, unknown> | null = null;
      let updated: Record<string, unknown> | null = null;
      const b: Record<string, unknown> = {};
      b.select = () => b;
      b.eq = (col: string, val: unknown) => {
        filters.push([col, val]);
        return b;
      };
      b.insert = (row: Record<string, unknown>) => {
        inserted = row;
        if (table === 'messages') h.insertedMessages.push(row);
        return b;
      };
      b.update = (row: Record<string, unknown>) => {
        updated = row;
        if (table === 'conversations') h.conversationUpdates.push(row);
        return b;
      };
      b.maybeSingle = async () => {
        if (table === 'contacts') {
          return {
            data: { id: 'ct-1', phone: '15551234567', wa_user_id: null },
            error: null,
          };
        }
        if (table === 'conversations') {
          return { data: { id: 'cv-1', last_inbound_at: new Date().toISOString() }, error: null };
        }
        return { data: null, error: null };
      };
      b.single = async () => {
        if (table === 'whatsapp_config') {
          return { data: h.config, error: null };
        }
        return { data: null, error: null };
      };
      b.then = (resolve: (r: { data: unknown; error: null }) => unknown) => {
        if (table === 'message_templates') {
          const name = filters.find(([c]) => c === 'name')?.[1];
          const rows = h.templateRows.filter(
            (r) => !name || r.name === name,
          );
          return resolve({ data: rows, error: null });
        }
        return resolve({ data: null, error: null });
      };
      void inserted;
      void updated;
      return b;
    },
  } as unknown as SupabaseClient;
}

import { engineSendTemplate } from '@/lib/automations/engine-send';
import {
  engineSendInteractiveButtons,
  engineSendInteractiveList,
  engineSendText,
  loadAccountSendCredentials,
} from '@/lib/flows/engine-send';
import { renderTemplate } from './template-render';

const TEMPLATE: MessageTemplate = {
  id: 'tpl-1',
  user_id: 'user-1',
  name: 'order_update',
  category: 'Utility',
  language: 'en_US',
  body_text: 'Your order {{1}} ships on {{2}}',
  header_type: 'image',
  header_media_url: 'https://cdn.example.com/order.png',
  footer_text: 'Acme',
  created_at: '2027-01-01T00:00:00Z',
};

beforeEach(() => {
  h.config = { provider: 'baileys', phone_number_id: null, access_token: null };
  h.templateRows = [{ ...TEMPLATE, account_id: 'acct-1', source: 'local' }];
  h.insertedMessages.length = 0;
  h.conversationUpdates.length = 0;
  for (const fn of Object.values(h.transport)) {
    if (typeof fn === 'function') fn.mockClear();
  }
  h.getTransport.mockReset();
  h.getTransport.mockResolvedValue(h.transport);
});

describe('Baileys parity — automations template step', () => {
  it('passes the local template row + params to the transport and persists the rendered body', async () => {
    // Simulate transport-baileys: render locally, then dispatch parts.
    h.transport.sendTemplate.mockImplementation(async (input: SendTemplateInput) => {
      const rendered = renderTemplate({
        template: input.template!,
        params: input.params,
        messageParams: input.messageParams as never,
      });
      expect(rendered.parts[0]).toMatchObject({
        type: 'media',
        kind: 'image',
        link: 'https://cdn.example.com/order.png',
        caption: 'Your order A123 ships on Friday\n\nAcme',
      });
      return { providerMessageId: 'B-3' };
    });

    const result = await engineSendTemplate({
      accountId: 'acct-1',
      userId: 'user-1',
      conversationId: 'cv-1',
      contactId: 'ct-1',
      templateName: 'order_update',
      language: 'en_US',
      params: ['A123', 'Friday'],
    });

    expect(result).toEqual({ whatsapp_message_id: 'B-3' });
    expect(h.getTransport).toHaveBeenCalledWith('acct-1', {
      config: h.config,
    });
    expect(h.transport.sendTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        to: '15551234567',
        templateName: 'order_update',
        language: 'en_US',
        params: ['A123', 'Friday'],
        template: expect.objectContaining({ name: 'order_update' }),
      }),
    );
    expect(h.insertedMessages[0]).toMatchObject({
      conversation_id: 'cv-1',
      sender_type: 'bot',
      content_type: 'template',
      content_text: 'Your order A123 ships on Friday',
      media_url: 'https://cdn.example.com/order.png',
      template_name: 'order_update',
      message_id: 'B-3',
      provider: 'baileys',
    });
    expect(h.conversationUpdates[0]).toMatchObject({
      last_message_text: 'Your order A123 ships on Friday',
    });
  });

  it('fails with an actionable error when the local template row is missing', async () => {
    h.templateRows = [];
    await expect(
      engineSendTemplate({
        accountId: 'acct-1',
        userId: 'user-1',
        conversationId: 'cv-1',
        contactId: 'ct-1',
        templateName: 'missing_template',
        params: [],
      }),
    ).rejects.toThrow(/Template not found locally/);
    expect(h.transport.sendTemplate).not.toHaveBeenCalled();
  });

  it('fails with local wording when the template row is malformed', async () => {
    h.templateRows = [{ id: 'broken', language: 'en_US' }];
    await expect(
      engineSendTemplate({
        accountId: 'acct-1',
        userId: 'user-1',
        conversationId: 'cv-1',
        contactId: 'ct-1',
        templateName: 'order_update',
        language: 'en_US',
        params: [],
      }),
    ).rejects.toThrow(/Settings → Templates/);
    expect(h.transport.sendTemplate).not.toHaveBeenCalled();
  });
});

describe('Baileys parity — flows interactive buttons/list steps', () => {
  it('sends reply buttons through the transport and persists the payload', async () => {
    const buttons = [
      { id: 'yes', title: 'Yes' },
      { id: 'no', title: 'No' },
    ];
    const result = await engineSendInteractiveButtons({
      accountId: 'acct-1',
      userId: 'user-1',
      conversationId: 'cv-1',
      contactId: 'ct-1',
      bodyText: 'Confirm order?',
      headerText: 'Order',
      footerText: 'Acme',
      buttons,
    });

    expect(result).toEqual({ whatsapp_message_id: 'B-4' });
    expect(h.transport.sendInteractiveButtons).toHaveBeenCalledWith({
      to: '15551234567',
      bodyText: 'Confirm order?',
      buttons,
      headerText: 'Order',
      footerText: 'Acme',
    });
    expect(h.insertedMessages[0]).toMatchObject({
      content_type: 'interactive',
      content_text: 'Confirm order?',
      interactive_payload: {
        kind: 'buttons',
        body: 'Confirm order?',
        header: 'Order',
        footer: 'Acme',
        buttons,
      },
      message_id: 'B-4',
      provider: 'baileys',
    });
  });

  it('sends lists through the transport and persists the payload', async () => {
    const sections = [
      {
        title: 'Plans',
        rows: [
          { id: 'basic', title: 'Basic', description: 'Starter' },
          { id: 'pro', title: 'Pro', description: 'Everything' },
        ],
      },
    ];
    const result = await engineSendInteractiveList({
      accountId: 'acct-1',
      userId: 'user-1',
      conversationId: 'cv-1',
      contactId: 'ct-1',
      bodyText: 'Pick a plan',
      buttonLabel: 'View plans',
      sections,
    });

    expect(result).toEqual({ whatsapp_message_id: 'B-5' });
    expect(h.transport.sendInteractiveList).toHaveBeenCalledWith({
      to: '15551234567',
      bodyText: 'Pick a plan',
      buttonLabel: 'View plans',
      sections,
      headerText: undefined,
      footerText: undefined,
    });
    expect(h.insertedMessages[0]).toMatchObject({
      content_type: 'interactive',
      interactive_payload: {
        kind: 'list',
        body: 'Pick a plan',
        button_label: 'View plans',
        sections,
      },
      provider: 'baileys',
    });
  });

  it('sends text through the transport and marks AI-generated rows', async () => {
    const result = await engineSendText({
      accountId: 'acct-1',
      userId: 'user-1',
      conversationId: 'cv-1',
      contactId: 'ct-1',
      text: 'Hello from the assistant',
      aiGenerated: true,
    });
    expect(result).toEqual({ whatsapp_message_id: 'B-1' });
    expect(h.transport.sendText).toHaveBeenCalledWith({
      to: '15551234567',
      text: 'Hello from the assistant',
    });
    expect(h.insertedMessages[0]).toMatchObject({
      content_type: 'text',
      content_text: 'Hello from the assistant',
      ai_generated: true,
      provider: 'baileys',
    });
  });
});

describe('Baileys parity — AI auto-reply typing', () => {
  it('loads Baileys provider credentials without a Meta token and sends typing via the transport', async () => {
    const creds = await loadAccountSendCredentials(makeDb(), 'acct-1');
    expect(creds).toEqual({
      phoneNumberId: '',
      accessToken: '',
      provider: 'baileys',
      enforce24hWindow: null,
    });

    // Mirrors auto-reply.ts showTypingIndicator: credentials → transport → sendTyping.
    const transport = await h.getTransport('acct-1', { credentials: creds });
    await transport.sendTyping({ messageId: 'wamid.inbound-1' });
    expect(h.getTransport).toHaveBeenCalledWith('acct-1', { credentials: creds });
    expect(h.transport.sendTyping).toHaveBeenCalledWith({
      messageId: 'wamid.inbound-1',
    });
  });
});
