import { describe, expect, it, vi } from 'vitest'

import type { SupabaseClient } from '@supabase/supabase-js'

import {
  BaileysTransportError,
  createBaileysTransport,
  resolveBaileysRecipient,
} from './transport-baileys'
import {
  WorkerClientError,
  WorkerUnavailableError,
} from './worker-client'

const KEY = {
  remoteJid: '15551230000@s.whatsapp.net',
  id: 'OUT-1',
  fromMe: true,
}

const BSUID = 'US.13491208655302741918'

function fakeContactsDb(row: Record<string, unknown> | null, error: unknown = null) {
  const calls: Array<{ method: string; args: unknown[] }> = []
  const chain: Record<string, unknown> = {}
  for (const method of ['select', 'eq', 'limit']) {
    chain[method] = (...args: unknown[]) => {
      calls.push({ method, args })
      return chain
    }
  }
  chain.maybeSingle = async () => ({ data: row, error })
  return {
    db: {
      from: (table: string) => {
        calls.push({ method: 'from', args: [table] })
        return chain
      },
    } as unknown as SupabaseClient,
    calls,
  }
}

describe('Baileys recipient resolution', () => {
  it('maps a BSUID to the contact WhatsApp Web JID via the account-scoped lookup', async () => {
    const { db, calls } = fakeContactsDb({
      phone: '',
      wa_user_id: BSUID,
      wa_jid: null,
      wa_lid: '998877665544@lid',
    })
    await expect(resolveBaileysRecipient(db, 'acc-1', BSUID)).resolves.toBe(
      '998877665544@lid'
    )
    expect(calls).toContainEqual({ method: 'from', args: ['contacts'] })
    expect(calls).toContainEqual({ method: 'eq', args: ['account_id', 'acc-1'] })
    expect(calls).toContainEqual({ method: 'eq', args: ['wa_user_id', BSUID] })
  })

  it('prefers a stored phone JID when the contact has both phone and LID', async () => {
    const { db } = fakeContactsDb({
      phone: '+15551230000',
      wa_user_id: BSUID,
      wa_jid: null,
      wa_lid: '998877665544@lid',
    })
    await expect(resolveBaileysRecipient(db, 'acc-1', BSUID)).resolves.toBe(
      '15551230000@s.whatsapp.net'
    )
  })

  it('returns null for a BSUID-only contact with no WhatsApp Web address', async () => {
    const { db } = fakeContactsDb({
      phone: '',
      wa_user_id: BSUID,
      wa_jid: null,
      wa_lid: null,
    })
    await expect(resolveBaileysRecipient(db, 'acc-1', BSUID)).resolves.toBeNull()
  })

  it('falls back to a contact_identities alias when wa_user_id was moved by a merge', async () => {
    const calls: Array<{ table: string; filters: Array<[string, unknown]> }> = [];
    const db = {
      from(table: string) {
        const filters: Array<[string, unknown]> = [];
        calls.push({ table, filters });
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: (col: string, val: unknown) => {
            filters.push([col, val]);
            return chain;
          },
          limit: () => chain,
          maybeSingle: async () => {
            if (table === 'contacts') {
              if (filters.some(([c]) => c === 'id')) {
                return {
                  data: {
                    id: 'c-alias',
                    phone: '',
                    wa_jid: null,
                    wa_lid: '998877665544@lid',
                    wa_user_id: 'US.99999999999999999999',
                  },
                  error: null,
                };
              }
              return { data: null, error: null };
            }
            if (table === 'contact_identities') {
              return { data: { contact_id: 'c-alias' }, error: null };
            }
            return { data: null, error: null };
          },
        };
        return chain;
      },
    } as unknown as SupabaseClient;

    await expect(resolveBaileysRecipient(db, 'acc-1', BSUID)).resolves.toBe(
      '998877665544@lid'
    );
    expect(
      calls.some(
        (c) =>
          c.table === 'contact_identities' &&
          c.filters.some(([k, v]) => k === 'account_id' && v === 'acc-1') &&
          c.filters.some(([k, v]) => k === 'kind' && v === 'bsuid') &&
          c.filters.some(([k, v]) => k === 'value' && v === BSUID)
      )
    ).toBe(true);
  });

  it('passes phone numbers and JIDs through without querying the database', async () => {
    const { db, calls } = fakeContactsDb(null)
    await expect(resolveBaileysRecipient(db, 'acc-1', '15551230000')).resolves.toBe(
      '15551230000'
    )
    await expect(resolveBaileysRecipient(db, 'acc-1', '998877665544@lid')).resolves.toBe(
      '998877665544@lid'
    )
    expect(calls).toEqual([])
  })

  it('rewrites a BSUID recipient before calling the worker', async () => {
    const send = vi.fn(async () => ({ providerMessageId: 'OUT-1', key: KEY }))
    const resolveRecipient = vi.fn(async () => '998877665544@lid')
    const transport = createBaileysTransport({
      accountId: 'acc-1',
      send,
      resolveRecipient,
    })
    await transport.sendText({ to: BSUID, text: 'hello' })
    expect(resolveRecipient).toHaveBeenCalledWith(BSUID)
    expect(send).toHaveBeenCalledWith({
      accountId: 'acc-1',
      kind: 'text',
      to: '998877665544@lid',
      text: 'hello',
    })
  })

  it('rejects a BSUID with no WhatsApp Web address instead of stripping it to digits', async () => {
    const send = vi.fn(async () => ({ providerMessageId: 'OUT-1' }))
    const transport = createBaileysTransport({
      accountId: 'acc-1',
      send,
      resolveRecipient: async () => null,
    })
    await expect(transport.sendText({ to: BSUID, text: 'hello' })).rejects.toMatchObject({
      name: 'BaileysTransportError',
      code: 'bad_request',
      httpStatus: 400,
    })
    expect(send).not.toHaveBeenCalled()
  })

  it('does not consult the resolver for ordinary phone numbers or JIDs', async () => {
    const send = vi.fn(async () => ({ providerMessageId: 'OUT-1' }))
    const resolveRecipient = vi.fn(async () => null)
    const transport = createBaileysTransport({
      accountId: 'acc-1',
      send,
      resolveRecipient,
    })
    await transport.sendText({ to: '15551230000', text: 'hi' })
    await transport.sendText({ to: '998877665544@lid', text: 'hi' })
    expect(resolveRecipient).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledTimes(2)
  })
})

