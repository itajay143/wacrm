import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WacrmApiError, WacrmClient } from '../mcp-server/src/client.ts';
import { loadConfig } from '../mcp-server/src/config.ts';

// The MCP tool modules live in a separate package with its own deps
// (`mcp-server/node_modules`). Load them dynamically through a variable
// specifier so the root `tsc` pass (which runs before the MCP package's
// `npm ci` in CI) doesn't try to resolve those package-private types;
// Vitest still transforms and imports the TypeScript at runtime.
interface McpConfig {
  baseUrl: string;
  apiKey: string;
  enableWrites: boolean;
  enableBroadcasts: boolean;
}
type ToolRegistrar = (server: never, client: WacrmClient, config: McpConfig) => string[];
let registerTools: ToolRegistrar;

beforeAll(async () => {
  const modulePath = '../mcp-server/src/tools/index.ts';
  const mod = (await import(modulePath)) as { registerTools: ToolRegistrar };
  registerTools = mod.registerTools;
});

interface RegisteredTool {
  name: string;
  config: {
    title?: string;
    description?: string;
    inputSchema: Record<string, { safeParse: (value: unknown) => { success: boolean } }>;
    annotations?: Record<string, unknown>;
  };
  handler: (args: Record<string, unknown>) => Promise<{
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
  }>;
}

function fakeServer() {
  const tools = new Map<string, RegisteredTool>();
  return {
    tools,
    server: {
      registerTool: (
        name: string,
        config: RegisteredTool['config'],
        handler: RegisteredTool['handler'],
      ) => {
        tools.set(name, { name, config, handler });
      },
    },
  };
}

