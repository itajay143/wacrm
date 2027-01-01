import { describe, expect, it } from 'vitest'
import {
  canAdvanceMessageStatus,
  furthestReachableStatus,
  statusesAdvanceableTo,
} from './message-status'
import {
  BAILEYS_MESSAGE_STATUS,
  mapBaileysMessageStatus,
  mapBaileysReceiptStatus,
  normalizeBaileysMessageUpdate,
  normalizeBaileysReceiptUpdate,
  normalizeBaileysStatusEvents,
} from './baileys-status'

const KEY = { remoteJid: '15551230000@s.whatsapp.net', id: '3EB0OUT1', fromMe: true }

describe('mapBaileysMessageStatus', () => {
  it('maps the WebMessageInfo.Status ladder onto sending→sent→delivered→read/failed', () => {
    expect(mapBaileysMessageStatus(BAILEYS_MESSAGE_STATUS.ERROR)).toBe('failed')
    expect(mapBaileysMessageStatus(BAILEYS_MESSAGE_STATUS.PENDING)).toBeNull()
    expect(mapBaileysMessageStatus(BAILEYS_MESSAGE_STATUS.SERVER_ACK)).toBe('sent')
    expect(mapBaileysMessageStatus(BAILEYS_MESSAGE_STATUS.DELIVERY_ACK)).toBe('delivered')
    expect(mapBaileysMessageStatus(BAILEYS_MESSAGE_STATUS.READ)).toBe('read')
    expect(mapBaileysMessageStatus(BAILEYS_MESSAGE_STATUS.PLAYED)).toBe('read')
  })

  it('accepts numeric strings and enum names too', () => {
    expect(mapBaileysMessageStatus('0')).toBe('failed')
    expect(mapBaileysMessageStatus('3')).toBe('delivered')
    expect(mapBaileysMessageStatus('SERVER_ACK')).toBe('sent')
    expect(mapBaileysMessageStatus('played')).toBe('read')
  })

  it('ignores unknown and missing values', () => {
    expect(mapBaileysMessageStatus(9)).toBeNull()
    expect(mapBaileysMessageStatus(null)).toBeNull()
    expect(mapBaileysMessageStatus(undefined)).toBeNull()
    expect(mapBaileysMessageStatus('nonsense')).toBeNull()
  })

  it('maps PLAYED onto read without violating the existing ladder rules', () => {
    const mapped = mapBaileysMessageStatus(BAILEYS_MESSAGE_STATUS.PLAYED)!
    expect(mapped).toBe('read')
    // No-downgrade: read never moves back to delivered/sent.
    expect(canAdvanceMessageStatus('read', 'delivered')).toBe(false)
    expect(canAdvanceMessageStatus('read', 'sent')).toBe(false)
    // Idempotent: re-applying the same rung is a no-op.
    expect(canAdvanceMessageStatus('read', 'read')).toBe(false)
    // The normal progression still advances.
    expect(canAdvanceMessageStatus('sent', mapped)).toBe(true)
    expect(canAdvanceMessageStatus('delivered', mapped)).toBe(true)
    expect(statusesAdvanceableTo('delivered')).toEqual(['sending', 'sent'])
    expect(furthestReachableStatus('sent', ['sent', 'delivered', 'read'])).toBe('read')
  })

  it('allows failed only from sending/sent, never from delivered/read', () => {
    const failed = mapBaileysMessageStatus(BAILEYS_MESSAGE_STATUS.ERROR)!
    expect(failed).toBe('failed')
    expect(canAdvanceMessageStatus('sending', failed)).toBe(true)
    expect(canAdvanceMessageStatus('sent', failed)).toBe(true)
    expect(canAdvanceMessageStatus('delivered', failed)).toBe(false)
    expect(canAdvanceMessageStatus('read', failed)).toBe(false)
    expect(canAdvanceMessageStatus('failed', 'delivered')).toBe(false)
  })
})

describe('mapBaileysReceiptStatus', () => {
  it('maps played/read to read and a delivery receipt to delivered', () => {
    expect(mapBaileysReceiptStatus({ playedTimestamp: 1700000100 })).toBe('read')
    expect(mapBaileysReceiptStatus({ readTimestamp: 1700000100 })).toBe('read')
    expect(mapBaileysReceiptStatus({ receiptTimestamp: 1700000100 })).toBe('delivered')
    expect(
      mapBaileysReceiptStatus({
        receiptTimestamp: 1700000100,
        readTimestamp: 1700000200,
      })
    ).toBe('read')
  })

  it('ignores receipts without a positive timestamp', () => {
    expect(mapBaileysReceiptStatus({})).toBeNull()
    expect(mapBaileysReceiptStatus({ receiptTimestamp: 0 })).toBeNull()
    expect(mapBaileysReceiptStatus({ readTimestamp: null })).toBeNull()
    expect(mapBaileysReceiptStatus(null)).toBeNull()
  })

  it('normalizes millisecond timestamps defensively', () => {
    expect(mapBaileysReceiptStatus({ readTimestamp: 1700000100000 })).toBe('read')
  })
})

