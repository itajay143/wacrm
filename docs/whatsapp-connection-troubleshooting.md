# WhatsApp connection troubleshooting

This page covers the **Meta Cloud API** provider (`provider =
'cloud_api'`), where Settings → WhatsApp connection talks to the Meta
Graph API. For the **WhatsApp Web (Baileys)** provider — QR pairing,
`logged_out`, `conflict`, `banned` and worker problems — see
[WhatsApp Web (Baileys) troubleshooting](#whatsapp-web-baileys-provider)
below and the dedicated
[WhatsApp Web (Baileys) provider](./whatsapp-web-baileys.md) guide.

Settings → WhatsApp connection talks to the Meta Graph API in a fixed
order when you click **Save Configuration**. When one of those calls
fails, wacrm now tells you *which* call failed, *which field* to check,
and gives you the Meta error code and trace id to quote to Meta support
(issue #505). This page lists the common causes and the exact text
wacrm shows for each.

## What Save Configuration does

| Step (shown in the error details) | Meta call | Proves |
| --- | --- | --- |
| *(before any Meta call)* | — | Phone Number ID and WABA ID are digit strings |
| `verify_number` | `GET /{phone_number_id}` | the token can read the number |
| `waba_phone_numbers` | `GET /{waba_id}/phone_numbers` | the number really lives under that WABA |
| `register` | `POST /{phone_number_id}/register` (only when a PIN is entered) | the number is registered with the Cloud API for inbound webhooks |
| `subscribe_waba` | `POST /{waba_id}/subscribed_apps` | the WABA is subscribed to your Meta App, so webhooks are delivered |

The first four failures stop the save; nothing is written until the
cause is fixed. A `register` failure still saves the configuration
and shows the reason in the *Registration status* banner. To retry a
save from this screen, re-enter the Access Token and the correct PIN.

**Test API Connection** re-runs `verify_number` with the stored token
and, when a WABA ID is on file, reads `GET /{waba_id}/subscribed_apps`
and reports whether the WABA is subscribed to an app. Valid
credentials plus an unsubscribed WABA is exactly the "connected but no
messages arrive" state.

## Reading the error details

Under the actionable message, small muted text shows:

```
Step: verify_number · Meta error code: 190/463 · Trace ID: AbCdEf...
Meta said: Error validating access token: Session has expired ...
```

* **Step** — the row in the table above.
* **Meta error code** — `code/subcode` from Meta's envelope. The
  [Cloud API error code reference](https://developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes)
  documents every value.
* **Trace ID** — Meta's `fbtrace_id`. Meta support can look up the
  request with it; quote it together with the code.

The HTTP status also tells you who has to act: **400** means the fix
is on the settings form (token, ids, PIN); **502** means Meta has to
change something (rate limit, restriction, outage).

## Common causes and what wacrm shows

### Phone Number ID is not an id

*Cause:* the phone number (`+1 555 ...`) or a display name was pasted
instead of the numeric id.

> Phone Number ID must contain only digits — it is the numeric id shown
> under Meta → WhatsApp → API Setup, not the phone number itself.

The same check runs for the WABA ID:

> WhatsApp Business Account ID must contain only digits — copy it from
> Meta → WhatsApp → API Setup.

### Access token expired or invalid (code 190)

*Cause:* the 24-hour temporary token from the API Setup page was used,
or a System User token was revoked / reset.

> The access token has expired. Temporary tokens from the API Setup
> page expire after 24 hours. Generate a permanent token in Meta
> Business Settings → System Users → Generate token, with the
> whatsapp_business_management and whatsapp_business_messaging
> permissions, and paste it into Permanent Access Token.

(The first sentence varies with the subcode: "has been invalidated" for
460/467, "Meta rejected the access token as invalid" otherwise.)

### Token lacks permissions (code 10, 200–299)

*Cause:* the System User token was generated without
`whatsapp_business_management` / `whatsapp_business_messaging`, or the
System User was never assigned to the WABA.

> The access token is not allowed to perform this action (subscribing
> the WhatsApp Business Account to the app). Its System User needs the
> whatsapp_business_management and whatsapp_business_messaging
> permissions AND must be assigned to this WhatsApp Business Account
> (Business Settings → System Users → Add assets → WhatsApp accounts).
> Then generate a new token.

Code 131005 (access denied) gets a similar message naming the id that
was refused.

### Wrong Phone Number ID or WABA ID (code 100 "Unsupported get request", code 33)

*Cause:* the id is mistyped, or it belongs to a different Business
portfolio than the one the token was generated in.

> Meta cannot find Phone Number ID 1234567890, or the business that
> owns the access token does not own it. Copy the Phone Number ID
> exactly from Meta → WhatsApp → API Setup and check the token was
> generated inside the same Business portfolio.

When the failing step is WABA-scoped the message names the
*WhatsApp Business Account ID* instead.

### Phone number is under a different WABA

*Cause:* both ids are valid, but the WABA you typed does not own the
number. Before #505 this saved fine and subscribed the wrong WABA — the
webhook simply never fired.

> Phone Number ID 111 does not belong to WhatsApp Business Account 999.
> Meta lists these numbers under it: +1 555-0100 (222), +1 555-0200
> (333). Check both values in Meta → WhatsApp → API Setup: the WABA ID
> shown there must be the one that lists this phone number.

### Number not registered with the Cloud API (code 133010)

> This phone number is not registered with the WhatsApp Cloud API yet.
> Enter the two-step verification PIN below and save again so wacrm can
> register it (POST /register).

### Wrong two-step PIN (codes 133005, 136025)

> The two-step verification PIN is wrong. Use the 6-digit PIN set in
> WhatsApp Manager → Phone numbers → Two-step verification (or reset it
> there), then save again.

Too many wrong guesses (133008 / 133009) lock attempts for a while:

> Meta has temporarily locked PIN attempts for this number after too
> many wrong guesses. Wait a while before saving again with the correct
> PIN.

### Account restricted by Meta (code 131031, 368)

Nothing in wacrm fixes this — it is a Meta policy or verification
state.

> Meta has restricted or locked this WhatsApp Business Account, so
> nothing in wacrm can connect it. Open Meta Business Manager → Account
> quality (or WhatsApp Manager → Overview) to see the restriction and
> appeal it.

### Rate limited (codes 4, 17, 32, 613, 80007, 130429, …)

> Meta is rate-limiting this app or WhatsApp Business Account right
> now. Nothing needs changing — wait a few minutes and try again.

### Temporary Meta-side failure (codes 1, 2, 131000, 133004, 133016)

> Meta returned a temporary error while reading the phone number (code
> 131000). Retry in a minute; if it keeps happening, check
> metastatus.com and quote the trace id to Meta support.

### Anything else

Unknown codes keep Meta's own words plus the trace id:

> Meta returned an error while registering the phone number (code
> 12345/6): <Meta's message>. Trace id AbCdEf.

If the server cannot reach `graph.facebook.com` at all:

> Could not reach the Meta Graph API while reading the phone number:
> fetch failed. Check that this server has outbound internet access to
> graph.facebook.com and try again.

## Credentials valid, but no messages arrive

1. Click **Test API Connection**. If it says *"The WhatsApp Business
   Account is not subscribed to this app"*, re-enter the token and save
   again — the save subscribes the WABA.
2. Click **Verify with Meta** for a per-check breakdown
   (`phone_metadata_ok`, `waba_subscribed_to_app`,
   `locally_marked_registered`). Meta can accept the credentials and
   show a subscribed WABA even when wacrm has no saved registration
   timestamp for the number.
3. If *Not registered* is the only failing check on a production number,
   find its six-digit two-step verification PIN in WhatsApp Manager. In
   wacrm, re-enter the Access Token, enter the PIN, and click **Save
   Configuration**. Meta's Developer Console test numbers are
   pre-registered. Leave the PIN blank for those numbers and use a test
   message to check delivery. When the first customer message arrives,
   wacrm records the number as registered and the *Not registered*
   banner goes away, because Meta only delivers messages to a
   registered number.
4. Confirm the webhook itself: in the Meta App → WhatsApp →
   Configuration, the callback URL must be `https://<your host>/api/whatsapp/webhook`,
   the verify token must match the one saved here, and the `messages`
   field must be subscribed. `META_APP_SECRET` in the server
   environment must be *that* app's secret, or every delivery is
   rejected with a 401 before wacrm looks at it.

## WhatsApp Web (Baileys) provider

A `baileys` account does not call the Meta Graph API and has no webhook
to configure. Its settings page shows the session status and a QR code
while pairing; the session is owned by the worker process. See
[WhatsApp Web (Baileys) provider](./whatsapp-web-baileys.md) for the
architecture, deployment and risk notes.

### Only admins can connect or disconnect

The session endpoints and the Settings → WhatsApp connect panel are
admin-only: agents and viewers cannot read the session status or start
pairing, disconnect, log out or restart it. If the connect panel is
missing, check your role under Settings → Members.

### QR code does not appear or keeps expiring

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

### `logged_out` (disconnect code 401)

The phone unlinked this device, or the stored credentials are no longer
valid. The worker stops reconnecting and clears the account's auth
state. Press **Connect** in Settings → WhatsApp and scan a new QR code.
If this keeps happening after a phone update, check that the phone is
still linked under WhatsApp → Linked devices.

### `conflict` (disconnect code 440)

Another process connected with the same session (`connectionReplaced`).
Usually this is a second worker/embedded instance using the same auth
state. Stop the duplicate (run either the `worker` service or the
embedded worker, never both) and restart the session.

### `banned` (disconnect code 403)

WhatsApp refused the session (`forbidden`). This is the unofficial
provider's ban/block risk — stop using the number for automation,
review pacing, and contact WhatsApp support if the number was blocked in
error. Do not keep retrying: the worker stops the session on 403.

### `multideviceMismatch` (disconnect code 411) or `restartRequired` (515)

- `411` means the Baileys client version and the phone's multi-device
  protocol disagree — update the pinned `baileys` dependency (see
  [Dependency pinning](./whatsapp-web-baileys.md#dependency-pinning-and-upgrade-cadence)).
- `515` is a normal restart request right after pairing; the worker
  restarts the socket once. If it loops, check the worker logs.

### Sends fail or stay queued

- Sends for a `baileys` account go to the worker. If the session is
  disconnected, logged out or banned, sends fail with a provider error
  (`whatsapp_not_connected`, 503) and queued broadcast recipients wait
  until the session is back.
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

### Messages arrive in the CRM but media is missing

Inbound media persistence is wired (`worker/media.ts`: download +
decrypt, upload to the private `chat-media` bucket at ingest, 16 MB cap,
MIME allow-list, placeholder with the reason on failure). The worker's
inbound normalizer calls it for non-text messages, so an image, video,
audio or document arrives as a stored `/api/media/...` file. A failed
download (expired keys, oversize, unsupported type) is stored as a
placeholder with the reason — check the worker logs for the message id.
Files over the 16 MB bucket cap are not stored. See the
[wiring status](./whatsapp-web-baileys.md#wiring-status-phases-16-complete).

### Where the Baileys mapping lives

- `worker/` — session manager, auth store, event normalizer, media
  downloader, outbound queue and internal server.
- `src/lib/whatsapp/transport-baileys.ts` — app-side adapter client.
- `src/lib/whatsapp/baileys-errors.ts` — disconnect/send error
  explanations.
- `src/app/api/whatsapp/session/*` — admin-only session endpoints.
- `docs/whatsapp-web-baileys.md` — full operator guide.

## Where the mapping lives

* `src/lib/whatsapp/meta-error-explain.ts` — code → explanation, field,
  and 400/502 side. Pure and unit-tested; add new codes there.
* `src/lib/whatsapp/waba-pairing.ts` — id format check and the
  phone-under-WABA check.
* `src/app/api/whatsapp/config/route.ts` — the connect flow. Every
  Meta failure returns `{ error, meta: { code, subcode, fbtrace_id,
  step, field, message } }`.