interface RecordedCall {
  method: string;
  url: string;
  authorization: string | null;
  body: unknown;
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

let calls: RecordedCall[];
let responder: (call: RecordedCall) => Response;

beforeEach(() => {
  calls = [];
  responder = () => jsonResponse(200, { data: { ok: true } });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const call: RecordedCall = {
        method: init?.method ?? 'GET',
        url: String(input),
        authorization: headers.Authorization ?? null,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      };
      calls.push(call);
      return responder(call);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const config: McpConfig = {
  baseUrl: 'https://crm.example.test',
  apiKey: 'wacrm_live_test',
  enableWrites: true,
  enableBroadcasts: true,
};

function setup(overrides: Partial<typeof config> = {}) {
  const client = new WacrmClient({ ...config, ...overrides });
  const { server, tools } = fakeServer();
  registerTools(server as never, client, { ...config, ...overrides });
  return tools;
}

async function call(
  tools: Map<string, RegisteredTool>,
  name: string,
  args: Record<string, unknown> = {},
) {
  const tool = tools.get(name);
  if (!tool) throw new Error(`tool ${name} is not registered`);
  return tool.handler(args);
}

function payload(result: Awaited<ReturnType<typeof call>>) {
  return JSON.parse(result.content[0].text);
}

describe('MCP tool registration', () => {
  it('registers only read tools when writes are disabled', () => {
    const tools = setup({ enableWrites: false, enableBroadcasts: false });
    expect([...tools.keys()].sort()).toEqual(
      [
        'whoami',
        'list_contacts',
        'get_contact',
        'list_conversations',
        'get_conversation',
        'list_messages',
        'get_broadcast',
      ].sort(),
    );
  });

  it('registers write and broadcast tools behind their flags', () => {
    const tools = setup();
    expect(tools.has('send_message')).toBe(true);
    expect(tools.has('create_contact')).toBe(true);
    expect(tools.has('update_contact')).toBe(true);
    expect(tools.has('send_broadcast')).toBe(true);
    const writesOnly = setup({ enableBroadcasts: false });
    expect(writesOnly.has('send_broadcast')).toBe(false);
    expect(writesOnly.has('send_message')).toBe(true);
  });
});

describe('MCP read tools against the v1 API', () => {
  it('whoami calls GET /api/v1/me with the bearer key', async () => {
    responder = () =>
      jsonResponse(200, {
        data: {
          account: { id: 'acct-1', name: 'Acme' },
          key: { id: 'key-1', scopes: ['messages:read'] },
        },
      });
    const result = await call(setup(), 'whoami');
    expect(calls[0]).toMatchObject({
      method: 'GET',
      url: 'https://crm.example.test/api/v1/me',
      authorization: 'Bearer wacrm_live_test',
    });
    expect(payload(result).data.key.scopes).toEqual(['messages:read']);
  });

  it('list_contacts forwards filters + pagination and returns next_cursor', async () => {
    responder = () =>
      jsonResponse(200, {
        data: [{ id: 'c1', phone: '+14155550123' }],
        meta: { next_cursor: 'cur-2' },
      });
    const result = await call(setup(), 'list_contacts', {
      search: '+14155550123',
      tag: 'tag-1',
      limit: 10,
      cursor: 'cur-1',
    });
    const url = new URL(calls[0].url);
    expect(url.pathname).toBe('/api/v1/contacts');
    expect(url.searchParams.get('search')).toBe('+14155550123');
    expect(url.searchParams.get('tag')).toBe('tag-1');
    expect(url.searchParams.get('limit')).toBe('10');
    expect(url.searchParams.get('cursor')).toBe('cur-1');
    expect(payload(result)).toEqual({
      data: [{ id: 'c1', phone: '+14155550123' }],
      next_cursor: 'cur-2',
    });
  });

  it('get_contact / get_conversation / get_broadcast encode ids and map paths', async () => {
    const tools = setup();
    await call(tools, 'get_contact', { id: 'c/1' });
    await call(tools, 'list_conversations', { status: 'open', contact_id: 'c1' });
    await call(tools, 'get_conversation', { id: 'cv1' });
    await call(tools, 'list_messages', { conversation_id: 'cv1', limit: 5 });
    await call(tools, 'get_broadcast', { id: 'b1' });
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      '/api/v1/contacts/c%2F1',
      '/api/v1/conversations',
      '/api/v1/conversations/cv1',
      '/api/v1/conversations/cv1/messages',
      '/api/v1/broadcasts/b1',
    ]);
    expect(new URL(calls[1].url).searchParams.get('status')).toBe('open');
    expect(new URL(calls[3].url).searchParams.get('limit')).toBe('5');
  });

  it('passes opaque WhatsApp Web (Baileys) provider ids through unchanged', async () => {
    responder = () =>
      jsonResponse(200, {
        data: [
          {
            id: 'm1',
            whatsapp_message_id: '3EB0ABC123DEF',
            status: 'delivered',
            direction: 'outbound',
          },
        ],
        meta: { next_cursor: null },
      });
    const result = await call(setup(), 'list_messages', { conversation_id: 'cv1' });
    expect(payload(result).data[0].whatsapp_message_id).toBe('3EB0ABC123DEF');
  });
});

describe('MCP write tools', () => {
  it('send_message posts text to /api/v1/messages and returns the opaque id', async () => {
    responder = () =>
      jsonResponse(201, {
        data: {
          message_id: 'm1',
          whatsapp_message_id: '3EB0OUT1',
          conversation_id: 'cv1',
          contact_id: 'c1',
          contact_created: false,
        },
      });
    const result = await call(setup(), 'send_message', {
      to: '+14155550123',
      type: 'text',
      text: 'Hello',
    });
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: 'https://crm.example.test/api/v1/messages',
    });
    expect(calls[0].body).toEqual({ to: '+14155550123', type: 'text', text: 'Hello' });
    expect(payload(result).data.whatsapp_message_id).toBe('3EB0OUT1');
  });

  it('send_message accepts positional and structured template params', async () => {
    const tools = setup();
    await call(tools, 'send_message', {
      to: '+14155550123',
      type: 'template',
      template: { name: 'order_update', language: 'en_US', params: ['A123'] },
    });
    await call(tools, 'send_message', {
      to: '+14155550123',
      type: 'template',
      template: {
        name: 'order_update',
        language: 'en_US',
        params: { body: ['A123'], headerText: 'Hi', buttonParams: { 0: 'x' } },
      },
    });
    expect(calls[0].body).toMatchObject({
      template: { name: 'order_update', params: ['A123'] },
    });
    expect(calls[1].body).toMatchObject({
      template: {
        params: { body: ['A123'], headerText: 'Hi', buttonParams: { 0: 'x' } },
      },
    });
    const schema = tools.get('send_message')!.config.inputSchema;
    expect(
      schema.template.safeParse({
        name: 'order_update',
        language: 'en_US',
        params: { body: ['A123'] },
      }).success,
    ).toBe(true);
    expect(
      schema.template.safeParse({ name: 'order_update', language: 'en_US', params: 42 })
        .success,
    ).toBe(false);
  });

