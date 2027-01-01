# MCP server

wacrm ships a [Model Context Protocol](https://modelcontextprotocol.io)
server so you can drive your CRM from AI assistants — Claude Desktop,
Claude Code, Cursor, and any other MCP client — in natural language:

> "How many conversations are still open today?"
> "Show the last five messages with +1 415 555 0123."
> "Send the `order_update` template to that contact."

It lives in [`mcp-server/`](../mcp-server) and is published to npm as
[`wacrm-mcp`](https://www.npmjs.com/package/wacrm-mcp). Under the hood
it's a thin wrapper over the [public API](./public-api.md), so every
request is authenticated and scoped by your instance exactly like any
other API call.

The tools are provider-neutral — they work the same against an account
on the official **Meta Cloud API** or on **WhatsApp Web (Baileys)**
(see [Providers](./public-api.md#providers) and
[WhatsApp Web (Baileys)](./whatsapp-web-baileys.md)). In short:
`whatsapp_message_id` values are opaque provider ids; templates resolve
from the account's library (Meta-approved for Cloud API accounts,
locally stored for WhatsApp Web accounts — rendered locally by the
worker); the 24-hour window is a product guardrail for both; and
`send_broadcast` on WhatsApp Web accounts is queued and paced by the
worker, so poll `get_broadcast` for progress; `cancel_broadcast` stops a
queued or active campaign (pending recipients become `cancelled` and
messages already sent are kept). Text, template and media
sends all work over WhatsApp Web; `media_url` accepts a public
`https://` URL or an `/api/media/...` URL from one of your own
messages. WhatsApp Web message receipts/status updates reach the same
API fields and webhooks as Cloud API accounts.

## Quick start

1. Create an API key in the dashboard: **Settings → API keys**. Grant
   only the scopes your assistant needs (a read-only assistant only
   needs the `*:read` scopes).
2. Add the server to your MCP client config:

   ```jsonc
   {
     "mcpServers": {
       "wacrm": {
         "command": "npx",
         "args": ["-y", "wacrm-mcp"],
         "env": {
           "WACRM_BASE_URL": "https://crm.example.com",
           "WACRM_API_KEY": "wacrm_live_xxxxxxxxxxxxxxxxxxxxxxxx"
         }
       }
     }
   }
   ```

That's **read-only** — the safe default. To let the assistant change
data or send messages, add `"WACRM_ENABLE_WRITES": "true"` (and
`"WACRM_ENABLE_BROADCASTS": "true"` for mass sends) to `env`.

## What it exposes

- **Reads (always on):** `whoami`, contacts (list/get), conversations
  (list/get), messages (list), broadcast status (`broadcasts:read` or
  `broadcasts:send`).
- **Writes (opt-in):** send a message (text, template, media, or
  interactive buttons/list), create/update a contact.
- **Broadcasts (opt-in):** launch a template broadcast (`send_broadcast`
  — requires an explicit `confirm` and is marked destructive) and cancel
  an active or queued one (`cancel_broadcast` — cancels pending
  recipients and queue rows, preserves sent messages, is idempotent, and
  is marked destructive; needs the `broadcasts:send` scope). A cancelled
  broadcast is terminal and cannot be resumed; a finished (`sent` /
  `failed`) broadcast cannot be cancelled.

## Safety

Because sending WhatsApp messages is a real side effect, the server is
**read-only until you opt in**, layered on top of the API key's own
scopes. Give an assistant a read-only key and read-only config and it
physically cannot send anything. See the
[server README](../mcp-server/README.md) for the full tool list and
safety model.
