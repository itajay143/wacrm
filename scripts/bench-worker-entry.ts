// Worker microbenchmarks (Phase 23.4).
//
// Bundled and executed by scripts/bench.mjs against the same worker
// modules the shipped bundle uses. Prints a single JSON document to
// stdout; the logger sink is silenced so log lines cannot corrupt it.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

import { createDurableEventSink } from '../worker/durable-event-sink'
import { normalizeMessagesUpsert } from '../worker/event-normalizer'
import { createLocalEventSpool } from '../worker/event-spool'
import type {
  InboundEventRow,
  InboundOutboxStore,
} from '../worker/inbound-outbox'
import { createLogger } from '../worker/logger'
import { TokenBucketPacer } from '../worker/pacer'
import type { NormalizedInboundEvent } from '../src/lib/whatsapp/events'
import { parseJid, normalizeJid } from '../src/lib/whatsapp/jid'
import { renderTemplate } from '../src/lib/whatsapp/template-render'
import type { MessageTemplate } from '../src/types'

const logger = createLogger('bench', { sink: () => {}, level: 'error' })

interface BenchmarkResult {
  name: string
  iterations: number
  unit: string
  ms: number
  perSec: number
}

function result(name: string, iterations: number, unit: string, ms: number): BenchmarkResult {
  return {
    name,
    iterations,
    unit,
    ms: Number(ms.toFixed(2)),
    perSec: ms > 0 ? Math.round((iterations / ms) * 1000) : 0,
  }
}

function sampleEvent(index: number): NormalizedInboundEvent {
  return {
    kind: 'message',
    accountId: 'acc-bench',
    configOwnerUserId: 'user-bench',
    providerMessageId: `BENCH-${index}`,
    providerMessageKey: {
      remoteJid: '15551230000@s.whatsapp.net',
      id: `BENCH-${index}`,
      fromMe: false,
    },
    timestamp: 1_700_000_100 + index,
    rawType: 'text',
    contentType: 'text',
    identity: {
      phone: '15551230000',
      waUsername: null,
      name: 'Bench Contact',
      jid: '15551230000@s.whatsapp.net',
      lid: null,
    },
    contentText: 'hello from the benchmark',
    mediaUrl: null,
    mediaType: null,
    interactiveReplyId: null,
    errorCode: null,
    errorTitle: null,
    errorDetails: null,
  }
}

async function benchEventSpool(): Promise<BenchmarkResult[]> {
  const dir = mkdtempSync(path.join(tmpdir(), 'wacrm-bench-spool-'))
  const spool = createLocalEventSpool({
    dir,
    logger,
    maxEvents: 10_000,
    maxBytes: 64 * 1024 * 1024,
    maxAgeMs: 0,
  })
  const total = 2_000
  const batchSize = 50
  const ids: string[] = []
  const t0 = performance.now()
  for (let i = 0; i < total; i += batchSize) {
    const batch = Array.from({ length: batchSize }, (_, j) => sampleEvent(i + j))
    ids.push(...(await spool.append(batch)))
  }
  const appendMs = performance.now() - t0
  const stats = spool.stats()

  const t1 = performance.now()
  const loaded = await spool.load()
  const loadMs = performance.now() - t1

  const t2 = performance.now()
  await spool.ack(ids)
  const ackMs = performance.now() - t2

  await spool.close()
  rmSync(dir, { recursive: true, force: true })

  if (loaded.length !== total) {
    throw new Error(`event spool loaded ${loaded.length} of ${total} events`)
  }
  return [
    result('event_spool_append', total, 'events', appendMs),
    result('event_spool_load', loaded.length, 'events', loadMs),
    {
      name: 'event_spool_ack',
      iterations: ids.length,
      unit: 'events',
      ms: Number(ackMs.toFixed(2)),
      perSec: ackMs > 0 ? Math.round((ids.length / ackMs) * 1000) : 0,
      bytesPerEvent: Math.round(stats.bytes / total),
    } as BenchmarkResult,
  ]
}

function createFakeOutbox(): InboundOutboxStore & { processed: number } {
  let seq = 0
  const rows: InboundEventRow[] = []
  const state = { processed: 0 }
  return {
    get processed() {
      return state.processed
    },
    async persist(events) {
      for (const event of events) {
        seq += 1
        rows.push({
          id: `row-${seq}`,
          account_id: event.accountId,
          event_type: event.kind,
          dedupe_key: `dedupe-${seq}`,
          chat_key: `chat-${seq % 100}`,
          payload: event,
          status: 'pending',
          attempts: 0,
          max_attempts: 3,
        })
      }
    },
    async claim(limit) {
      const claimed = rows.filter((row) => row.status === 'pending').slice(0, limit)
      for (const row of claimed) row.status = 'processing'
      return claimed
    },
    async complete(id, status) {
      const row = rows.find((r) => r.id === id)
      if (!row) return false
      row.status = status === 'processed' ? 'processed' : 'pending'
      if (status === 'processed') state.processed += 1
      return true
    },
    async release(id) {
      const row = rows.find((r) => r.id === id)
      if (row) row.status = 'pending'
      return true
    },
    async cleanup() {
      return 0
    },
  }
}

