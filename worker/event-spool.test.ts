import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { NormalizedInboundEvent } from '../src/lib/whatsapp/events'
import {
  createLocalEventSpool,
  EventSpoolFullError,
  type LocalEventSpoolOptions,
} from './event-spool'
import { testLogger } from './test-helpers'

const KEY_HEX = '22'.repeat(32)
const originalKey = process.env.ENCRYPTION_KEY
const originalKeys = process.env.ENCRYPTION_KEYS

let dirs: string[] = []

beforeEach(() => {
  process.env.ENCRYPTION_KEY = KEY_HEX
  delete process.env.ENCRYPTION_KEYS
})

afterEach(async () => {
  if (originalKey === undefined) delete process.env.ENCRYPTION_KEY
  else process.env.ENCRYPTION_KEY = originalKey
  if (originalKeys === undefined) delete process.env.ENCRYPTION_KEYS
  else process.env.ENCRYPTION_KEYS = originalKeys
  for (const dir of dirs) {
    await fs.rm(dir, { recursive: true, force: true })
  }
  dirs = []
})

async function makeDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'wacrm-event-spool-test-'))
  dirs.push(dir)
  return dir
}

function messageEvent(id: string, text = 'hello'): NormalizedInboundEvent {
  return {
    kind: 'message',
    provider: 'baileys',
    accountId: 'acc-1',
    configOwnerUserId: 'owner-1',
    providerMessageId: id,
    providerMessageKey: {
      remoteJid: '15551230000@s.whatsapp.net',
      id,
      fromMe: false,
    },
    timestamp: 1_700_000_000,
    rawType: 'text',
    contentType: 'text',
    identity: {
      phone: '15551230000',
      waUserId: null,
      waParentUserId: null,
      waUsername: null,
      name: 'Ada',
    },
    contentText: text,
    mediaUrl: null,
    mediaType: null,
    interactiveReplyId: null,
    errorCode: null,
    errorTitle: null,
    errorDetails: null,
  } as NormalizedInboundEvent
}

function makeSpool(
  dir: string,
  overrides: Partial<LocalEventSpoolOptions> = {}
) {
  const { logger, lines } = testLogger('event-spool-test')
  const spool = createLocalEventSpool({
    dir,
    logger,
    now: () => 1_700_000_000_000,
    ...overrides,
  })
  return { spool, lines }
}

