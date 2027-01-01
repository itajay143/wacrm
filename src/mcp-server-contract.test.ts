import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// The MCP server is a separate package (`mcp-server/`, published as
// `wacrm-mcp`) and is a thin wrapper over the public `/api/v1` surface.
// Its tool names, argument names and return shapes are part of the
// public contract, and its wording must stay provider-neutral after the
// WhatsApp Web (Baileys) migration: templates are no longer Meta-only
// and the 24-hour window is a product guardrail rather than a Meta
// approval rule. These tests read the MCP sources as text — like the
// i18n source-scan tests — so they run in the root suite without
// installing the MCP package's own dependencies.

const ROOT = process.cwd();
const MCP = join(ROOT, 'mcp-server');

function read(...parts: string[]): string {
  return readFileSync(join(...parts), 'utf8');
}

const writeTool = read(MCP, 'src', 'tools', 'write.ts');
const broadcastTool = read(MCP, 'src', 'tools', 'broadcast.ts');
const readTool = read(MCP, 'src', 'tools', 'read.ts');
const mcpClient = read(MCP, 'src', 'client.ts');
const mcpReadme = read(MCP, 'README.md');
const mcpDocs = read(ROOT, 'docs', 'mcp.md');
const publicApiDocs = read(ROOT, 'docs', 'public-api.md');

