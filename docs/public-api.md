# Public API (`/api/v1`)

The public API lets you drive your wacrm instance from your own
scripts and automations — send messages, manage contacts, launch
broadcasts — without going through the dashboard UI.

> **Status:** stable. Authentication, scopes, rate limiting, the
> messages / contacts / conversations / broadcasts endpoints, and
> outbound event [webhooks](#webhooks) all ship now.
>
> **Providers:** the API is provider-neutral. An account connects either
> the official Meta Cloud API (`provider = 'cloud_api'`, the default) or
> WhatsApp Web through the Baileys worker (`provider = 'baileys'`).
> Endpoints, field names, envelopes and webhook events are identical for
> both — see [Providers](#providers) for the delivery differences.

## Authentication

Every request authenticates with an **API key**, sent as a bearer
token:

```
Authorization: Bearer wacrm_live_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

Keys are **account-scoped**: a key acts on exactly one account, the
one it was created in. There is no cross-account access.

### Creating a key

In the dashboard: **Settings → API keys → New API key**. Only
**admins and owners** can create keys.

1. Give the key a name (after the integration that will use it).
2. Grant the **scopes** it needs — nothing more (see below).
3. Copy the key. **The full key is shown exactly once.** wacrm
   stores only a SHA-256 hash, so it can never be shown again. If you
   lose it, revoke it and create a new one.

### Revoking a key

**Settings → API keys → Revoke.** Revocation is effective on the
key's next request. Revoked keys stay in the list as an audit trail.

## Scopes

A key can do only what its scopes allow — independent of who created
it. Grant the minimum.

| Scope                | Allows                                   |
| -------------------- | ---------------------------------------- |
| `messages:send`      | Send WhatsApp messages                   |
| `messages:read`      | Read messages and delivery status        |
| `contacts:read`      | List and read contacts                   |
| `contacts:write`     | Create and update contacts               |
| `conversations:read` | List and read conversations              |
| `broadcasts:read`    | Read broadcast status and delivery counts |
| `broadcasts:send`    | Launch and cancel broadcast campaigns    |
| `webhooks:manage`    | Register and manage outbound webhooks    |

A key with **no scopes** still authenticates and can call
`GET /api/v1/me` — useful for verifying a key works.

## Response envelope

Every response uses one of two shapes:

```jsonc
// success
{ "data": { /* ... */ } }

// failure
{ "error": { "code": "forbidden", "message": "This API key is missing the 'messages:send' scope" } }
```

Branch on `error.code` (stable); `error.message` is for humans and
may be reworded.

| Status | `code`         | Meaning                                          |
| ------ | -------------- | ------------------------------------------------ |
| 401    | `unauthorized` | Missing / malformed / unknown / revoked / expired key |
| 403    | `forbidden`    | Valid key, but missing the required scope        |
| 429    | `rate_limited` | Per-key or per-IP rate limit exceeded            |
| 400    | `bad_request`  | Malformed input                                  |
| 404    | `not_found`    | No such resource                                 |
| 500    | `internal`     | Server error                                     |
| 503    | `unavailable`  | The key could not be verified right now — retry  |

## Rate limits

Requests are limited **per key**: **120 requests per minute**. Before
a key is looked up, requests are also limited **per caller IP** at
**300 requests per minute** — including malformed or unknown keys — so
key probing can't hammer the key store. The caller IP is read from the
header named by `TRUSTED_CLIENT_IP_HEADER` (see
[docker.md](./docker.md#client-ip-behind-a-reverse-proxy)); when that
variable is unset, all callers share one `unknown` bucket.

On a `429`, these headers tell you when to retry:

- `Retry-After` — seconds until the window resets
- `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`

> The limiter is in-memory and **per process**. A single-instance
> deploy (the common case for a self-hosted fork) is fine as-is. If
> you scale to multiple instances, swap the limiter for a shared
> store (Redis/Upstash) — see the note at the top of
> `src/lib/rate-limit.ts`. The limit is otherwise unenforced across
> instances.

## Endpoints

### `GET /api/v1/me`

Returns the account a key is bound to and the scopes it carries.
Requires only a valid key (no scope). Use it to verify a key works
and to discover its scopes.

```bash
curl https://your-crm.example.com/api/v1/me \
  -H "Authorization: Bearer wacrm_live_xxx"
```

```json
{
  "data": {
    "account": { "id": "…", "name": "Acme Inc" },
    "key": { "id": "…", "scopes": ["messages:send"] }
  }
}
```

### `POST /api/v1/messages`

Send a WhatsApp message to a phone number. Scope: `messages:send`. You
pass an **E.164 number**, not an internal id — the endpoint
finds-or-creates the contact + conversation, then sends. An optional
`name` names the contact only when this call creates it; an existing
contact's name is never changed.

`to` must start with `+` followed by the country code (`+14155550123`;
spaces, dashes and parentheses between the digits are fine). A number
without the `+` is rejected with `400 bad_request` even when it happens
to be the right digits: the API can't tell `14155550123` (US, with
country code) from `4155551212` (a US national number that WhatsApp would
deliver to +41, Switzerland), so it doesn't guess.

```bash
curl -X POST https://your-crm.example.com/api/v1/messages \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{ "to": "+14155550123", "type": "text", "text": "Hi 👋" }'
```

`type` is `text` (default), `template`, a media kind (`image` /
`video` / `document` / `audio`), or `interactive` (with an
`interactive_payload` of `{ "kind": "buttons" | "list", ... }`, using
the same limits as the dashboard composer). Media needs `media_url` (and optional
`filename`); `text` doubles as the caption. `media_url` is either a
public `https` URL or an `/api/media/…` URL from one of your own
messages; the server fetches the stored file and hands it to the
provider (a signed link valid for 24 hours for Cloud API accounts; for
WhatsApp Web accounts the worker downloads the bytes from storage — or
fetches the external URL through its SSRF guard — and sends them over
the session). `template` needs a
`template` object (`name` and `language` resolve a template from the
account's template library — Meta-approved for Cloud API accounts,
locally stored for WhatsApp Web accounts; see [Providers](#providers)):

```jsonc
{
  "to": "+14155550123",
  "type": "template",
  "template": {
    "name": "order_update",
    "language": "en_US",
    "params": ["A123"]        // positional body vars, or a structured object
  },
  "reply_to_message_id": "<uuid>"   // optional; must be in the same conversation
}
```

`params` may instead be a structured object for templates with header
or button values (all fields optional):

```jsonc
"params": {
  "body": ["A123", "Friday"],          // body variables, in order
  "headerText": "Order update",        // text-header variable
  "headerMediaUrl": "https://…",       // header media override
  "headerMediaId": "…",                // or a provider media id
  "buttonParams": { "0": "Confirm" }   // per-button values keyed by index
}
```

For `type: "interactive"`, pass an `interactive_payload` of reply
buttons (1–3 buttons, title ≤ 20 chars) or a list (1–10 sections, at
most 10 rows total, row title ≤ 24 chars, description ≤ 72 chars):

```jsonc
{
  "to": "+14155550123",
  "type": "interactive",
  "interactive_payload": {
    "kind": "buttons",
    "body": "Confirm your order?",
    "header": "Order update",              // optional
    "footer": "Acme",                      // optional
    "buttons": [
      { "id": "yes", "title": "Yes" },
      { "id": "no", "title": "No" }
    ]
  }
}
```

A list payload uses `kind: "list"`, `button_label`, and `sections` (each
with optional `title` and `rows` of `{ id, title, description? }`). A
malformed `reply_to_message_id` is rejected with `400 bad_request`
before the contact or conversation is created.

Response (201):

```json
{
  "data": {
    "message_id": "…",
    "whatsapp_message_id": "…",
    "conversation_id": "…",
    "contact_id": "…",
    "contact_created": true
  }
}
```

`whatsapp_message_id` is the **opaque provider id**: a Meta `wamid.…`
for Cloud API accounts, a WhatsApp Web message-key id for Baileys
accounts. Don't parse it or assume a prefix — use it only as the
correlation id for status updates, replies and webhooks.

Domain error codes beyond the table above: `whatsapp_not_configured`
(400), `window_expired` (403 — the account enforces the 24-hour
guardrail and the conversation's customer-service window has expired;
send a `template` instead), `meta_error` (502 — the request reached the
WhatsApp provider and it rejected the send; the code name is kept for
both providers),
`whatsapp_provider_unavailable` (503 — the worker for a WhatsApp Web
account is down or unreachable), `whatsapp_not_connected` (503 — the
WhatsApp Web session is not connected), `baileys_error` (400/409/502 —
a WhatsApp Web send failed; 409 when another worker holds the session
lock), `baileys_unsupported` (501 — reserved for a message type not
available over WhatsApp Web; currently no message type returns it),
`template_malformed` (500 — the local template row is corrupt),
`db_error` (500 — the message reached the provider but the local row
could not be saved).

### `GET /api/v1/contacts`

List contacts, newest first. Scope: `contacts:read`. Paginated (see
[Pagination](#pagination)). Optional filters: `?search=` (matches name
or phone) and `?tag=<tagId>`.

```json
{
  "data": [
    {
      "id": "…", "phone": "+14155550123", "name": "Jane Doe",
      "email": null, "company": "Acme", "avatar_url": null,
      "tags": [{ "id": "…", "name": "vip", "color": "#3b82f6" }],
      "referral_source": {
        "source_type": "ad", "source_id": "…",
        "source_url": "https://fb.me/…", "headline": "Spring sale",
        "ctwa_clid": "…"
      },
      "referral_received_at": "…",
      "created_at": "…", "updated_at": "…"
    }
  ],
  "meta": { "next_cursor": "…" }
}
```

`referral_source` is the contact's first-touch lead source: the
`referral` object Meta attaches to the first inbound message that came
from a Click-to-WhatsApp ad or a post (Cloud API accounts; WhatsApp Web
accounts have no referral data). Only the first one is kept, so
later referrals never overwrite it. Possible keys are `source_type`
(`ad` or `post`), `source_id`, `source_url`, `headline`, `body`,
`media_type`, `image_url`, `video_url`, `thumbnail_url` and `ctwa_clid`;
absent ones are omitted. `referral_received_at` is when that message
was sent. Both are `null` for contacts that did not arrive through a
referral, and both are read-only.

### `POST /api/v1/contacts`

Create a contact. Scope: `contacts:write`. `phone` (E.164, leading `+`
and country code required — same rule as `POST /api/v1/messages`) is
required; `name`, `email`, `company`, and `tags` (an array of tag names,
created if missing) are optional. **Find-or-create by phone:** an existing
match returns `200` with the existing contact; a new contact returns
`201`. For an existing contact, `name`, `email` and `company` are left
unchanged and `tags` are **added** to the tags it already has (none are
removed); use `PATCH` to replace its tags. The response body is the serialized contact (same shape as the
list rows above).

### `GET` / `PATCH /api/v1/contacts/{id}`

Read or update one contact. Scopes: `contacts:read` / `contacts:write`.
`PATCH` updates only the fields you send (`name`, `email`, `company`);
pass `tags` (an array of tag names) to replace the contact's tags. A
contact in another account returns `404`.

### `GET /api/v1/conversations`

List conversations, newest first. Scope: `conversations:read`.
Paginated. Optional filters: `?status=` (`open` / `pending` / `closed`)
and `?contact_id=`. Each conversation embeds its contact + tags.

### `GET /api/v1/conversations/{id}`

Read one conversation. Scope: `conversations:read`. `404` if it belongs
to another account.

### `GET /api/v1/conversations/{id}/messages`

List a conversation's messages, newest first. Scope: `messages:read`.
Paginated. Each message includes its `direction` (`inbound` /
`outbound`), `status` (delivery state), `whatsapp_message_id`, and
`content_*`. The conversation is verified to belong to your account
first (`404` otherwise).

Attachments stored by wacrm have a `media_url` of the form
`/api/media/<bucket>/<path>`, relative to your deployment. The storage
buckets are private, so fetch it from your deployment with the same
`Authorization: Bearer …` header (scope `messages:read`). The response
is a `302` redirect to a signed Supabase Storage URL that expires after
15 minutes. Media belonging to another account returns `404`.

### `POST /api/v1/broadcasts`

Launch a template broadcast to a list of recipients. Scope:
`broadcasts:send`. The broadcast + its recipient rows are persisted
immediately and the sends fan out in the background, so the call
returns fast — poll `GET /api/v1/broadcasts/{id}` for progress.

```bash
curl -X POST https://your-crm.example.com/api/v1/broadcasts \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{
        "name": "July promo",
        "template_name": "promo_july",
        "template_language": "en_US",
        "recipients": [
          { "to": "+14155550123", "params": ["Jane"] },
          { "to": "+14155550124" }
        ]
      }'
```

Recipients are capped at **1000 per request** — split larger sends.
Invalid phone numbers — including any without a leading `+` and country
code — are dropped and counted as `rejected`; if none are valid the
request fails with `400 bad_request`. Recipients that resolve to a
contact already listed earlier in the same request are messaged once and
counted as `duplicates`. On WhatsApp Web accounts the template must
exist in the account's local library (`template_not_found` 400;
`template_malformed` 500). Response (202):

```json
{
  "data": {
    "broadcast_id": "…",
    "status": "sending",
    "total_recipients": 2,
    "accepted": 2,
    "rejected": 0,
    "duplicates": 0
  }
}
```

### `GET /api/v1/broadcasts/{id}`

Broadcast status + counts. Scope: `broadcasts:read` (or
`broadcasts:send`, so a launch key can poll its own campaigns). `status`
moves `sending` → `sent` / `failed` / `cancelled` (see cancel below);
`delivered_count` / `read_count` keep climbing as delivery receipts
arrive (Meta webhooks for Cloud API accounts, the worker's receipt
events for WhatsApp Web accounts). `404` for another account's broadcast.

For Cloud API accounts the fan-out runs in the request's background
`after()` window; for WhatsApp Web accounts the recipients are queued
and sent by the worker with per-account pacing, so a large broadcast
takes longer to drain but survives restarts. The response shape and the
status ladder are the same for both.

### `POST /api/v1/broadcasts/{id}/cancel`

Cancel an active or queued broadcast. Scope: `broadcasts:send`.
Idempotent — cancelling an already-cancelled broadcast returns `200`
with `already_cancelled: true` and changes nothing.

Cancellation takes effect atomically: pending recipients become
`cancelled` and will not be messaged, queued (and in-flight) queue rows
become `cancelled`, and the broadcast becomes `cancelled`. Messages
already sent are preserved in broadcast history and their statuses
(`sent` / `delivered` / `read` / `replied`) are untouched. A message
already in flight when cancel lands either completes as `sent` (the
message left the device) or stays `cancelled` if it was not sent —
never both, and never resent. A cancelled broadcast is terminal: it
cannot be resumed or force-resumed. A finished broadcast (`sent` or
`failed`) cannot be cancelled.

```bash
curl -X POST https://your-crm.example.com/api/v1/broadcasts/3f2b8c1e-…/cancel \
  -H "Authorization: Bearer wacrm_live_xxx"
```

Response (`200`):

```json
{
  "data": {
    "broadcast_id": "…",
    "status": "cancelled",
    "already_cancelled": false,
    "cancelled_recipients": 12,
    "cancelled_queue_rows": 12,
    "in_flight": 1
  }
}
```

`in_flight` is the number of queue rows that were being sent when
cancel ran. Errors: `404 not_found` for a missing or another account's
broadcast; `409 not_cancellable` for a `sent` / `failed` broadcast.
`cancelled` recipients are not counted in `sent_count` / `failed_count`;
`total_recipients` still includes them.

## Providers

An account's WhatsApp provider is a server-side setting
(`whatsapp_config.provider`): **`cloud_api`** (the official Meta
WhatsApp Business Cloud API, the default) or **`baileys`** (WhatsApp Web
through the self-hosted worker, connected by QR pairing). The public
API hides the choice behind the same contract:

- **Opaque message ids.** `whatsapp_message_id` is the provider's own
  id — a Meta `wamid.…` for `cloud_api` accounts, a WhatsApp Web
  message-key id for `baileys` accounts. It is stable per message and
  never changes, but its format is provider-specific. Treat it as an
  opaque string; don't parse it or match on a prefix.
- **Templates.** `type: "template"` and `POST /api/v1/broadcasts`
  resolve `template_name` / `template_language` against the account's
  template library. `cloud_api` accounts use Meta-approved templates
  (submitted/synced from Meta). `baileys` accounts use locally stored
  templates created in the dashboard — no Meta approval step, active as
  soon as they are saved. Field names, variable substitution
  (`params`, positional array or structured object) and the send
  contract are identical. For `baileys` the worker renders the local
  template (text, media header, footer, quick replies) into WhatsApp Web
  messages; native buttons/lists are used when the template fits
  WhatsApp Web limits and a numbered-text fallback otherwise. A template
  that does not exist locally fails with `baileys_error` (400) for
  `POST /api/v1/messages` and `template_not_found` (400) for
  `POST /api/v1/broadcasts`; a corrupt row fails with
  `template_malformed` (500).
- **24-hour guardrail.** Enforced server-side for both providers by
  default in every shared send path (dashboard composer, `POST
  /api/v1/messages`, Flows, automations and AI auto-reply): free-form
  `text`/media/interactive sends outside the conversation's 24-hour
  customer-service window are rejected with `window_expired` (403). The
  inbox timer/template gate mirrors the same resolution (per-account
  `whatsapp_config.enforce_24h_window`, global
  `WHATSAPP_ENFORCE_24H_WINDOW`); `cloud_api` always stays enforced,
  while a `baileys` account can switch the product guardrail off. Send a
  `template` (always allowed) to reopen a conversation.
- **Broadcasts.** `POST /api/v1/broadcasts` persists the broadcast and
  its recipients and returns `202` for both providers. `cloud_api`
  accounts fan out in the background; `baileys` accounts enqueue the
  recipients into the worker's paced outbound queue (token-bucket rate
  limit + jitter + retry/backoff). The worker renders each local
  template, sends it over the session, updates the recipient row
  (status, opaque `whatsapp_message_id`, error) and finalizes the
  broadcast to `sent` / `failed` once no recipient is left pending.
  Queue rows survive restarts and retry retryable failures with
  exponential backoff. `POST /api/v1/broadcasts/{id}/cancel` works for
  both providers: it cancels pending recipients and active queue rows,
  stops further sends, keeps already-sent messages, and leaves the
  broadcast in the terminal `cancelled` status. The worker's claim
  query skips rows of cancelled broadcasts, so a cancelled campaign is
  never picked up again. Poll `GET /api/v1/broadcasts/{id}` the same
  way for both.
- **Inbound events.** `message.received`, `message.status_updated` and
  `conversation.created` come from the shared inbound pipeline with the
  same payload shapes for both providers — including
  `message.status_updated` from Meta status webhooks or from Baileys
  `messages.update` / `message-receipt.update` receipts (normalized by
  `baileys-status.ts`).
- **Media.** `media_url` accepts a public `https://` URL or an
  `/api/media/…` URL from one of your own messages. The server fetches
  stored files and hands them to the provider (a 24-hour signed link for
  `cloud_api`; for `baileys` the worker downloads stored refs or
  fetches external URLs through its SSRF guard and sends the bytes over
  the session).

See [WhatsApp Web (Baileys) provider](./whatsapp-web-baileys.md) for the
WhatsApp Web setup, risks and limitations.

## Pagination

Every list endpoint pages the same way. Request a page size with
`?limit=` (default 50, max 100) and read the next page with the opaque
`meta.next_cursor` from the previous response:

```
GET /api/v1/contacts?limit=50
→ { "data": [ … ], "meta": { "next_cursor": "eyJ…" } }

GET /api/v1/contacts?limit=50&cursor=eyJ…
→ { "data": [ … ], "meta": { "next_cursor": null } }   // last page
```

Cursors are keyset-based (stable under concurrent inserts). Pass the
cursor back verbatim — don't parse it. `next_cursor: null` means the
last page. A malformed or tampered cursor is ignored and the first page
is returned.

## Webhooks

Rather than polling, register an endpoint and wacrm will POST to it when
things happen in your account. **Migrations required:** apply
`supabase/migrations/028_webhook_endpoints.sql`, plus
`044_internal_definer_grants.sql` and `054_webhook_status_integrity.sql`
(webhook delivery counters and status parking).

### Events

| Event                    | Fires when                                        |
| ------------------------ | ------------------------------------------------- |
| `message.received`       | An inbound message arrives from a contact         |
| `message.status_updated` | A message you sent changed delivery status        |
| `conversation.created`   | A new conversation is opened for a contact (by an inbound message or `POST /api/v1/messages`) |

### Managing endpoints

All under scope `webhooks:manage`.

- `POST /api/v1/webhooks` — register `{ "url": "https://…", "events": ["message.received"] }`. `url` must be `https://` and must not embed a username or password (`https://user:pass@…` is rejected with `400`; verify deliveries with the signing secret instead). **The response includes `secret` exactly once** — store it to verify signatures; wacrm keeps only an encrypted copy.
- `GET /api/v1/webhooks` — list your endpoints (never returns the secret).
- `GET /api/v1/webhooks/{id}` — read one.
- `PATCH /api/v1/webhooks/{id}` — update `url`, `events`, or `is_active` (re-enabling clears the failure counter).
- `DELETE /api/v1/webhooks/{id}` — remove one.

```bash
curl -X POST https://your-crm.example.com/api/v1/webhooks \
  -H "Authorization: Bearer wacrm_live_xxx" \
  -H "Content-Type: application/json" \
  -d '{ "url": "https://example.com/hooks/wacrm", "events": ["message.received"] }'
# → 201 { "data": { "id": "…", "url": "…", "events": [...], "secret": "whsec_…" } }
```

### Delivery payload

Every delivery is a POST with this envelope; `id` is a unique per-
delivery uuid you can dedupe on, and `data` varies by `event`:

```json
{
  "id": "8f3c…",
  "event": "message.received",
  "occurred_at": "2026-07-01T12:00:00.000Z",
  "account_id": "…",
  "data": { /* per-event, see below */ }
}
```

`data` by event:

```jsonc
// message.received
{ "conversation_id": "…", "contact_id": "…", "whatsapp_message_id": "…", "content_type": "text", "text": "Hi 👋" }
// conversation.created
{ "conversation_id": "…", "contact_id": "…" }
// message.status_updated
{ "whatsapp_message_id": "…", "conversation_id": "…", "status": "delivered" }
```

`whatsapp_message_id` in every payload is the same opaque provider id
returned by `POST /api/v1/messages` and listed by
`GET /api/v1/conversations/{id}/messages` (a Meta `wamid.…` or a
WhatsApp Web key id). Events come from the shared inbound pipeline for
both providers — including WhatsApp Web receipts/status updates
normalized by `baileys-status.ts` — so a webhook integration does not
need to know which provider the account uses.

Headers: `X-Wacrm-Event`, `X-Wacrm-Webhook-Id`, and `X-Wacrm-Signature`.

### Verifying the signature

`X-Wacrm-Signature: t=<unix_seconds>,v1=<hex>` where `v1 =
HMAC-SHA256(secret, "${t}.${rawBody}")`. Recompute it over the **raw
request body** and compare in constant time; reject if `t` is more than
a few minutes old (replay protection).

```js
const [, t, v1] = header.match(/t=(\d+),v1=([0-9a-f]+)/);
const expected = crypto.createHmac('sha256', secret)
  .update(`${t}.${rawBody}`).digest('hex');
const ok = crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(v1));
```

### Delivery semantics

Delivery is **best-effort**: a single attempt per event with a short
timeout, and **redirects are not followed**. `message.status_updated`
covers messages wacrm stores (inbox + API sends), not broadcast-only
sends, and — because providers re-send and re-order status callbacks —
the same status may arrive more than once or out of order; **dedupe on
`id` and don't assume ordering**. Each consecutive failure increments
`failure_count`; after enough consecutive failures the endpoint is
auto-disabled (`is_active: false`) — re-enable it with `PATCH` (which
resets the counter). Durable retry-with-backoff (a delivery queue) is a
future enhancement; today, treat missed deliveries as possible and
reconcile with the read endpoints when it matters.

**Target restrictions (SSRF).** The `url` must be `https://` and must
resolve to a public address — requests to `localhost`, private/RFC1918
ranges, link-local (incl. cloud metadata `169.254.169.254`), and similar
internal targets are refused at delivery time.

## Roadmap

The public API now covers messaging, contacts, conversations,
broadcasts, and outbound webhooks — the full scope of
[#245](https://github.com/ArnasDon/wacrm/issues/245). Future ideas
(deals/pipelines, templates, flows, a delivery queue for webhooks) are
not yet scheduled.
