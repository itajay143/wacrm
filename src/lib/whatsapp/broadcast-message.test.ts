import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  recordBroadcastMessage,
  type BroadcastMessageInput,
} from './broadcast-message';

type RpcResult = { data: unknown; error: { message: string } | null };

function makeDb(result: RpcResult | Error): {
  db: SupabaseClient;
  rpc: ReturnType<typeof vi.fn>;
} {
  const rpc = vi.fn(async () => {
    if (result instanceof Error) throw result;
    return result;
  });
  return { db: { rpc } as unknown as SupabaseClient, rpc };
}

const CONTENT = {
  contentText: 'Hello Ada',
  headerText: 'Hi Ada',
  mediaUrl: null,
  interactivePayload: {
    kind: 'buttons' as const,
    body: 'Hello Ada',
    header: 'Hi Ada',
    buttons: [{ id: 'quick_reply_1', title: 'Yes' }],
  },
};

function input(overrides: Partial<BroadcastMessageInput> = {}): BroadcastMessageInput {
  return {
    accountId: 'acc-1',
    broadcastId: 'bc-1',
    recipientId: 'rec-1',
    providerMessageId: '3EB0BC1',
    providerMessageKey: { remoteJid: '15551230000@s.whatsapp.net', id: '3EB0BC1', fromMe: true },
    parts: null,
    templateName: 'promo',
    content: CONTENT,
    sentAt: '2027-01-02T10:00:00.000Z',
    ...overrides,
  };
}

describe('recordBroadcastMessage', () => {
  it('returns null without calling the RPC when the provider id is empty', async () => {
    const { db, rpc } = makeDb({ data: null, error: null });
    await expect(
      recordBroadcastMessage(db, input({ providerMessageId: '   ' }))
    ).resolves.toBeNull();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('sends the rendered content and ids to the record_broadcast_message RPC', async () => {
    const { db, rpc } = makeDb({
      data: [{ message_id: 'msg-1', conversation_id: 'conv-1', created: true }],
      error: null,
    });
    const recorded = await recordBroadcastMessage(db, input());
    expect(recorded).toEqual({ id: 'msg-1', conversationId: 'conv-1', created: true });
    expect(rpc).toHaveBeenCalledWith('record_broadcast_message', {
      p_account_id: 'acc-1',
      p_broadcast_id: 'bc-1',
      p_recipient_id: 'rec-1',
      p_provider_message_id: '3EB0BC1',
      p_provider_message_key: {
        remoteJid: '15551230000@s.whatsapp.net',
        id: '3EB0BC1',
        fromMe: true,
      },
      p_parts: null,
      p_content: {
        content_text: 'Hello Ada',
        media_url: null,
        template_header_text: 'Hi Ada',
        template_name: 'promo',
        interactive_payload: CONTENT.interactivePayload,
        preview: 'Hello Ada',
        sent_at: '2027-01-02T10:00:00.000Z',
      },
    });
  });

  it('falls back to the [template] preview when the rendered content is missing', async () => {
    const { db, rpc } = makeDb({
      data: [{ message_id: 'msg-1', conversation_id: 'conv-1', created: true }],
      error: null,
    });
    await recordBroadcastMessage(db, input({ content: null }));
    const args = rpc.mock.calls[0][1] as { p_content: Record<string, unknown> };
    expect(args.p_content).toMatchObject({
      content_text: null,
      media_url: null,
      template_header_text: null,
      template_name: 'promo',
      interactive_payload: null,
      preview: '[template]',
    });
  });

  it('stores all parts of a multi-part send', async () => {
    const { db, rpc } = makeDb({
      data: [{ message_id: 'msg-1', conversation_id: 'conv-1', created: true }],
      error: null,
    });
    await recordBroadcastMessage(
      db,
      input({
        parts: [
          { providerMessageId: 'PART-1' },
          { providerMessageId: 'PART-2', timestamp: 1700000200 },
        ],
      })
    );
    const args = rpc.mock.calls[0][1] as { p_parts: unknown };
    expect(args.p_parts).toEqual([
      { providerMessageId: 'PART-1' },
      { providerMessageId: 'PART-2', timestamp: 1700000200 },
    ]);
  });

  it('reports an existing row (created=false) on replay', async () => {
    const { db } = makeDb({
      data: [{ message_id: 'msg-1', conversation_id: 'conv-1', created: false }],
      error: null,
    });
    await expect(recordBroadcastMessage(db, input())).resolves.toEqual({
      id: 'msg-1',
      conversationId: 'conv-1',
      created: false,
    });
  });

  it('defaults sent_at to now when the caller omits it', async () => {
    const { db, rpc } = makeDb({
      data: [{ message_id: 'msg-1', conversation_id: 'conv-1', created: true }],
      error: null,
    });
    const before = Date.now();
    await recordBroadcastMessage(db, input({ sentAt: undefined }));
    const args = rpc.mock.calls[0][1] as { p_content: { sent_at: string } };
    const sentAt = Date.parse(args.p_content.sent_at);
    expect(sentAt).toBeGreaterThanOrEqual(before);
    expect(sentAt).toBeLessThanOrEqual(Date.now());
  });

  it('returns null and logs when the RPC errors, returns no row or throws', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const errored = makeDb({ data: null, error: { message: 'boom' } });
    await expect(recordBroadcastMessage(errored.db, input())).resolves.toBeNull();

    const empty = makeDb({ data: [], error: null });
    await expect(recordBroadcastMessage(empty.db, input())).resolves.toBeNull();

    const thrown = makeDb(new Error('network down'));
    await expect(recordBroadcastMessage(thrown.db, input())).resolves.toBeNull();

    expect(errorSpy).toHaveBeenCalledWith(
      '[broadcast-message] recording broadcast message failed:',
      'boom'
    );
    expect(warnSpy).toHaveBeenCalledWith(
      '[broadcast-message] broadcast message row was not recorded',
      { broadcastId: 'bc-1', recipientId: 'rec-1' }
    );
    expect(errorSpy).toHaveBeenCalledWith(
      '[broadcast-message] recording broadcast message failed:',
      'network down'
    );
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  });
});