describe('createLocalEventSpool', () => {
  it('appends encrypted records durably and removes them on ack', async () => {
    const dir = await makeDir()
    const { spool } = makeSpool(dir)
    const ids = await spool.append([messageEvent('m1'), messageEvent('m2')])
    expect(ids).toHaveLength(2)
    expect(spool.stats()).toMatchObject({ events: 2, maxEvents: 10_000 })

    const raw = await fs.readFile(path.join(dir, 'inbound-events.ndjson'), 'utf8')
    expect(raw).not.toContain('hello')
    expect(raw).not.toContain('15551230000')
    const lines = raw.trim().split('\n')
    expect(lines).toHaveLength(2)
    for (const line of lines) {
      const record = JSON.parse(line) as Record<string, unknown>
      expect(record.v).toBe(1)
      expect(typeof record.id).toBe('string')
      expect(typeof record.enc).toBe('string')
      expect(record.ev).toBeUndefined()
    }

    await spool.ack(ids)
    expect(spool.stats().events).toBe(0)
    expect(spool.stats().bytes).toBe(0)
    expect(await fs.readFile(path.join(dir, 'inbound-events.ndjson'), 'utf8')).toBe('')
    await spool.close()
  })

  it('replays records left on disk after a restart in append order', async () => {
    const dir = await makeDir()
    const first = makeSpool(dir).spool
    await first.append([messageEvent('m1', 'one'), messageEvent('m2', 'two')])
    await first.append([messageEvent('m3', 'three')])
    await first.close()

    const second = makeSpool(dir).spool
    const loaded = await second.load()
    expect(loaded.map((record) => record.event.providerMessageId)).toEqual([
      'm1',
      'm2',
      'm3',
    ])
    expect(
      loaded.map(
        (record) => (record.event as { contentText?: string }).contentText
      )
    ).toEqual(['one', 'two', 'three'])
    // Acknowledging a subset keeps the rest in order.
    await second.ack([loaded[1].id])
    const remaining = await second.load()
    expect(remaining.map((record) => record.event.providerMessageId)).toEqual([
      'm1',
      'm3',
    ])
    await second.close()

    const third = makeSpool(dir).spool
    const reloaded = await third.load()
    expect(reloaded.map((record) => record.event.providerMessageId)).toEqual([
      'm1',
      'm3',
    ])
    await third.close()
  })

  it('falls back to plaintext 0600 storage when no encryption key is configured', async () => {
    delete process.env.ENCRYPTION_KEY
    delete process.env.ENCRYPTION_KEYS
    const dir = await makeDir()
    const { spool, lines } = makeSpool(dir)
    await spool.append([messageEvent('m1', 'plaintext-fallback')])
    const file = path.join(dir, 'inbound-events.ndjson')
    const raw = await fs.readFile(file, 'utf8')
    expect(raw).toContain('plaintext-fallback')
    const record = JSON.parse(raw.trim()) as Record<string, unknown>
    expect(record.ev).toBeTruthy()
    expect(record.enc).toBeUndefined()
    expect(lines.some((line) => line.includes('event spool encryption unavailable'))).toBe(
      true
    )
    const stat = await fs.stat(file)
    expect(stat.mode & 0o777).toBe(0o600)
    await spool.close()
  })

  it('enforces the event and byte caps and applies backpressure until space frees', async () => {
    const dir = await makeDir()
    const { spool } = makeSpool(dir, { maxEvents: 2, maxBytes: 1024 * 1024 })
    const firstIds = await spool.append([messageEvent('m1'), messageEvent('m2')])
    await expect(spool.append([messageEvent('m3')])).rejects.toBeInstanceOf(
      EventSpoolFullError
    )

    let resolved = false
    const waiting = spool.waitForCapacity(1, 5_000).then((ok) => {
      resolved = true
      return ok
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(resolved).toBe(false)
    await spool.ack([firstIds[0]])
    await expect(waiting).resolves.toBe(true)
    const ids = await spool.append([messageEvent('m3')])
    expect(ids).toHaveLength(1)
    await spool.close()
  })

  it('returns false from waitForCapacity when the timeout elapses', async () => {
    const dir = await makeDir()
    const { spool } = makeSpool(dir, { maxEvents: 1 })
    await spool.append([messageEvent('m1')])
    const ok = await spool.waitForCapacity(1, 30)
    expect(ok).toBe(false)
    await spool.close()
  })

  it('accepts one oversized batch into an empty spool instead of wedging', async () => {
    const dir = await makeDir()
    const { spool, lines } = makeSpool(dir, { maxEvents: 1 })
    const ids = await spool.append([messageEvent('m1'), messageEvent('m2')])
    expect(ids).toHaveLength(2)
    expect(spool.stats().events).toBe(2)
    expect(
      lines.some((line) => line.includes('exceeds spool capacity'))
    ).toBe(true)
    await spool.ack(ids)
    expect(spool.stats().events).toBe(0)
    await spool.close()
  })

  it('drops corrupt, undecryptable and expired records on load and compacts the file', async () => {
    const dir = await makeDir()
    const file = path.join(dir, 'inbound-events.ndjson')
    const { spool } = makeSpool(dir, { now: () => 1_700_000_000_000 })
    const ids = await spool.append([messageEvent('m1'), messageEvent('m2')])
    await spool.close()
    const original = await fs.readFile(file, 'utf8')
    const parsedLines = original.trim().split('\n')
    // Make m1 look expired (recordedAt far in the past) and add corrupt lines.
    const expiredRecord = JSON.parse(parsedLines[0]) as Record<string, unknown>
    expiredRecord.t = 1
    const content = [
      'not-json-at-all',
      JSON.stringify(expiredRecord),
      parsedLines[1],
      JSON.stringify({ v: 1, id: 'bad-enc', t: 1_700_000_000_000, enc: 'not-ciphertext' }),
      '',
    ].join('\n')
    await fs.writeFile(file, content, { mode: 0o600 })

    const second = makeSpool(dir, { now: () => 1_700_000_000_000 })
    const loaded = await second.spool.load()
    expect(loaded.map((record) => record.event.providerMessageId)).toEqual(['m2'])
    expect(loaded[0].id).toBe(ids[1])
    const compacted = await fs.readFile(file, 'utf8')
    expect(compacted.trim().split('\n')).toHaveLength(1)
    expect(
      second.lines.some((line) =>
        line.includes('dropped unusable records while loading')
      )
    ).toBe(true)
    await second.spool.close()
  })

  it('treats a missing spool file as empty and ignores unknown ack ids', async () => {
    const dir = await makeDir()
    const { spool } = makeSpool(dir)
    expect(await spool.load()).toEqual([])
    await expect(spool.ack(['missing'])).resolves.toBeUndefined()
    await spool.close()
  })
})