  it('send_message media_url accepts https URLs and /api/media paths, rejects junk', async () => {
    const schema = setup().get('send_message')!.config.inputSchema;
    expect(schema.media_url.safeParse('https://cdn.example.com/a.png').success).toBe(true);
    expect(
      schema.media_url.safeParse('/api/media/chat-media/account-1/inbound/a.png').success,
    ).toBe(true);
    expect(schema.media_url.safeParse('not a url').success).toBe(false);
    expect(schema.media_url.safeParse('/etc/passwd').success).toBe(false);

    await call(setup(), 'send_message', {
      to: '+14155550123',
      type: 'image',
      media_url: '/api/media/chat-media/account-1/inbound/a.png',
      text: 'caption',
    });
    expect(calls[0].body).toMatchObject({
      type: 'image',
      media_url: '/api/media/chat-media/account-1/inbound/a.png',
      text: 'caption',
    });
  });

  it('send_message supports interactive buttons and lists', async () => {
    const tools = setup();
    responder = () =>
      jsonResponse(201, {
        data: { message_id: 'm2', whatsapp_message_id: '3EB0INT', conversation_id: 'cv1', contact_id: 'c1', contact_created: false },
      });
    const result = await call(tools, 'send_message', {
      to: '+14155550123',
      type: 'interactive',
      interactive_payload: {
        kind: 'buttons',
        body: 'Confirm your order?',
        buttons: [
          { id: 'yes', title: 'Yes' },
          { id: 'no', title: 'No' },
        ],
      },
    });
    expect(result.isError).toBeUndefined();
    expect(calls[0].body).toMatchObject({
      type: 'interactive',
      interactive_payload: {
        kind: 'buttons',
        body: 'Confirm your order?',
        buttons: [
          { id: 'yes', title: 'Yes' },
          { id: 'no', title: 'No' },
        ],
      },
    });

    const schema = tools.get('send_message')!.config.inputSchema;
    expect(
      schema.interactive_payload.safeParse({
        kind: 'list',
        body: 'Pick a plan',
        button_label: 'Plans',
        sections: [{ rows: [{ id: 'pro', title: 'Pro' }] }],
      }).success,
    ).toBe(true);
    expect(
      schema.interactive_payload.safeParse({
        kind: 'buttons',
        body: 'Too many',
        buttons: [1, 2, 3, 4].map((n) => ({ id: String(n), title: `B${n}` })),
      }).success,
    ).toBe(false);
    expect(
      schema.interactive_payload.safeParse({
        kind: 'list',
        body: 'Too many rows',
        button_label: 'Plans',
        sections: [
          {
            rows: Array.from({ length: 11 }, (_, i) => ({ id: `r${i}`, title: `R${i}` })),
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('create_contact posts to /api/v1/contacts', async () => {
    await call(setup(), 'create_contact', {
      phone: '+14155550123',
      name: 'Jane',
      tags: ['vip'],
    });
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: 'https://crm.example.test/api/v1/contacts',
      body: { phone: '+14155550123', name: 'Jane', tags: ['vip'] },
    });
  });

  it('update_contact PATCHes only the supplied fields and allows clearing with null', async () => {
    const tools = setup();
    await call(tools, 'update_contact', { id: 'c1', name: null, company: 'Acme' });
    expect(calls[0]).toMatchObject({
      method: 'PATCH',
      url: 'https://crm.example.test/api/v1/contacts/c1',
      body: { name: null, company: 'Acme' },
    });
    const schema = tools.get('update_contact')!.config.inputSchema;
    expect(schema.name.safeParse(null).success).toBe(true);
    expect(schema.email.safeParse(null).success).toBe(true);
    expect(schema.email.safeParse('nope').success).toBe(false);
  });
});

describe('MCP broadcast tool', () => {
  it('refuses to send unless confirm=true and never calls the API', async () => {
    const tools = setup();
    const result = await call(tools, 'send_broadcast', {
      name: 'Promo',
      template_name: 'promo',
      template_language: 'en_US',
      recipients: [{ to: '+14155550123' }],
      confirm: false,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('confirm must be true');
    expect(calls).toHaveLength(0);
  });

  it('posts the broadcast (without confirm) to /api/v1/broadcasts', async () => {
    responder = () =>
      jsonResponse(202, {
        data: {
          broadcast_id: 'b1',
          status: 'sending',
          total_recipients: 1,
          accepted: 1,
          rejected: 0,
          duplicates: 0,
        },
      });
    const result = await call(setup(), 'send_broadcast', {
      name: 'Promo',
      template_name: 'promo',
      template_language: 'en_US',
      recipients: [{ to: '+14155550123', params: ['Jane'] }],
      confirm: true,
    });
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: 'https://crm.example.test/api/v1/broadcasts',
    });
    expect(calls[0].body).toEqual({
      name: 'Promo',
      template_name: 'promo',
      template_language: 'en_US',
      recipients: [{ to: '+14155550123', params: ['Jane'] }],
    });
    expect(payload(result).data.broadcast_id).toBe('b1');
  });
});

describe('MCP API error handling', () => {
  it('surfaces provider/API error codes as model-readable errors', async () => {
    responder = () =>
      jsonResponse(503, {
        error: { code: 'whatsapp_not_connected', message: 'WhatsApp session is disconnected' },
      });
    const result = await call(setup(), 'send_message', {
      to: '+14155550123',
      type: 'text',
      text: 'Hi',
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      'wacrm API error [whatsapp_not_connected]: WhatsApp session is disconnected',
    );
  });

  it('includes Retry-After on 429 errors', async () => {
    responder = () =>
      jsonResponse(
        429,
        { error: { code: 'rate_limited', message: 'Rate limit exceeded' } },
        { 'retry-after': '30' },
      );
    const result = await call(setup(), 'whoami');
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('retry after 30s');
  });

  it('rejects a malformed success envelope instead of crashing', async () => {
    const client = new WacrmClient(config);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ nope: true }), { status: 200 })),
    );
    await expect(client.me()).rejects.toMatchObject({
      name: 'WacrmApiError',
      code: 'internal',
    });
  });

  it('turns a network failure into a network_error WacrmApiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('connect ECONNREFUSED');
      }),
    );
    const client = new WacrmClient(config);
    const err = await client.me().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WacrmApiError);
    expect((err as WacrmApiError).code).toBe('network_error');
  });

  it('refuses plain http base URLs except loopback', () => {
    expect(() => new WacrmClient({ ...config, baseUrl: 'http://crm.example.test' })).toThrow(
      /https:\/\//,
    );
    expect(() => new WacrmClient({ ...config, baseUrl: 'http://localhost:3000' })).not.toThrow();
    expect(() => new WacrmClient({ ...config, baseUrl: 'http://127.0.0.1:3000' })).not.toThrow();
    expect(() => new WacrmClient({ ...config, baseUrl: 'https://crm.example.test' })).not.toThrow();
  });
});

