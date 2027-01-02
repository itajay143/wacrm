# Performance and resource benchmarks

Local, reproducible measurements of the Baileys-only app and worker
(Phase 23.4). Nothing here requires a deployed instance, Docker, a
WhatsApp number or a hosted Supabase project: the worker harness runs
against the repo's own modules and the database harness runs against a
local PostgreSQL database you already have.

Numbers below were measured on the VPS (Node 24.24.0, PostgreSQL 16,
x86_64 Linux) on 2027-01-02 against the Phase 23.3 main commit
(`8d163ab`) plus the Phase 23.4 changes. Timings vary with machine load
and disk; the fsync-bound spool figures in particular move between
runs. Re-run the commands to get numbers for your own hardware.

## How to run

```bash
# Worker bundle + process memory + worker microbenchmarks + route
# payloads from the last `npm run build` (run the build first for the
# route table; pass --skip-app to skip it, --json for machine output).
npm run build        # CI dummy env, see docs/whatsapp-web-baileys-verification.md
npm run bench

# Postgres query plans: compares the pre-098 index set with the current
# migration 098 index set on a synthetic dataset inside one rolled-back
# transaction. Needs a migrated database (all migrations applied) and
# never leaves data behind.
BENCH_DB_URL="postgresql://postgres@localhost:5432/wacrm_dev" npm run bench:db
BENCH_DB_URL="..." npm run bench:db -- --runs=5 --scale=2 --json
```

## 1. Worker bundle and process footprint

The shipped bundle is `worker/index.ts` bundled by esbuild
(`scripts/build-worker.mjs`, shared options in
`scripts/worker-build-options.mjs`). Since Phase 23.4 the production
build strips whitespace and simplifies syntax (`minifyWhitespace` +
`minifySyntax`) without renaming identifiers, so stack traces keep real
function names.

| Metric | Before 23.4 | After 23.4 |
| --- | --- | --- |
| Bundle size (unminified → minified) | 299,766 B | **218,646 B** (−27.1%; 218,618 B after the Phase 30 cleanup) |
| Modules | 46 | 46 |
| Parse cost (`node --check` minus empty-module baseline, median of 5) | ~6.0 ms | **~2.6–4.2 ms** |
| Cold start to config-error exit (median of 5) | ~1.56–1.6 s | **~0.49–0.56 s** |
| Process RSS after loading all bundle imports | ~302 MB | **~145–156 MB** |
| Process heap used after module load | ~65 MB | ~56–65 MB |

The size-budget test in `scripts/build-worker.test.ts` now enforces
**< 250,000 B** on the minified bundle (the previous 300,000 B budget
was set against the unminified output), and a new assertion fails if the
worker graph imports the `date-fns` root barrel again.

### What moved the startup and memory numbers

- **`date-fns` barrel import (biggest win).** `src/lib/media/filename.ts`
  imported `{ format } from "date-fns"`, which pulls the entire library
  (every locale and function) into the worker process: ~1.1 s and
  ~300 MB RSS by itself. Switching to the `date-fns/format` subpath cut
  worker cold start from ~1.6 s to ~0.5 s and process RSS from ~300 MB
  to ~150 MB. Locked in by the bundle test above.
- **Bundle minification** (whitespace + syntax only) cut the bundle by
  81 KB and roughly halved parse time while keeping identifier names.

## 2. Worker microbenchmarks

`scripts/bench-worker-entry.ts` is bundled by `scripts/bench.mjs` with
the same worker modules and run in a child Node process. It exercises
in-memory and local-disk paths only — no database, no network.

| Benchmark | Workload | Result (representative run) |
| --- | --- | --- |
| `event_spool_append` | 2,000 events in 50-event batches, durable append (fsync) | ~18k–23k events/s (86–115 ms; fsync-bound, varies) |
| `event_spool_load` | read back 2,000 spooled events | ~1.1M–1.5M events/s (1–2 ms) |
| `event_spool_ack` | ack 2,000 spool records | ~750k events/s (~3 ms) |
| `durable_sink_pipeline` | 2,000 events enqueue → persist → claim → deliver → complete (in-memory outbox/deliverer) | ~43k–72k events/s (28–47 ms) |
| `event_normalizer` | 4,000 Baileys text messages → normalized events | ~100k–365k events/s |
| `pacer_acquire` | 100,000 token-bucket acquires (fake clock) | ~3M–19M acquires/s |
| `template_render` | 20,000 template renders with 2 body variables | ~300k–400k renders/s |
| `jid_parse` | 100,000 `parseJid` + `normalizeJid` calls | ~2.6M–3.8M parses/s |

