import { describe, expect, it, vi } from 'vitest'

import {
  BaileysTransportError,
  BaileysUnsupportedError,
  createBaileysTransport,
} from './transport-baileys'
import {
  WorkerClientError,
  WorkerUnavailableError,
} from './worker-client'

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

  it('omits contextMessageId and optional result fields when absent', async () => {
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

  it('sends reactions through the worker', async () => {
    const send = vi.fn(async () => ({
      providerMessageId: 'OUT-3',
      key: { remoteJid: '15551230000@s.whatsapp.net', id: 'OUT-3', fromMe: true },
    }))
    const transport = createBaileysTransport({ accountId: 'acc-1', send })
    const result = await transport.sendReaction({
      to: '15551230000',
      targetMessageId: 'IN-1',
      emoji: '👍',
    })
    expect(send).toHaveBeenCalledWith({
      accountId: 'acc-1',
      kind: 'reaction',
      to: '15551230000',
      targetMessageId: 'IN-1',
      emoji: '👍',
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
    ['sendMedia', 'Media messages'],
    ['sendTemplate', 'Template messages'],
    ['sendInteractiveButtons', 'Interactive buttons'],
    ['sendInteractiveList', 'Interactive lists'],
  ] as const)('throws BaileysUnsupportedError for %s without calling the worker', async (method, label) => {
    const send = vi.fn()
    const transport = createBaileysTransport({ accountId: 'acc-1', send })
    const fn = transport[method] as (input: unknown) => Promise<unknown>
    const err = await fn({ to: '1555', text: 'x' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(BaileysUnsupportedError)
    expect(err).toMatchObject({
      code: 'baileys_unsupported',
      httpStatus: 501,
      message: expect.stringContaining(label),
    })
    expect(send).not.toHaveBeenCalled()
  })

  it.each([
    [new WorkerUnavailableError('worker down'), 'worker_unavailable', 503],
    [new WorkerClientError('not_connected', 'session disconnected', 409), 'not_connected', 503],
    [new WorkerClientError('bad_request', 'bad recipient', 400), 'bad_request', 400],
    [new WorkerClientError('not_configured', 'no config', 400), 'not_configured', 400],
    [new WorkerClientError('locked', 'lease held', 409), 'locked', 409],
    [new WorkerClientError('unsupported', 'unsupported', 501), 'unsupported', 501],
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