describe('createBaileysTransport', () => {
  it('identifies as the baileys provider', () => {
    const transport = createBaileysTransport({ accountId: 'acc-1', send: vi.fn() })
    expect(transport.provider).toBe('baileys')
  })

  it('sends text and maps the returned key and timestamp', async () => {
    const send = vi.fn(async () => ({
      providerMessageId: 'OUT-1',
      key: {
        remoteJid: '15551230000@s.whatsapp.net',
        id: 'OUT-1',
        fromMe: true,
        participant: '1555999@s.whatsapp.net',
      },
      timestamp: 1_700_000_200,
    }))
    const transport = createBaileysTransport({ accountId: 'acc-1', send })
    const result = await transport.sendText({
      to: '+15551230000',
      text: 'hello',
      contextMessageId: 'IN-1',
    })
    expect(send).toHaveBeenCalledWith({
      accountId: 'acc-1',
      kind: 'text',
      to: '+15551230000',
      text: 'hello',
      contextMessageId: 'IN-1',
    })
    expect(result).toEqual({
      providerMessageId: 'OUT-1',
      key: {
        remoteJid: '15551230000@s.whatsapp.net',
        id: 'OUT-1',
        fromMe: true,
        participant: '1555999@s.whatsapp.net',
      },
      timestamp: 1_700_000_200,
    })
  })

  it('forwards contextKey for quoted text replies', async () => {
    const send = vi.fn(async () => ({ providerMessageId: 'OUT-1', key: KEY }))
    const transport = createBaileysTransport({ accountId: 'acc-1', send })
    await transport.sendText({
      to: '15551230000',
      text: 'reply',
      contextKey: {
        remoteJid: '15551230000@s.whatsapp.net',
        id: 'IN-9',
        fromMe: false,
      },
    })
    expect(send).toHaveBeenCalledWith({
      accountId: 'acc-1',
      kind: 'text',
      to: '15551230000',
      text: 'reply',
      contextKey: {
        remoteJid: '15551230000@s.whatsapp.net',
        id: 'IN-9',
        fromMe: false,
      },
    })
  })

  it('omits optional fields when absent', async () => {
    const send = vi.fn(async () => ({ providerMessageId: 'OUT-2' }))
    const transport = createBaileysTransport({ accountId: 'acc-1', send })
    const result = await transport.sendText({ to: '15551230000', text: 'hi' })
    expect(send).toHaveBeenCalledWith({
      accountId: 'acc-1',
      kind: 'text',
      to: '15551230000',
      text: 'hi',
    })
    expect(result).toEqual({ providerMessageId: 'OUT-2' })
  })

  it('sends media through the worker with caption, filename and quote context', async () => {
    const send = vi.fn(async () => ({ providerMessageId: 'OUT-M', key: { ...KEY, id: 'OUT-M' } }))
    const transport = createBaileysTransport({ accountId: 'acc-1', send })
    const contextKey = {
      remoteJid: '15551230000@s.whatsapp.net',
      id: 'IN-5',
      fromMe: true,
    }
    const result = await transport.sendMedia({
      to: '15551230000',
      accountId: 'acc-1',
      kind: 'document',
      link: '/api/media/chat-media/account-acc-1/inbound/invoice.pdf',
      caption: 'Your invoice',
      filename: 'invoice.pdf',
      contextMessageId: 'IN-5',
      contextKey,
    })
    expect(send).toHaveBeenCalledWith({
      accountId: 'acc-1',
      kind: 'media',
      to: '15551230000',
      mediaKind: 'document',
      link: '/api/media/chat-media/account-acc-1/inbound/invoice.pdf',
      caption: 'Your invoice',
      filename: 'invoice.pdf',
      contextMessageId: 'IN-5',
      contextKey,
    })
    expect(result.providerMessageId).toBe('OUT-M')
  })

  it('sends templates with the local row snapshot and params', async () => {
    const send = vi.fn(async () => ({ providerMessageId: 'OUT-T', key: { ...KEY, id: 'OUT-T' } }))
    const transport = createBaileysTransport({ accountId: 'acc-1', send })
    const template = {
      id: 'tpl-1',
      user_id: 'user-1',
      name: 'order_update',
      category: 'Utility' as const,
      language: 'en_US',
      body_text: 'Order {{1}} shipped',
      created_at: '2027-01-01T00:00:00Z',
    }
    await transport.sendTemplate({
      to: '15551230000',
      accountId: 'acc-1',
      templateName: 'order_update',
      language: 'en_US',
      template,
      params: ['A1'],
      messageParams: { headerText: 'Hello' },
      contextKey: { remoteJid: '15551230000@s.whatsapp.net', id: 'IN-1', fromMe: false },
    })
    expect(send).toHaveBeenCalledWith({
      accountId: 'acc-1',
      kind: 'template',
      to: '15551230000',
      templateName: 'order_update',
      template,
      language: 'en_US',
      params: ['A1'],
      messageParams: { headerText: 'Hello' },
      contextKey: { remoteJid: '15551230000@s.whatsapp.net', id: 'IN-1', fromMe: false },
    })
  })

  it('maps every part result for a multi-part template send', async () => {
    const send = vi.fn(async () => ({
      providerMessageId: 'PART-1',
      key: { remoteJid: '15551230000@s.whatsapp.net', id: 'PART-1', fromMe: true },
      timestamp: 1_700_000_200,
      parts: [
        {
          providerMessageId: 'PART-1',
          key: { remoteJid: '15551230000@s.whatsapp.net', id: 'PART-1', fromMe: true },
          timestamp: 1_700_000_200,
        },
        {
          providerMessageId: 'PART-2',
          key: {
            remoteJid: '15551230000@s.whatsapp.net',
            id: 'PART-2',
            fromMe: true,
            participant: '1555999@s.whatsapp.net',
          },
          timestamp: 1_700_000_201,
        },
      ],
    }))
    const transport = createBaileysTransport({ accountId: 'acc-1', send })
    const result = await transport.sendTemplate({
      to: '15551230000',
      accountId: 'acc-1',
      templateName: 'long_promo',
    })
    expect(result.providerMessageId).toBe('PART-1')
    expect(result.key?.id).toBe('PART-1')
    expect(result.parts).toEqual([
      {
        providerMessageId: 'PART-1',
        key: { remoteJid: '15551230000@s.whatsapp.net', id: 'PART-1', fromMe: true },
        timestamp: 1_700_000_200,
      },
      {
        providerMessageId: 'PART-2',
        key: {
          remoteJid: '15551230000@s.whatsapp.net',
          id: 'PART-2',
          fromMe: true,
          participant: '1555999@s.whatsapp.net',
        },
        timestamp: 1_700_000_201,
      },
    ])
  })

  it('builds interactive button and list payloads', async () => {
    const send = vi.fn(async () => ({ providerMessageId: 'OUT-I', key: { ...KEY, id: 'OUT-I' } }))
    const transport = createBaileysTransport({ accountId: 'acc-1', send })
    await transport.sendInteractiveButtons({
      to: '15551230000',
      bodyText: 'Confirm?',
      headerText: 'Order',
      footerText: 'Acme',
      buttons: [
        { id: 'yes', title: 'Yes' },
        { id: 'no', title: 'No' },
      ],
    })
    expect(send).toHaveBeenLastCalledWith({
      accountId: 'acc-1',
      kind: 'interactive',
      to: '15551230000',
      payload: {
        kind: 'buttons',
        body: 'Confirm?',
        header: 'Order',
        footer: 'Acme',
        buttons: [
          { id: 'yes', title: 'Yes' },
          { id: 'no', title: 'No' },
        ],
      },
    })

    await transport.sendInteractiveList({
      to: '15551230000',
      bodyText: 'Pick a plan',
      buttonLabel: 'Plans',
      sections: [
        {
          title: 'Plans',
          rows: [{ id: 'pro', title: 'Pro', description: 'Everything' }],
        },
      ],
    })
    expect(send).toHaveBeenLastCalledWith({
      accountId: 'acc-1',
      kind: 'interactive',
      to: '15551230000',
      payload: {
        kind: 'list',
        body: 'Pick a plan',
        button_label: 'Plans',
        sections: [
          {
            title: 'Plans',
            rows: [{ id: 'pro', title: 'Pro', description: 'Everything' }],
          },
        ],
      },
    })
  })

  it('sends reactions through the worker and forwards targetKey', async () => {
    const send = vi.fn(async () => ({
      providerMessageId: 'OUT-3',
      key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-3', fromMe: true },
    }))
    const transport = createBaileysTransport({ accountId: 'acc-1', send })
    const targetKey = {
      remoteJid: '15551230000@s.whatsapp.net',
      id: 'IN-1',
      fromMe: false,
    }
    const result = await transport.sendReaction({
      to: '15551230000',
      targetMessageId: 'IN-1',
      emoji: '👍',
      targetKey,
    })
    expect(send).toHaveBeenCalledWith({
      accountId: 'acc-1',
      kind: 'reaction',
      to: '15551230000',
      targetMessageId: 'IN-1',
      emoji: '👍',
      targetKey,
    })
    expect(result.providerMessageId).toBe('OUT-3')
    expect(result.key).toEqual({
      remoteJid: '15551230000@s.whatsapp.net',
      id: 'OUT-3',
      fromMe: true,
    })
  })

  it('sends typing presence', async () => {
    const send = vi.fn(async () => ({ providerMessageId: '' }))
    const transport = createBaileysTransport({ accountId: 'acc-1', send })
    await transport.sendTyping({ messageId: 'IN-1' })
    expect(send).toHaveBeenCalledWith({
      accountId: 'acc-1',
      kind: 'typing',
      messageId: 'IN-1',
    })
  })

  it.each([
    [new WorkerUnavailableError('worker down'), 'worker_unavailable', 503],
    [new WorkerClientError('not_connected', 'session disconnected', 409), 'not_connected', 503],
    [new WorkerClientError('bad_request', 'bad recipient', 400), 'bad_request', 400],
    [new WorkerClientError('not_configured', 'no config', 400), 'not_configured', 400],
    [new WorkerClientError('locked', 'lease held', 409), 'locked', 409],
    [new WorkerClientError('unsupported', 'unsupported', 501), 'baileys_unsupported', 501],
    [new WorkerClientError('send_failed', 'rejected by WhatsApp', 502), 'send_failed', 502],
    [new WorkerClientError('internal', 'boom', 500), 'internal', 502],
  ])('maps worker error %s to BaileysTransportError', async (workerErr, code, status) => {
    const send = vi.fn(async () => {
      throw workerErr
    })
    const transport = createBaileysTransport({ accountId: 'acc-1', send })
    const err = await transport
      .sendText({ to: '1555', text: 'hi' })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(BaileysTransportError)
    expect(err).toMatchObject({
      code,
      httpStatus: status,
      message: workerErr.message,
    })
  })

  it('preserves the mapped failure shape, action and retryability', async () => {
    const failure = {
      code: 429,
      title: 'Rate limited by WhatsApp',
      details: 'WhatsApp is throttling this number.',
    }
    const send = vi.fn(async () => {
      throw new WorkerClientError('send_failed', 'rate-overlimit', 502, {
        failure,
        action: 'retry',
        retryable: true,
      })
    })
    const transport = createBaileysTransport({ accountId: 'acc-1', send })
    const err = (await transport
      .sendText({ to: '1555', text: 'hi' })
      .catch((e: unknown) => e)) as BaileysTransportError
    expect(err).toBeInstanceOf(BaileysTransportError)
    expect(err.failure).toEqual(failure)
    expect(err.errorCode).toBe(429)
    expect(err.errorTitle).toBe('Rate limited by WhatsApp')
    expect(err.errorDetails).toBe('WhatsApp is throttling this number.')
    expect(err.action).toBe('retry')
    expect(err.retryable).toBe(true)
  })

  it('maps unknown errors to a 502 baileys_error', async () => {
    const send = vi.fn(async () => {
      throw new Error('socket exploded')
    })
    const transport = createBaileysTransport({ accountId: 'acc-1', send })
    await expect(
      transport.sendText({ to: '1555', text: 'hi' })
    ).rejects.toMatchObject({
      code: 'baileys_error',
      httpStatus: 502,
      message: 'socket exploded',
    })
  })

  it('propagates mapped errors from sendTyping', async () => {
    const send = vi.fn(async () => {
      throw new WorkerClientError('not_connected', 'session is pairing', 409)
    })
    const transport = createBaileysTransport({ accountId: 'acc-1', send })
    await expect(transport.sendTyping({ messageId: 'IN-1' })).rejects.toMatchObject({
      code: 'not_connected',
      httpStatus: 503,
    })
  })
})