async function benchDurableSink(): Promise<BenchmarkResult> {
  const outbox = createFakeOutbox()
  const sink = createDurableEventSink({
    outbox,
    logger,
    deliver: async () => ({ ok: true, status: 200, failed: [] }),
    autoStart: false,
    spool: null,
    setTimer: () => ({ unref: () => {} }) as unknown as ReturnType<typeof setTimeout>,
    clearTimer: () => {},
    pollIntervalMs: 60_000,
    cleanupIntervalMs: 60_000,
  })
  const total = 2_000
  const batchSize = 20
  const t0 = performance.now()
  for (let i = 0; i < total; i += batchSize) {
    await sink.enqueue(
      Array.from({ length: batchSize }, (_, j) => sampleEvent(i + j))
    )
  }
  await sink.flush()
  const ms = performance.now() - t0
  await sink.stop()
  if (outbox.processed !== total) {
    throw new Error(`durable sink delivered ${outbox.processed} of ${total} events`)
  }
  return result('durable_sink_pipeline', total, 'events', ms)
}

function benchEventNormalizer(): BenchmarkResult {
  const messages = Array.from({ length: 20 }, (_, i) => ({
    key: {
      remoteJid: '15551230000@s.whatsapp.net',
      fromMe: false,
      id: `NORM-${i}`,
    },
    messageTimestamp: 1_700_000_100 + i,
    pushName: 'Alice',
    message: { conversation: `hello ${i}` },
  }))
  const upsert = { messages, type: 'notify' } as never
  const context = {
    accountId: 'acc-bench',
    configOwnerUserId: 'user-bench',
    nowMs: () => 1_700_000_000_000,
  }
  const rounds = 200
  const t0 = performance.now()
  let count = 0
  for (let i = 0; i < rounds; i++) {
    count += normalizeMessagesUpsert(upsert, context).length
  }
  const ms = performance.now() - t0
  if (count !== rounds * 20) {
    throw new Error(`normalizer produced ${count} events`)
  }
  return result('event_normalizer', count, 'events', ms)
}

function benchPacer(): BenchmarkResult {
  let nowMs = 1_700_000_000_000
  const pacer = new TokenBucketPacer({
    ratePerSec: 1_000_000,
    burst: 1_000_000,
    now: () => nowMs,
    sleep: async () => {},
  })
  const total = 100_000
  const t0 = performance.now()
  for (let i = 0; i < total; i++) {
    pacer.acquire('acc-bench')
    nowMs += 1
  }
  return result('pacer_acquire', total, 'acquires', performance.now() - t0)
}

function benchTemplateRender(): BenchmarkResult {
  const template = {
    id: 'tpl-bench',
    user_id: 'user-bench',
    name: 'promo',
    category: 'Marketing',
    language: 'en_US',
    body_text: 'Hello {{1}}, your order {{2}} shipped.',
    created_at: '2027-01-01T00:00:00Z',
  } as MessageTemplate
  const total = 20_000
  const t0 = performance.now()
  for (let i = 0; i < total; i++) {
    renderTemplate({ template, params: ['Ann', 'A123'] })
  }
  return result('template_render', total, 'renders', performance.now() - t0)
}

function benchJid(): BenchmarkResult {
  const jids = Array.from({ length: 1_000 }, (_, i) =>
    i % 2 === 0
      ? `1555123${String(i).padStart(4, '0')}@s.whatsapp.net`
      : `12345${String(i).padStart(6, '0')}@lid`
  )
  const total = 100_000
  const t0 = performance.now()
  let ok = 0
  for (let i = 0; i < total; i++) {
    const jid = jids[i % jids.length]
    if (parseJid(jid) && normalizeJid(jid)) ok += 1
  }
  const ms = performance.now() - t0
  if (ok !== total) throw new Error(`jid parse failed ${total - ok} times`)
  return result('jid_parse', total, 'parses', ms)
}

async function main(): Promise<void> {
  const before = process.memoryUsage()
  const benchmarks: BenchmarkResult[] = []
  benchmarks.push(...(await benchEventSpool()))
  benchmarks.push(await benchDurableSink())
  benchmarks.push(benchEventNormalizer())
  benchmarks.push(benchPacer())
  benchmarks.push(benchTemplateRender())
  benchmarks.push(benchJid())
  const after = process.memoryUsage()
  console.log(
    JSON.stringify(
      {
        benchmarks,
        memory: {
          rssBefore: before.rss,
          rssAfter: after.rss,
          heapUsedBefore: before.heapUsed,
          heapUsedAfter: after.heapUsed,
        },
      },
      null,
      2
    )
  )
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack : String(err))
  process.exit(1)
})