describe('normalizeBaileysMessageUpdate', () => {
  it('builds a normalized status event for a delivery ack', () => {
    const event = normalizeBaileysMessageUpdate(
      {
        key: KEY,
        update: { status: 3, messageTimestamp: 1700000100 },
      },
      { accountId: 'acc-1' }
    )
    expect(event).toMatchObject({
      kind: 'status',
      provider: 'baileys',
      accountId: 'acc-1',
      providerMessageId: '3EB0OUT1',
      status: 'delivered',
      timestamp: 1700000100,
      failure: null,
    })
  })

  it('turns status ERROR into failed with the stub-parameter failure', () => {
    const event = normalizeBaileysMessageUpdate(
      {
        key: KEY,
        update: { status: 0, messageStubParameters: ['463', 'Your account has been restricted'] },
      },
      { accountId: 'acc-1', now: () => 1700000200000 }
    )
    expect(event).toMatchObject({
      status: 'failed',
      timestamp: 1700000200,
      failure: {
        code: 463,
        title: 'New chats restricted',
      },
    })
  })

  it('ignores PENDING and non-status updates', () => {
    expect(
      normalizeBaileysMessageUpdate({ key: KEY, update: { status: 1 } }, { accountId: 'acc-1' })
    ).toBeNull()
    expect(
      normalizeBaileysMessageUpdate(
        { key: KEY, update: { message: { conversation: 'edit' } } },
        { accountId: 'acc-1' }
      )
    ).toBeNull()
    expect(
      normalizeBaileysMessageUpdate({ key: { id: null }, update: { status: 4 } })
    ).toBeNull()
  })

  it('accepts Long-like timestamps and falls back to now()', () => {
    const withLong = normalizeBaileysMessageUpdate(
      {
        key: KEY,
        update: { status: 4, messageTimestamp: { toNumber: () => 1700000300 } },
      },
      { accountId: 'acc-1' }
    )
    expect(withLong?.timestamp).toBe(1700000300)

    const noTs = normalizeBaileysMessageUpdate(
      { key: KEY, update: { status: 2 } },
      { accountId: 'acc-1', now: () => 1700000400000 }
    )
    expect(noTs?.timestamp).toBe(1700000400)
    expect(noTs?.status).toBe('sent')
  })
})

describe('normalizeBaileysReceiptUpdate', () => {
  it('maps a read receipt to read with its timestamp', () => {
    const event = normalizeBaileysReceiptUpdate(
      {
        key: KEY,
        receipt: { userJid: '15551230000@s.whatsapp.net', readTimestamp: 1700000500 },
      },
      { accountId: 'acc-1' }
    )
    expect(event).toMatchObject({
      kind: 'status',
      provider: 'baileys',
      accountId: 'acc-1',
      providerMessageId: '3EB0OUT1',
      status: 'read',
      timestamp: 1700000500,
      failure: null,
    })
  })

  it('maps a delivery receipt and ignores receipts with no timestamp', () => {
    expect(
      normalizeBaileysReceiptUpdate(
        { key: KEY, receipt: { receiptTimestamp: 1700000600 } },
        { accountId: 'acc-1' }
      )?.status
    ).toBe('delivered')
    expect(
      normalizeBaileysReceiptUpdate({ key: KEY, receipt: {} }, { accountId: 'acc-1' })
    ).toBeNull()
    expect(
      normalizeBaileysReceiptUpdate({ key: { id: '' }, receipt: { readTimestamp: 1 } })
    ).toBeNull()
  })
})

describe('normalizeBaileysStatusEvents', () => {
  it('merges updates then receipts and drops non-status entries', () => {
    const events = normalizeBaileysStatusEvents(
      {
        updates: [
          { key: KEY, update: { status: 2, messageTimestamp: 1700000001 } },
          { key: KEY, update: { status: 1 } },
          { key: { ...KEY, id: '3EB0OUT2' }, update: { status: 0 } },
        ],
        receipts: [
          { key: KEY, receipt: { readTimestamp: 1700000002 } },
          { key: KEY, receipt: {} },
        ],
      },
      { accountId: 'acc-1', now: () => 1700000000000 }
    )
    expect(events.map((e) => [e.providerMessageId, e.status])).toEqual([
      ['3EB0OUT1', 'sent'],
      ['3EB0OUT2', 'failed'],
      ['3EB0OUT1', 'read'],
    ])
    expect(events[1].failure).toMatchObject({ code: 500, title: 'WhatsApp send failed' })
  })

  it('works with missing payloads', () => {
    expect(normalizeBaileysStatusEvents({}, { accountId: 'acc-1' })).toEqual([])
    expect(normalizeBaileysStatusEvents({ updates: null, receipts: null })).toEqual([])
  })
})
