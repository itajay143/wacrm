// ============================================================
// Write tools — registered only when WACRM_ENABLE_WRITES is set.
//
// These change data or send a WhatsApp message. They are gated so a
// read-only deployment never exposes them to the model at all. (The
// API key's scopes are still enforced server-side; a call without the
// right scope returns a clean `forbidden` error.)
// ============================================================

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { WacrmClient } from '../client.js';
import { handle, jsonResult } from './shared.js';

function isValidMediaUrl(value: string): boolean {
  if (value.startsWith('/api/media/')) {
    return /^\/api\/media\/[^\s]+$/.test(value);
  }
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

const mediaUrlSchema = z
  .string()
  .refine(isValidMediaUrl, {
    message:
      'media_url must be a public https:// URL or an /api/media/... path from one of your own messages',
  });

const structuredTemplateParamsSchema = z.object({
  body: z.array(z.string()).optional().describe('Body variable values, in order.'),
  headerText: z.string().optional().describe('Value for a text-header variable.'),
  headerMediaUrl: z
    .string()
    .optional()
    .describe('Override the header media URL for this send.'),
  headerMediaId: z
    .string()
    .optional()
    .describe('Send header media by provider media id.'),
  buttonParams: z
    .record(z.string(), z.string())
    .optional()
    .describe('Per-button values keyed by button index.'),
});

const templateSchema = z
  .object({
    name: z
      .string()
      .describe(
        "Template name from the account's template library (Meta-approved for Cloud API accounts, locally stored for WhatsApp Web accounts).",
      ),
    language: z.string().describe('Template language code, e.g. "en_US".'),
    params: z
      .union([
        z.array(z.string()).describe('Positional body variables, in order.'),
        structuredTemplateParamsSchema.describe(
          'Structured per-send values: body variables, header text/media and button values.',
        ),
      ])
      .optional()
      .describe(
        'Template variables: a positional array of body values, or a structured object with body/headerText/headerMediaUrl/buttonParams.',
      ),
  })
  .describe('Template payload — required when type is "template".');

export function registerWriteTools(server: McpServer, client: WacrmClient): void {
  server.registerTool(
    'send_message',
    {
      title: 'Send WhatsApp message',
      description:
        'Send a WhatsApp message to a phone number (E.164, e.g. +14155550123). The contact and conversation are found-or-created automatically. Use type "text" for a free-form message (only valid inside the 24-hour customer-service window guardrail; Cloud API accounts are rejected outside it), or "template" to send a template from the account\'s library (required to open a new conversation; Meta-approved templates on Cloud API accounts, locally stored templates on WhatsApp Web accounts — rendered locally by the worker). Media types (image/video/document/audio) require a media_url (a public https:// URL, or an /api/media/... URL from one of your own messages). This sends a real message to a real person — confirm the recipient and content with the user before calling.',
      inputSchema: {
        to: z.string().describe('Recipient phone number in E.164 format, e.g. +14155550123.'),
        type: z
          .enum(['text', 'template', 'image', 'video', 'document', 'audio'])
          .default('text')
          .describe('Message type. Defaults to "text".'),
        text: z
          .string()
          .optional()
          .describe('Message body for "text", or the caption for a media type.'),
        media_url: mediaUrlSchema
          .optional()
          .describe(
            'Publicly reachable https:// URL of the media file, or an /api/media/... URL from one of your own messages (required for media types).',
          ),
        filename: z.string().optional().describe('File name for a "document" send.'),
        template: templateSchema.optional(),
        reply_to_message_id: z
          .string()
          .optional()
          .describe('Optional id of a message in the same conversation to reply to.'),
      },
      annotations: { title: 'Send WhatsApp message', readOnlyHint: false, openWorldHint: true },
    },
    handle(async (args) => jsonResult(await client.sendMessage(args))),
  );

  server.registerTool(
    'create_contact',
    {
      title: 'Create contact',
      description:
        'Create a contact by phone number (E.164, required). Find-or-create: if a contact with that phone already exists, its name, email and company are left unchanged and any tags you pass are added to the tags it already has (none are removed). Optional: name, email, company, and tags (tag names, created if missing).',
      inputSchema: {
        phone: z.string().describe('Phone number in E.164 format, e.g. +14155550123.'),
        name: z.string().optional(),
        email: z.string().email().optional(),
        company: z.string().optional(),
        tags: z.array(z.string()).optional().describe('Tag names; created if they do not exist. Added to an existing contact’s tags, never replacing them.'),
      },
      annotations: { title: 'Create contact', readOnlyHint: false, openWorldHint: true },
    },
    handle(async (args) => jsonResult(await client.createContact(args))),
  );

  server.registerTool(
    'update_contact',
    {
      title: 'Update contact',
      description:
        'Update an existing contact. Only the fields you pass are changed; pass null to clear a field. Pass tags (an array of tag names) to replace the contact’s tags entirely.',
      inputSchema: {
        id: z.string().describe('Contact id.'),
        name: z.string().nullable().optional().describe('New name, or null to clear it.'),
        email: z
          .string()
          .email()
          .nullable()
          .optional()
          .describe('New email, or null to clear it.'),
        company: z.string().nullable().optional().describe('New company, or null to clear it.'),
        tags: z.array(z.string()).optional().describe('Replaces the contact’s tags.'),
      },
      annotations: { title: 'Update contact', readOnlyHint: false, openWorldHint: true },
    },
    handle(async ({ id, ...body }) => jsonResult(await client.updateContact(id, body))),
  );
}