describe('MCP config', () => {
  it('requires WACRM_BASE_URL and WACRM_API_KEY', () => {
    vi.stubEnv('WACRM_BASE_URL', '');
    vi.stubEnv('WACRM_API_KEY', '');
    expect(() => loadConfig()).toThrow(/WACRM_BASE_URL.*WACRM_API_KEY/);
  });

  it('normalizes the base URL and requires writes for broadcasts', () => {
    vi.stubEnv('WACRM_BASE_URL', 'https://crm.example.test/');
    vi.stubEnv('WACRM_API_KEY', 'wacrm_live_x');
    vi.stubEnv('WACRM_ENABLE_WRITES', '');
    vi.stubEnv('WACRM_ENABLE_BROADCASTS', 'true');
    expect(() => loadConfig()).toThrow(/WACRM_ENABLE_WRITES/);
    vi.stubEnv('WACRM_ENABLE_WRITES', 'true');
    expect(loadConfig()).toEqual({
      baseUrl: 'https://crm.example.test',
      apiKey: 'wacrm_live_x',
      enableWrites: true,
      enableBroadcasts: true,
    });
  });

  it('rejects a plain http base URL except for localhost', () => {
    vi.stubEnv('WACRM_API_KEY', 'wacrm_live_x');
    vi.stubEnv('WACRM_BASE_URL', 'http://crm.example.test');
    expect(() => loadConfig()).toThrow(/https:\/\//);
    vi.stubEnv('WACRM_BASE_URL', 'http://localhost:3000');
    expect(loadConfig().baseUrl).toBe('http://localhost:3000');
  });
});