describe('MCP server tool contract', () => {
  it('registers the same tool names as before the provider migration', () => {
    const all = `${writeTool}\n${broadcastTool}\n${readTool}`;
    const registered = [...all.matchAll(/registerTool\(\s*'([^']+)'/g)].map((m) => m[1]);
    expect(registered.sort()).toEqual(
      [
        'whoami',
        'list_contacts',
        'get_contact',
        'list_conversations',
        'get_conversation',
        'list_messages',
        'get_broadcast',
        'send_message',
        'create_contact',
        'update_contact',
        'send_broadcast',
        'cancel_broadcast',
      ].sort()
    );
  });

  it('keeps the send_message input schema and template payload unchanged', () => {
    const sendMessage = writeTool.slice(
      writeTool.indexOf("registerTool(\n    'send_message'"),
      writeTool.indexOf("registerTool(\n    'create_contact'")
    );
    for (const field of [
      'to:',
      'type:',
      'text:',
      'media_url:',
      'filename:',
      'template:',
      'interactive_payload:',
      'reply_to_message_id:',
    ]) {
      expect(sendMessage, `send_message is missing ${field}`).toContain(field);
    }
    // The template payload keeps name/language/params (positional array or structured object).
    expect(sendMessage).toContain('templateSchema.optional()');
    expect(writeTool).toContain('name: z');
    expect(writeTool).toContain('language: z.string()');
    expect(writeTool).toContain('params: z');
    expect(writeTool).toContain(
      ".enum(['text', 'template', 'image', 'video', 'document', 'audio', 'interactive'])"
    );
  });

  it('send_message supports interactive buttons and list payloads', () => {
    expect(writeTool).toContain('interactivePayloadSchema');
    expect(writeTool).toContain("kind: z.literal('buttons')");
    expect(writeTool).toContain("kind: z.literal('list')");
    expect(writeTool).toContain('button_label: z');
    expect(writeTool).toContain('interactive_payload: interactivePayloadSchema');
  });

  it('keeps the send_broadcast input schema and confirm gate unchanged', () => {
    for (const field of [
      'name: z.string()',
      'template_name: z',
      'template_language: z.string()',
      'recipients: z',
      'confirm: z',
    ]) {
      expect(broadcastTool, `send_broadcast is missing ${field}`).toContain(field);
    }
    expect(broadcastTool).toContain('confirm !== true');
    expect(broadcastTool).toContain('.max(1000)');
    expect(broadcastTool).toContain('destructiveHint: true');
  });

  it('exposes cancel_broadcast with an id schema and the broadcasts:send API call', () => {
    const cancelTool = broadcastTool.slice(
      broadcastTool.indexOf("registerTool(\n    'cancel_broadcast'")
    );
    expect(cancelTool).toContain("id: z.string()");
    expect(cancelTool).toContain('broadcasts:send');
    expect(cancelTool).toContain('not_cancellable');
    expect(cancelTool).toContain('destructiveHint: true');
    expect(mcpClient).toContain('cancelBroadcast(id: string)');
    expect(mcpClient).toContain('/broadcasts/${encodeURIComponent(id)}/cancel');
    expect(mcpDocs).toContain('cancel_broadcast');
    expect(mcpReadme).toContain('cancel_broadcast');
  });
});

describe('MCP server wording after Cloud API removal', () => {
  it('describes templates as locally stored, never Meta-approved', () => {
    // The Cloud API lifecycle is gone: every account uses locally
    // stored templates rendered by the WhatsApp Web worker.
    expect(writeTool).not.toMatch(/Meta-approved template name/i);
    expect(broadcastTool).not.toMatch(/Meta-approved template name/i);
    expect(writeTool).not.toMatch(/send an approved template/i);
    expect(writeTool).not.toMatch(/Cloud API accounts/i);
    expect(broadcastTool).not.toMatch(/Cloud API accounts/i);
    expect(writeTool).toMatch(/local template library/i);
    expect(broadcastTool).toMatch(/local template library/i);
  });

  it('validates media_url as an http(s) URL or an /api/media path from the account', () => {
    // The API accepts a public https URL or a stored `/api/media/...`
    // reference; the old `z.string().url()` rejected the relative form.
    expect(writeTool).toContain('isValidMediaUrl');
    expect(writeTool).toContain('/api/media/');
    expect(writeTool).not.toContain('media_url: z\n          .string()\n          .url()');
    expect(writeTool).toContain('mediaUrlSchema');
  });

  it('accepts structured template params (local templates) alongside positional arrays', () => {
    expect(writeTool).toContain('structuredTemplateParamsSchema');
    expect(writeTool).toContain('.union([');
    for (const field of ['body:', 'headerText:', 'headerMediaUrl:', 'buttonParams:']) {
      expect(writeTool, `structured params missing ${field}`).toContain(field);
    }
  });

  it('lets update_contact clear fields with null (matching PATCH /contacts/{id})', () => {
    expect(writeTool).toMatch(/name: z\.string\(\)\.nullable\(\)\.optional\(\)/);
    expect(writeTool).toMatch(/email: z\s*\.string\(\)\s*\.email\(\)\s*\.nullable\(\)/);
    expect(writeTool).toMatch(/company: z\.string\(\)\.nullable\(\)\.optional\(\)/);
  });

  it('documents the 24-hour guardrail and broadcast pacing for WhatsApp Web', () => {
    expect(writeTool).toMatch(/24-hour/);
    expect(writeTool).toMatch(/WhatsApp Web/);
    expect(broadcastTool).toMatch(/paced|queue/i);
  });

  it('docs/mcp.md and mcp-server/README.md describe WhatsApp Web, the removal and opaque ids', () => {
    for (const doc of [mcpReadme, mcpDocs]) {
      expect(doc).toMatch(/Cloud\s+API provider has been removed/i);
      expect(doc).toMatch(/WhatsApp Web\s+\(Baileys\)/);
      expect(doc).toMatch(/opaque/);
      expect(doc).toMatch(/template/i);
      expect(doc).toMatch(/24-hour/);
      expect(doc).not.toMatch(/Meta-approved templates for Cloud API/i);
    }
  });

  it('docs/public-api.md documents the WhatsApp Web contract', () => {
    expect(publicApiDocs).toContain('## Providers');
    expect(publicApiDocs).toMatch(/Cloud\s+API provider has been removed/i);
    expect(publicApiDocs).toMatch(/opaque provider id/i);
    expect(publicApiDocs).toContain('whatsapp_provider_unavailable');
    expect(publicApiDocs).toMatch(/24-hour guardrail/i);
    expect(publicApiDocs).toMatch(/locally stored/i);
  });

  it('documents the broadcasts:read scope and interactive/structured params', () => {
    expect(publicApiDocs).toContain('`broadcasts:read`');
    expect(mcpReadme).toContain('`broadcasts:read`');
    expect(mcpReadme).toContain('interactive');
    expect(publicApiDocs).toContain('interactive_payload');
    expect(publicApiDocs).toContain('headerText');
    expect(publicApiDocs).toContain('buttonParams');
  });

  it('docs no longer describe the completed Phase 3-4 wiring as pending', () => {
    // WACR-10 wired template/media/interactive sends, status receipts and
    // queued broadcast template dispatch; the docs must not tell
    // integrators those paths return baileys_unsupported.
    for (const doc of [mcpReadme, mcpDocs, publicApiDocs]) {
      expect(doc).not.toMatch(/until the post-merge wiring pass/i);
      expect(doc).not.toMatch(/recorded failed as unsupported/i);
      expect(doc).not.toMatch(/wiring pass lands/i);
    }
    for (const doc of [mcpReadme, mcpDocs]) {
      expect(doc).not.toMatch(/send_message[^.]*return `?baileys_unsupported`? \(501\)/i);
    }
    expect(publicApiDocs).not.toMatch(/media sends over `baileys` return `baileys_unsupported`/i);
    expect(publicApiDocs).toMatch(/template_not_found/);
  });
});

describe('stale pre-wiring docs stay corrected', () => {
  const troubleshooting = read(ROOT, 'docs', 'whatsapp-connection-troubleshooting.md');
  const changelog = read(ROOT, 'CHANGELOG.md');
  const baileysGuide = read(ROOT, 'docs', 'whatsapp-web-baileys.md');
  const rollout = read(ROOT, 'docs', 'whatsapp-web-baileys-rollout.md');
  const dockerDocs = read(ROOT, 'docs', 'docker.md');

  it('troubleshooting no longer claims sends/inbound media await a wiring pass', () => {
    expect(troubleshooting).not.toMatch(/wiring-status-after-phases-14/);
    expect(troubleshooting).not.toMatch(/until the post-merge wiring pass/i);
    expect(troubleshooting).not.toMatch(/text-only event normalizer/i);
    expect(troubleshooting).not.toMatch(/wiring pass lands/i);
  });

  it('CHANGELOG no longer says media/template/interactive await the wiring pass', () => {
    expect(changelog).not.toMatch(/until the wiring pass lands/i);
    expect(changelog).not.toMatch(/still need the post-merge wiring pass/i);
    expect(changelog).not.toMatch(/template dispatch completes with\s+the wiring pass/i);
  });

  it('broadcast docs describe cancellation accurately and keep resume scopes', () => {
    expect(baileysGuide).not.toMatch(/scope: 'failed' \| 'cancelled'/);
    expect(baileysGuide).not.toMatch(/`cancelled` re-queues/);
    expect(baileysGuide).not.toMatch(/failed or cancelled recipients/i);
    expect(baileysGuide).not.toMatch(/There is no cancel endpoint/);
    expect(changelog).not.toMatch(/failed\/cancelled/);
    expect(rollout).not.toMatch(/cancel\/stop on disconnect/i);
    expect(rollout).not.toMatch(/Cancel a broadcast if needed/i);
    expect(rollout).not.toMatch(/there is no cancel endpoint/i);
    expect(baileysGuide).toContain("scope: 'pending' | 'failed' | 'all'");
    expect(baileysGuide).toContain('/cancel');
    expect(baileysGuide).toContain('cancelled');
    expect(publicApiDocs).toContain('POST /api/v1/broadcasts/{id}/cancel');
    expect(publicApiDocs).toContain('not_cancellable');
    expect(mcpDocs).toContain('cancel_broadcast');
  });

  it('rollout §10.2 uses real columns and lists Meta-only surfaces', () => {
    expect(rollout).not.toMatch(/`messages\.whatsapp_message_id` as an opaque provider id/);
    expect(rollout).toMatch(/`messages\.message_id` is the opaque provider id/);
    expect(rollout).toContain('broadcast_recipients.whatsapp_message_id');
    expect(rollout).toContain('app_secret_binding');
    expect(rollout).toContain('mirror_inbound_media');
    expect(rollout).toContain('enforce_24h_window');
    expect(rollout).toContain('pending_message_statuses.wamid');
    expect(rollout).toContain('whatsapp_auth_creds');
  });

  it('docs/docker.md documents the opt-in whatsapp-web worker profile', () => {
    expect(dockerDocs).toContain('whatsapp-web');
    expect(dockerDocs).toMatch(/profile/i);
  });

  it('public-api.md documents server-side guardrail enforcement and window_expired', () => {
    expect(publicApiDocs).toContain('window_expired');
    expect(publicApiDocs).toMatch(/Enforced server-side/i);
  });
});

describe('MCP package manifests stay in sync', () => {
  it('package.json, server.json and the runtime banner agree on the version', () => {
    const pkg = JSON.parse(read(MCP, 'package.json')) as { version: string };
    const server = JSON.parse(read(MCP, 'server.json')) as {
      version: string;
      packages: Array<{ version: string }>;
    };
    const index = read(MCP, 'src', 'index.ts');
    expect(server.version).toBe(pkg.version);
    expect(server.packages.every((p) => p.version === pkg.version)).toBe(true);
    expect(index).toContain(`const VERSION = '${pkg.version}'`);
  });
});
