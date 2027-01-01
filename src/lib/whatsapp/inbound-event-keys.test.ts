import { describe, expect, it } from 'vitest'

import type {
  NormalizedInboundEvent,
  NormalizedInboundMessageEvent,
  NormalizedInboundReactionEvent,
  NormalizedStatusEvent,
} from './events'
import {
  inboundEventDedupeKey,
  inboundEventOrderKey,
} from './inbound-event-keys'

const identity = {
  phone: '15551230000',
  waUserId: null,
  waParentUserId: null,
  waUsername: null,
  name: 'Ada',
}

function message(overrides: Partial<NormalizedInboundMessageEvent> = {}): NormalizedInboundMessageEvent {
  return {
    kind: 'message',
    provider: 'baileys',
    accountId: 'acc-1',
    configOwnerUserId: 'owner-1',
    providerMessageId: 'IN-1',
    providerMessageKey: {
      remoteJid: '15551230000@s.whatsapp.net',
      id: 'IN-1',
      fromMe: false,
    },
    timestamp: 1_700_000_000,
    rawType: 'text',
    contentType: 'text',
    identity,
    contentText: 'hello',
    mediaUrl: null,
    mediaType: null,
    interactiveReplyId: null,
    errorCode: null,
    errorTitle: null,
    errorDetails: null,
    ...overrides,
  }
}

function reaction(
  overrides: Partial<NormalizedInboundReactionEvent> = {}
): NormalizedInboundReactionEvent {
  return {
    kind: 'reaction',
    provider: 'baileys',
    accountId: 'acc-1',
    configOwnerUserId: 'owner-1',
    providerMessageId: 'REACT-1',
    providerMessageKey: {
      remoteJid: '15551230000@s.whatsapp.net',
      id: 'REACT-1',
      fromMe: false,
    },
    timestamp: 1_700_000_010,
    identity,
    targetProviderMessageId: 'IN-1',
    emoji: '👍',
    ...overrides,
  }
}

function status(overrides: Partial<NormalizedStatusEvent> = {}): NormalizedStatusEvent {
  return {
    kind: 'status',
    provider: 'baileys',
    accountId: 'acc-1',
    providerMessageId: 'OUT-1',
    status: 'read',
    timestamp: 1_700_000_020,
    failure: null,
    ...overrides,
  }
}

describe('inboundEventDedupeKey', () => {
  it('is deterministic for the same message event', () => {
    expect(inboundEventDedupeKey(message())).toBe(inboundEventDedupeKey(message()))
    expect(inboundEventDedupeKey(message())).toContain('IN-1')
  })

  it('separates messages by account, chat and provider id', () => {
    expect(inboundEventDedupeKey(message())).not.toBe(
      inboundEventDedupeKey(message({ providerMessageId: 'IN-2' }))
    )
    expect(inboundEventDedupeKey(message())).not.toBe(
      inboundEventDedupeKey(message({ accountId: 'acc-2' }))
    )
    expect(inboundEventDedupeKey(message())).not.toBe(
      inboundEventDedupeKey(
        message({
          identity: { ...identity, phone: '15559990000' },
          providerMessageKey: undefined,
        })
      )
    )
  })

  it('distinguishes reaction changes by emoji, target and timestamp', () => {
    const base = inboundEventDedupeKey(reaction())
    expect(inboundEventDedupeKey(reaction())).toBe(base)
    expect(inboundEventDedupeKey(reaction({ emoji: '❤️' }))).not.toBe(base)
    expect(inboundEventDedupeKey(reaction({ emoji: '' }))).not.toBe(base)
    expect(inboundEventDedupeKey(reaction({ targetProviderMessageId: 'IN-2' }))).not.toBe(base)
    expect(inboundEventDedupeKey(reaction({ timestamp: 1_700_000_011 }))).not.toBe(base)
  })

  it('distinguishes status updates by status and timestamp', () => {
    const base = inboundEventDedupeKey(status())
    expect(inboundEventDedupeKey(status())).toBe(base)
    expect(inboundEventDedupeKey(status({ status: 'delivered' }))).not.toBe(base)
    expect(inboundEventDedupeKey(status({ timestamp: 1_700_000_021 }))).not.toBe(base)
    expect(inboundEventDedupeKey(status({ accountId: null }))).not.toBe(base)
  })
})

describe('inboundEventOrderKey', () => {
  it('groups message and reaction events from the same sender chat together', () => {
    expect(inboundEventOrderKey(message())).toBe(inboundEventOrderKey(reaction()))
    expect(inboundEventOrderKey(message())).toContain('acc-1')
  })

  it('separates different chats and accounts', () => {
    expect(inboundEventOrderKey(message())).not.toBe(
      inboundEventOrderKey(
        message({
          identity: { ...identity, phone: '15559990000' },
          providerMessageKey: undefined,
        })
      )
    )
    expect(inboundEventOrderKey(message())).not.toBe(
      inboundEventOrderKey(message({ accountId: 'acc-2' }))
    )
  })

  it('orders status updates per message', () => {
    const delivered = status({ status: 'delivered' })
    const read = status({ status: 'read', timestamp: 1_700_000_030 })
    expect(inboundEventOrderKey(delivered)).toBe(inboundEventOrderKey(read))
    expect(inboundEventOrderKey(delivered)).not.toBe(
      inboundEventOrderKey(status({ providerMessageId: 'OUT-2' }))
    )
  })

  it('uses the same key regardless of event kind helpers', () => {
    const events: NormalizedInboundEvent[] = [message(), reaction(), status()]
    expect(events.map((event) => inboundEventOrderKey(event)).every(Boolean)).toBe(true)
  })
})