Spool records average **618 bytes/event** for the benchmark message
shape (JSON line + metadata). The durable pipeline stays above 40k
events/s with a no-op deliverer, so the per-event CPU overhead in the
worker is negligible compared with network and database latency.

## 3. Database query plans (migration 098)

`scripts/bench-db.mjs` seeds 20 accounts / 50,000 contacts / 50,000
conversations / 200,000 messages / 10,000 broadcasts / 10,000 queued
outbound rows inside one transaction, runs `ANALYZE`, then measures
each query with the pre-098 index set and with the migration 098 index
set, and rolls everything back. RLS queries run as the `authenticated`
role with a synthetic JWT claim, mirroring PostgREST.

Migration `098_performance_indexes.sql` adds:

- `idx_messages_conversation_created_id (conversation_id, created_at DESC, id DESC)`
- `idx_conversations_account_created_id (account_id, created_at DESC, id DESC)`
- `idx_contacts_account_created_id (account_id, created_at DESC, id DESC)`
- `idx_broadcasts_account_created_id (account_id, created_at DESC, id DESC)`

and drops three indexes now covered by those composites
(`idx_messages_conversation`, `idx_messages_conversation_created`,
`idx_conversations_account_created`), saving a btree write on every
message/conversation insert. There is deliberately **no** index on
`conversations.last_message_at`: every message insert updates its
conversation row (`track_conversation_message_times`), and indexing that
column would disqualify HOT updates and add an index write per message.

The list pages that relied on RLS alone now also send an explicit
`account_id` filter when the signed-in account is known (contacts,
broadcasts, automations, inbox conversation list). The filter is
redundant for security — RLS still applies — but makes the predicate
sargable so the planner can use the ordered indexes.

Median execution time over 3 runs (ms):

| Query | Before 098 | After 098 | Speedup | Plan after |
| --- | --- | --- | --- | --- |
| Thread page (`messages WHERE conversation_id ORDER BY created_at DESC, id DESC LIMIT 51`) | 0.066 | 0.040 | 1.65× | Limit > Index Scan |
| Thread page with keyset cursor | 0.046 | 0.037 | 1.24× | Limit > Index Scan |
| Thread page under RLS (`authenticated`) | 1.824 | 1.593 | 1.15× | Limit > Sort > Bitmap Heap Scan > … |
| API v1 conversations (`WHERE account_id ORDER BY created_at DESC, id DESC LIMIT 51`) | 0.054 | 0.025 | 2.16× | Limit > Index Scan |
| API v1 contacts (`WHERE account_id ORDER BY created_at DESC, id DESC LIMIT 51`) | 1.108 | 0.024 | 46.2× | Limit > Index Scan |
| Contacts page under RLS, no account filter (`ORDER BY created_at DESC LIMIT 25`) | 383.6 | 379.0 | ~1× | Limit > Sort > Seq Scan |
| Contacts page under RLS **with** explicit account filter (new code path) | 20.9 | 0.278 | **75.3×** | Limit > Index Scan |
| Inbox conversations under RLS, no account filter (`ORDER BY last_message_at DESC`) | 390.4 | 377.3 | ~1× | Sort > Seq Scan |
| Inbox conversations under RLS **with** explicit account filter | 18.1 | 17.2 | ~1× (22× vs unfiltered) | Sort > Bitmap Heap Scan > … |
| Broadcasts list under RLS, no account filter | 78.4 | 80.1 | ~1× | Sort > Seq Scan |
| Broadcasts list under RLS **with** explicit account filter | 3.5 | 3.4 | ~1× (23× vs unfiltered) | Sort > Bitmap Heap Scan > … |
| Worker outbound queue claim (`claim_whatsapp_outbound_queue('bench-worker', 5, 60)`) | 5.2 | 5.6 | noise | Function Scan (uses `idx_whatsapp_outbound_queue_claim`) |

