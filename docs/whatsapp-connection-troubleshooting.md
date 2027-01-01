# WhatsApp connection troubleshooting

WhatsApp Web (Baileys) through the self-hosted worker is the only
supported provider. The Meta Cloud API connect flow, webhook and
template approval lifecycle were removed — see
[Cloud API removal and data migration](./whatsapp-web-baileys-cloud-api-removal.md)
for migrating an existing Cloud API account.

Settings → WhatsApp shows the session status and a QR code while
pairing; the session is owned by the worker process. See
[WhatsApp Web (Baileys) provider](./whatsapp-web-baileys.md) for the
architecture, deployment and risk notes.

## Only admins can connect or disconnect

The session endpoints and the Settings → WhatsApp connect panel are
admin-only: agents and viewers cannot read the session status or start
pairing, disconnect, log out or restart it. If the connect panel is
missing, check your role under Settings → Members.

## Legacy Cloud API account shows "no longer supported"

An account whose `whatsapp_config.provider` is still `cloud_api` fails
closed with an actionable error. Run the data migration
(`npm run migrate:cloud-api-data -- --apply`) and pair the number by QR
in Settings → WhatsApp. See
[Cloud API removal and data migration](./whatsapp-web-baileys-cloud-api-removal.md).

## QR code does not appear or keeps expiring

- Make sure the worker is running and reachable from the app
  (`WHATSAPP_WORKER_URL`, shared `WHATSAPP_WORKER_SECRET` on both
  services). The app reports `whatsapp_provider_unavailable` (or a
  worker connection error) when it cannot reach the worker.
- The QR string is short-lived and regenerated on each connect; scan it
  from **WhatsApp → Linked devices → Link a device** while the countdown
  is running. If it expires, press **Connect** again.
- Only one worker instance may own an account (one socket per account).
  Do not run the embedded worker alongside the worker service, and do
  not run two replicas with the embedded worker enabled.

## `logged_out` (disconnect code 401)

The phone unlinked this device, or the stored credentials are no longer
valid. The worker stops reconnecting and clears the account's auth
state. Press **Connect** in Settings → WhatsApp and scan a new QR code.
If this keeps happening after a phone update, check that the phone is
still linked under WhatsApp → Linked devices.

## `conflict` (disconnect code 440)

Another process connected with the same session (`connectionReplaced`).
Usually this is a second worker/embedded instance using the same auth
state. Stop the duplicate (run either the `worker` service or the
embedded worker, never both) and restart the session.

## `banned` (disconnect code 403)

WhatsApp refused the session (`forbidden`). This is the unofficial
provider's ban/block risk — stop using the number for automation,
review pacing, and contact WhatsApp support if the number was blocked in
error. Do not keep retrying: the worker stops the session on 403.

## `multideviceMismatch` (disconnect code 411) or `restartRequired` (515)

- `411` means the Baileys client version and the phone's multi-device
  protocol disagree — update the pinned `baileys` dependency (see
  [Dependency pinning](./whatsapp-web-baileys.md#dependency-pinning-and-upgrade-cadence)).
- `515` is a normal restart request right after pairing; the worker
  restarts the socket once. If it loops, check the worker logs.

## Sends fail or stay queued

- Sends go to the worker. If the session is disconnected, logged out or
  banned, sends fail with a provider error (`whatsapp_not_connected`,
  503) and queued broadcast recipients wait until the session is back.
- If single sends fail immediately with `whatsapp_provider_unavailable`,
  the worker is down or unreachable; check the worker container and its
  `/health` endpoint on the internal network.
- `baileys_unsupported` (501) means the worker reported `unsupported`
  for that message type. Text, media, templates, interactive
  buttons/lists, outbound reactions and typing are all wired over
  WhatsApp Web through the worker RPC (see the
  [wiring status](./whatsapp-web-baileys.md#wiring-status-phases-16-complete));
  501 is reserved for message kinds the Baileys transport cannot send.
- Broadcast sends are paced per account (rate limit + randomized delay
  + retry/backoff); a large broadcast draining slowly is expected. Poll
  the broadcast status in the dashboard or `GET /api/v1/broadcasts/{id}`.
  The worker renders and dispatches queued template rows and updates
  `broadcast_recipients` / finalizes the broadcast; `media`/`interactive`
  queue rows still fail terminally as `unsupported`, but the app does not
  enqueue those kinds today.

## Messages arrive in the CRM but media is missing

Inbound media persistence is wired (`worker/media.ts`: download +
decrypt, upload to the private `chat-media` bucket at ingest, 16 MB cap,
MIME allow-list, placeholder with the reason on failure). The worker's
inbound normalizer calls it for non-text messages, so an image, video,
audio or document arrives as a stored `/api/media/...` file. A failed
download (expired keys, oversize, unsupported type) is stored as a
placeholder with the reason — check the worker logs for the message id.
Files over the 16 MB bucket cap are not stored. See the
[wiring status](./whatsapp-web-baileys.md#wiring-status-phases-16-complete).

Historical Cloud API messages may still point at
`/api/whatsapp/media/<mediaId>`. On the removal branch those load
through the read-only compat proxy only while the account still has a
Meta access token; run `npm run migrate:legacy-media -- --apply` before
applying the Step 5 schema drop (`091`) to copy still-reachable files
into `chat-media`. On the schema-drop branch `091` deletes the compat
route/module and drops the Meta token column, so any remaining legacy
pointers show as unavailable (404) and the backfill script refuses to
run once `091` has been applied.

## Where the Baileys mapping lives

- `worker/` — session manager, auth store, event normalizer, media
  downloader, outbound queue and internal server.
- `src/lib/whatsapp/transport-baileys.ts` — app-side adapter client.
- `src/lib/whatsapp/baileys-errors.ts` — disconnect/send error
  explanations.
- `src/app/api/whatsapp/session/*` — admin-only session endpoints.
- `docs/whatsapp-web-baileys.md` — full operator guide.
- `docs/whatsapp-web-baileys-cloud-api-removal.md` — Cloud API removal
  runbook and data migration.
