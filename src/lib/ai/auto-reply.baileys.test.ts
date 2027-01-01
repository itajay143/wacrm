import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiConfig } from './types';

const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
  engineSendText: vi.fn(),
  loadAccountSendCredentials: vi.fn(),
  sendTyping: vi.fn(async () => undefined),
  getTransport: vi.fn(),
  state: {
    conv: null as Record<string, unknown> | null,
    autoResponders: [] as { id: string }[],
    claim: true as boolean,
    latestInbound: [] as { message_id: string }[],
  },
}));

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }));
vi.mock('./context', () => ({ buildConversationContext: h.buildConversationContext }));
vi.mock('./knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }));
vi.mock('./generate', () => ({ generateReply: h.generateReply }));
vi.mock('./usage', () => ({ logAiUsage: vi.fn(async () => undefined) }));
vi.mock('@/lib/flows/engine-send', () => ({
  engineSendText: h.engineSendText,
  loadAccountSendCredentials: h.loadAccountSendCredentials,
}));
vi.mock('@/lib/whatsapp/transport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/whatsapp/transport')>();
  return { ...actual, getTransport: h.getTransport };
});
vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'automations') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.autoResponders, error: null }),
        };
        return chain;
      }
      if (table === 'messages') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          order: () => chain,
          limit: () =>
            Promise.resolve({ data: h.state.latestInbound, error: null }),
        };
        return chain;
      }
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () =>
              Promise.resolve({ data: h.state.conv, error: null }),
          }),
        }),
        update: () => ({ eq: () => Promise.resolve({ error: null }) }),
      };
    },
    rpc: () => Promise.resolve({ data: h.state.claim, error: null }),
  }),
}));

vi.mock('@/lib/automations/engine', () => ({
  runAutomationsForTrigger: vi.fn(),
}));

import { dispatchInboundToAiReply } from './auto-reply';

const ARGS = {
  accountId: 'acct-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  configOwnerUserId: 'user-1',
  inboundMessageId: 'BAE5F0INBOUND',
};

function aiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai',
    model: 'gpt-test',
    baseUrl: null,
    apiKey: 'sk-test',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  };
}

beforeEach(() => {
  h.state.conv = {
    assigned_agent_id: null,
    ai_autoreply_disabled: false,
    ai_reply_count: 0,
    status: 'open',
  };
  h.state.autoResponders = [];
  h.state.claim = true;
  h.state.latestInbound = [{ message_id: 'BAE5F0INBOUND' }];
  h.loadAiConfig.mockResolvedValue(aiConfig());
  h.buildConversationContext.mockResolvedValue([{ role: 'user', content: 'hi' }]);
  h.retrieveKnowledge.mockResolvedValue([]);
  h.generateReply.mockResolvedValue({ text: 'Hello!', handoff: false, usage: {} });
  h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'B-1' });
  h.loadAccountSendCredentials.mockResolvedValue({
    phoneNumberId: '',
    accessToken: '',
    provider: 'baileys',
  });
  h.sendTyping.mockClear();
  h.getTransport.mockReset();
  h.getTransport.mockResolvedValue({
    provider: 'baileys',
    sendTyping: h.sendTyping,
  });
});

describe('AI auto-reply — Baileys provider parity', () => {
  it('shows typing through the Baileys transport and replies via engineSendText', async () => {
    await dispatchInboundToAiReply(ARGS);

    expect(h.loadAccountSendCredentials).toHaveBeenCalledWith(
      expect.anything(),
      'acct-1',
    );
    expect(h.getTransport).toHaveBeenCalledWith('acct-1', {
      credentials: {
        phoneNumberId: '',
        accessToken: '',
        provider: 'baileys',
      },
    });
    expect(h.sendTyping).toHaveBeenCalledTimes(1);
    expect(h.sendTyping).toHaveBeenCalledWith({ messageId: 'BAE5F0INBOUND' });
    // Typing goes out before the LLM round trip.
    expect(h.sendTyping.mock.invocationCallOrder[0]).toBeLessThan(
      h.generateReply.mock.invocationCallOrder[0],
    );
    expect(h.engineSendText).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: 'acct-1',
        conversationId: 'conv-1',
        contactId: 'contact-1',
        text: 'Hello!',
        aiGenerated: true,
      }),
    );
  });

  it('still sends the reply when the Baileys presence update fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    h.sendTyping.mockRejectedValue(new Error('socket closed'));
    await dispatchInboundToAiReply(ARGS);
    expect(h.engineSendText).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('typing indicator failed'),
      expect.any(Error),
    );
    warn.mockRestore();
  });
});