What the plans show:

- Ordered keyset queries with an account/conversation equality predicate
  turn into a single ordered `Index Scan` that stops after `LIMIT` rows;
  the old index set needed a sort (and, for contacts, read the whole
  account slice).
- **RLS without an explicit account predicate cannot use the account
  index**: `is_account_member(account_id)` is a function call per row, so
  the planner falls back to a seq scan + sort over every tenant's rows
  (~380–390 ms at this dataset size). Adding the explicit `account_id`
  filter is what unlocks the index (contacts page: 383 ms → 0.28 ms).
  Inbox and broadcasts still sort the account slice (17 ms / 3.4 ms at
  2,500 conversations and 500 broadcasts per account) because they have
  no LIMIT and no index on their sort column.
- Under RLS the messages thread query still pays a per-row
  `EXISTS (SELECT 1 FROM conversations …)` check (~1.6 ms for 51 rows
  vs 0.04 ms without RLS). Rewriting the RLS policies to a sargable form
  was out of scope here and is not required for the app's current
  scale.

## 4. App route initial payloads

Measured from the production build's prerendered HTML
(`.next/server/app/*.html`) by summing the unique JS/CSS chunks each
route references (uncompressed bytes on disk; a gzipped transfer is
smaller). `scripts/bench.mjs` prints this table whenever `.next` exists.

The dashboard and agents pages pulled in recharts (~500 KB) statically.
`MessageVolumeCard`, the KPI `Sparkline` and the AI usage `BarChart` are
now loaded with `next/dynamic` (`ssr: false`), moving recharts into an
async chunk (339,807 B) fetched after hydration:

| Route | Before 23.4 JS | After 23.4 JS | Change |
| --- | --- | --- | --- |
| `/dashboard` | 1,898,832 B | **1,423,732 B** | −475,100 B (−25.0%) |
| `/agents` | 1,840,633 B | **1,390,586 B** | −450,047 B (−24.5%) |
| `/inbox` | 1,540,219 B | 1,540,065 B | unchanged |
| `/settings` | 1,541,335 B | 1,540,961 B | unchanged |
| `/contacts` | 1,468,581 B | 1,468,125 B | unchanged |
| `/pipelines` | 1,427,619 B | 1,427,402 B | unchanged |
| `/broadcasts` | 1,309,369 B | 1,309,223 B | unchanged |
| `/automations` | 1,323,687 B | 1,323,538 B | unchanged |
| `/flows` | 1,321,417 B | 1,321,200 B | unchanged |
| `/notifications` | 1,324,059 B | 1,323,842 B | unchanged |
| `/login` | 987,282 B | 987,453 B | unchanged |

All app routes share a 149.7 KB CSS bundle. `_global-error` and `index`
carry no CSS (558 KB and 545 KB JS respectively).

## 5. Resource guards added in 23.4

Background intervals in the worker no longer stack when an iteration is
slower than its interval (previously each `setInterval` fired an async
pass without waiting for the previous one):

- `SessionManager.renewLeases` (session lease renewal heartbeat) has an
  in-flight guard and skips while shutting down.
- Runtime message-cache cleanup and pending-reaction sweep timers share
  in-flight guards so a slow RPC cannot overlap the next tick.
- Outbound queue per-row lease renewal skips a tick while the previous
  renewal RPC for that row is still pending.

Each guard has a fake-timer test that fails without the fix
(`worker/session-manager.test.ts`, `worker/runtime.test.ts`,
`worker/outbound-queue.test.ts`).

## What is not measured here

- Live WhatsApp Web traffic, reconnect storms, or real Baileys socket
  memory over a multi-day soak (no paired number / deployed instance on
  this machine).
- Multi-worker contention on the same database, or hosted Supabase
  connection pooling behavior (PostgREST/HTTP only from the worker; the
  `pg` pool is the auth store's, default `max: 10`).
- A full RLS policy rewrite to sargable predicates (measured, not
  changed).
- Browser-side runtime re-render profiles; the app route payload numbers
  are static build output, not runtime paint timings.
