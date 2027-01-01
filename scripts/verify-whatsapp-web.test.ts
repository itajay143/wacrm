import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  EXIT_FAILED,
  EXIT_OK,
  EXIT_USAGE,
  FEATURE_SCHEMA_PROBES,
  GUARD_PROBES,
  buildSmokeText,
  classifyRestProbe,
  describeGuardExpectation,
  evaluateGuardResult,
  findMissingMigrations,
  formatHumanReport,
  formatJsonReport,
  hintForSendError,
  isE164,
  isReplyAfterOutbound,
  main,
  makeRunId,
  migrationRangeLabel,
  normalizeMigrationVersion,
  normalizeWorkerQueue,
  normalizeWorkerSessions,
  parseApiErrorPayload,
  parseArgs,
  redactUrl,
  resolveTargets,
  runVerification,
  selectExitCode,
  summarizeAccounts,
  summarizeChecks,
  summarizeRecovery,
  workerSessionCount,
} from './verify-whatsapp-web.mjs';

type FetchCall = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
};

type FakeResponse = {
  ok: boolean;
  status: number;
  text: () => Promise<string>;
};

function jsonResponse(status: number, body: unknown): FakeResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return body === undefined ? '' : JSON.stringify(body);
    },
  };
}

function makeFetch(
  handler: (call: FetchCall) => FakeResponse | Promise<FakeResponse>,
  calls: FetchCall[] = []
) {
  const fetchImpl = async (url: string, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(
      (init?.headers ?? {}) as Record<string, string>
    )) {
      headers[key.toLowerCase()] = String(value);
    }
    const call: FetchCall = {
      url,
      method: (init?.method ?? 'GET').toUpperCase(),
      headers,
      body: typeof init?.body === 'string' ? init.body : null,
    };
    calls.push(call);
    return handler(call);
  };
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

const ALL_MIGRATION_VERSIONS = [
  '075',
  '076',
  '077',
  '078',
  '079',
  '080',
  '081',
  '082',
  '083',
  '084',
  '085',
  '086',
  '087',
  '088',
  '089',
  '092',
  '093',
  '094',
  '091',
];

function makeDbProbe(overrides: Record<string, unknown> = {}) {
  return {
    mode: 'pg',
    label: 'direct Postgres (SUPABASE_DB_URL)',
    columns: async () => ({
      ok: true,
      columns: {
        configProvider: { exists: true, defaultValue: "'baileys'::text" },
        enforce24hWindow: { exists: true, defaultValue: 'true' },
        messagesProvider: { exists: true },
        messagesKey: { exists: true },
      },
    }),
    tables: async () => ({
      ok: true,
      tables: {
        whatsapp_sessions: true,
        whatsapp_session_commands: true,
        whatsapp_outbound_queue: true,
        whatsapp_auth_creds: false,
        whatsapp_auth_keys: false,
        whatsapp_auth_schema: true,
      },
    }),
    migrations: async () => ({
      available: true,
      versions: ALL_MIGRATION_VERSIONS,
    }),
    featureSchema: async (
      probes: Array<{ key: string }> = FEATURE_SCHEMA_PROBES
    ) => ({
      ok: true,
      probed: { columns: true, tables: true, rpcs: true, constraints: true },
      results: Object.fromEntries(probes.map((probe) => [probe.key, true])),
    }),
    recovery: async () => ({
      ok: true,
      staleLeases: 0,
      pendingCommands: 0,
      staleCommands: 0,
      queue: {
        queued: 0,
        processing: 0,
        failed: 0,
        cancelled: 0,
        staleProcessing: 0,
        oldestQueuedSeconds: null,
      },
      inboundEvents: {
        pending: 0,
        processing: 0,
        dead: 0,
        staleProcessing: 0,
        oldestPendingSeconds: null,
      },
      messageCache: { rows: 0, expired: 0, bytes: 0 },
      pendingReactions: { active: 0, expired: 0 },
    }),
    accounts: async () => ({
      ok: true,
      configs: [
        { account_id: 'acc-web', provider: 'baileys' },
        { account_id: 'acc-web-2', provider: 'baileys' },
      ],
      sessions: [
        { account_id: 'acc-web', status: 'connected' },
        { account_id: 'acc-web-2', status: 'connected' },
      ],
    }),
    message: async () => ({
      provider: 'baileys',
      whatsapp_message_key: { id: 'BAE5' },
      message_id: 'BAE5',
      status: 'sent',
    }),
    close: async () => {},
    ...overrides,
  };
}

function parseOptions(argv: string[]) {
  const parsed = parseArgs(argv);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.options;
}

const HEALTHY_ENV = {
  WACRM_APP_URL: 'https://crm.example.com',
  WHATSAPP_WORKER_URL: 'http://worker:3100/',
  WHATSAPP_WORKER_SECRET: 'worker-secret-value',
};

function healthyHandler(call: FetchCall): FakeResponse {
  if (call.url === 'https://crm.example.com/api/health') {
    return jsonResponse(200, {
      status: 'ok',
      version: '0.8.2',
      checks: { database: 'ok' },
    });
  }
  if (call.url === 'http://worker:3100/health') {
    return jsonResponse(200, {
      ok: true,
      workerId: 'worker-test',
      authStore: 'postgres',
      embedded: false,
      sessions: 1,
      sessionSummaries: [
        {
          accountId: 'acc-web',
          status: 'connected',
          phoneE164: '+15550001111',
          pushName: 'Test Account',
          lastDisconnectCode: null,
          lastError: null,
        },
      ],
      queue: {
        queued: 0,
        processing: 0,
        failed: 0,
        oldestQueuedAgeMs: null,
      },
      uptimeSeconds: 42,
    });
  }
  for (const probe of GUARD_PROBES) {
    if (call.url === `https://crm.example.com${probe.path}`) {
      const status = probe.accepted[0];
      return jsonResponse(status, {
        error: status === 401 ? 'Unauthorized' : 'Rejected',
      });
    }
  }
  return jsonResponse(404, { error: { code: 'not_found', message: 'nope' } });
}

function checkById(
  result: {
    checks: Array<{
      id: string;
      status: string;
      detail: string;
      hint?: string;
    }>;
  },
  id: string
) {
  const check = result.checks.find((c) => c.id === id);
  if (!check) throw new Error(`missing check ${id}`);
  return check;
}

describe('parseArgs', () => {
  it('returns defaults when no arguments are passed', () => {
    const parsed = parseArgs([]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.options).toMatchObject({
      appUrl: null,
      workerUrl: null,
      timeoutMs: 10000,
      json: false,
      smoke: false,
      waitReplySec: 0,
      waitReceiptSec: 0,
      noDb: false,
      help: false,
    });
  });

  it('parses flags with space and = values', () => {
    const parsed = parseArgs([
      '--smoke',
      '--json',
      '--no-db',
      '--wait-reply',
      '30',
      '--wait-receipt=60',
      '--timeout=5000',
      '--app-url',
      'https://crm.example.com',
      '--worker-url=http://worker:3100',
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.options).toMatchObject({
      smoke: true,
      json: true,
      noDb: true,
      waitReplySec: 30,
      waitReceiptSec: 60,
      timeoutMs: 5000,
      appUrl: 'https://crm.example.com',
      workerUrl: 'http://worker:3100',
    });
  });

  it('accepts --help and -h', () => {
    for (const flag of ['--help', '-h']) {
      const parsed = parseArgs([flag]);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(parsed.options.help).toBe(true);
    }
  });

  it('rejects unknown options and positional arguments', () => {
    expect(parseArgs(['--bogus'])).toMatchObject({
      ok: false,
      error: 'Unknown option: --bogus',
    });
    expect(parseArgs(['smoke'])).toMatchObject({
      ok: false,
      error: 'Unexpected argument: smoke',
    });
  });

  it('rejects missing or invalid values', () => {
    expect(parseArgs(['--app-url']).ok).toBe(false);
    expect(parseArgs(['--worker-url', '--json']).ok).toBe(false);
    expect(parseArgs(['--timeout', '0']).ok).toBe(false);
    expect(parseArgs(['--timeout', '1.5']).ok).toBe(false);
    expect(parseArgs(['--wait-reply', 'abc']).ok).toBe(false);
    expect(parseArgs(['--wait-receipt', '-1']).ok).toBe(false);
  });
});

describe('pure helpers', () => {
  it('validates E.164 phone numbers with a required + prefix', () => {
    expect(isE164('+14155550123')).toBe(true);
    expect(isE164('+37063949836')).toBe(true);
    expect(isE164('14155550123')).toBe(false);
    expect(isE164('+123')).toBe(false);
    expect(isE164('+0415555012')).toBe(false);
    expect(isE164('+1415555012345678')).toBe(false);
    expect(isE164(null)).toBe(false);
    expect(isE164(undefined)).toBe(false);
  });

  it('redacts credentials from URLs', () => {
    expect(
      redactUrl('postgres://user:secret@db.example.com:5432/postgres')
    ).toBe('postgres://***@db.example.com:5432/postgres');
    expect(redactUrl('https://crm.example.com')).toBe(
      'https://crm.example.com/'
    );
    expect(redactUrl('not a url')).toBe('[invalid url]');
    expect(redactUrl('')).toBe('');
  });

  it('compares reply timestamps safely across ISO formats', () => {
    expect(
      isReplyAfterOutbound(
        '2027-01-01T12:00:05.000Z',
        '2027-01-01T12:00:00.500Z'
      )
    ).toBe(true);
    expect(
      isReplyAfterOutbound(
        '2027-01-01T12:00:00.000+00:00',
        '2027-01-01T12:00:00.000Z'
      )
    ).toBe(true);
    expect(
      isReplyAfterOutbound(
        '2026-12-31T23:59:59.000Z',
        '2027-01-01T12:00:00.000Z'
      )
    ).toBe(false);
    expect(isReplyAfterOutbound(null, '2027-01-01T12:00:00.000Z')).toBe(true);
    expect(isReplyAfterOutbound('2027-01-01T12:00:05.000Z', null)).toBe(true);
    expect(isReplyAfterOutbound('garbage', '2027-01-01T12:00:00.000Z')).toBe(
      true
    );
  });

  it('builds deterministic run ids and tagged smoke text', () => {
    const runId = makeRunId(
      Date.parse('2027-01-01T12:00:00.000Z'),
      new Uint8Array([0xab, 0xcd, 0xef])
    );
    expect(runId).toBe('20270101T120000Z-abcdef');
    expect(
      makeRunId(Date.parse('2027-01-01T12:00:00.000Z')).length
    ).toBeGreaterThan(10);
    expect(buildSmokeText('run-1')).toContain('[wacrm-verify run-1]');
    expect(buildSmokeText('run-1', 'Custom text')).toBe(
      '[wacrm-verify run-1] Custom text'
    );
    expect(buildSmokeText('run-1', '   ')).toContain('please reply');
  });

  it('normalizes migration versions and finds missing ones', () => {
    expect(normalizeMigrationVersion('075')).toBe('75');
    expect(normalizeMigrationVersion(' 0075 ')).toBe('75');
    expect(normalizeMigrationVersion('')).toBe('');
    expect(findMissingMigrations(ALL_MIGRATION_VERSIONS)).toEqual([]);
    const missing = findMissingMigrations(['75', '076', '078', '080']);
    expect(missing.map((m) => m.version)).toEqual([
      '077',
      '079',
      '081',
      '082',
      '083',
      '084',
      '085',
      '086',
      '087',
      '088',
      '089',
      '092',
      '093',
      '094',
      '091',
    ]);
    expect(
      findMissingMigrations(['075', '076', '078', '080']).filter(
        (m) => m.requirement === 'required'
      ).map((m) => m.version)
    ).toEqual([
      '077',
      '079',
      '081',
      '082',
      '083',
      '084',
      '085',
      '086',
      '087',
      '088',
      '089',
      '092',
      '093',
      '094',
      '091',
    ]);
    expect(
      findMissingMigrations(['075'], [
        { version: '075', file: '075_x.sql', requirement: 'required', description: '' },
        { version: '076', file: '076_x.sql', requirement: 'expected', description: '' },
      ]).map((m) => `${m.version}:${m.requirement}`)
    ).toEqual(['076:expected']);
    expect(migrationRangeLabel()).toBe('075–091');
  });

  it('evaluates endpoint guard responses and recovery snapshots', () => {
    const probe = { path: '/x', accepted: [401], description: 'auth' };
    expect(evaluateGuardResult(probe, 401)).toBe('pass');
    expect(evaluateGuardResult(probe, 200)).toBe('fail');
    expect(evaluateGuardResult(probe, 500)).toBe('fail');
    expect(describeGuardExpectation(probe)).toBe('HTTP 401');
    expect(GUARD_PROBES.length).toBeGreaterThanOrEqual(5);

    expect(
      summarizeRecovery({
        ok: true,
        staleLeases: 0,
        pendingCommands: 0,
        staleCommands: 0,
        queue: {
          queued: 0,
          processing: 0,
          failed: 0,
          cancelled: 0,
          staleProcessing: 0,
          oldestQueuedSeconds: null,
        },
        inboundEvents: null,
        pendingReactions: null,
      })
    ).toMatchObject({ status: 'pass' });
    const backlog = summarizeRecovery({
      ok: true,
      staleLeases: 1,
      pendingCommands: 2,
      staleCommands: 1,
      queue: {
        queued: 60,
        processing: 1,
        failed: 2,
        cancelled: 3,
        staleProcessing: 1,
        oldestQueuedSeconds: 400,
      },
      inboundEvents: {
        pending: 4,
        processing: 1,
        dead: 2,
        staleProcessing: 1,
        oldestPendingSeconds: 350,
      },
      pendingReactions: 3,
    });
    expect(backlog.status).toBe('warn');
    expect(backlog.detail).toContain('stale session leases: 1');
    expect(backlog.detail).toContain('outbound queue: 60 queued');
    expect(backlog.detail).toContain('inbound events: 4 pending');
    expect(backlog.detail).toContain('pending reactions: 3');
    expect(backlog.hint).toContain('Recovery backlog detected');
    const cacheBacklog = summarizeRecovery({
      ok: true,
      staleLeases: 0,
      pendingCommands: 0,
      staleCommands: 0,
      queue: {
        queued: 0,
        processing: 0,
        failed: 0,
        cancelled: 0,
        staleProcessing: 0,
        oldestQueuedSeconds: null,
      },
      inboundEvents: {
        pending: 0,
        processing: 0,
        dead: 0,
        staleProcessing: 0,
        oldestPendingSeconds: null,
      },
      messageCache: { rows: 12, expired: 2, bytes: 4096 },
      pendingReactions: { active: 101, expired: 1 },
    });
    expect(cacheBacklog.status).toBe('warn');
    expect(cacheBacklog.detail).toContain(
      'message cache: 12 row(s) (2 expired), 4096 bytes'
    );
    expect(cacheBacklog.detail).toContain(
      'pending reactions: 101 unresolved, 1 expired'
    );
    expect(cacheBacklog.hint).toContain('expired message cache');
    expect(cacheBacklog.hint).toContain('expired pending reaction');
    expect(
      summarizeRecovery({
        ok: true,
        staleLeases: 0,
        pendingCommands: 0,
        staleCommands: 0,
        queue: null,
        inboundEvents: null,
        messageCache: { rows: 0, expired: 0, bytes: 0 },
        pendingReactions: { active: 0, expired: 0 },
      })
    ).toMatchObject({ status: 'pass' });
    expect(summarizeRecovery({ ok: false, error: 'boom' })).toMatchObject({
      status: 'fail',
    });
  });

  it('classifies PostgREST probe responses', () => {
    expect(classifyRestProbe(200, {})).toBe('present');
    expect(classifyRestProbe(206, {})).toBe('present');
    expect(classifyRestProbe(404, {})).toBe('missing');
    expect(classifyRestProbe(400, { code: 'PGRST205' })).toBe('missing');
    expect(classifyRestProbe(400, { code: 'PGRST204' })).toBe('missing');
    expect(classifyRestProbe(400, { code: '42703' })).toBe('missing');
    expect(classifyRestProbe(400, { code: 'OTHER' })).toBe('error');
    expect(classifyRestProbe(401, {})).toBe('error');
    expect(classifyRestProbe(500, {})).toBe('error');
  });

  it('parses API error envelopes', () => {
    expect(
      parseApiErrorPayload({
        error: { code: 'forbidden', message: 'Missing scope' },
      })
    ).toEqual({ code: 'forbidden', message: 'Missing scope' });
    expect(parseApiErrorPayload({ error: 'nope' })).toBeNull();
    expect(parseApiErrorPayload(null)).toBeNull();
    expect(parseApiErrorPayload({ error: {} })).toBeNull();
  });

  it('maps send error codes to hints', () => {
    expect(hintForSendError('whatsapp_provider_unavailable')).toContain(
      'WHATSAPP_WORKER_URL'
    );
    expect(hintForSendError('forbidden')).toContain('messages:send');
    expect(hintForSendError('window_expired')).toContain('24-hour');
    expect(hintForSendError('whatsapp_not_connected')).toContain('Settings');
    expect(hintForSendError('something_else')).toBeUndefined();
  });

  it('summarizes check statuses and exit codes', () => {
    const checks = [
      { status: 'pass' },
      { status: 'pass' },
      { status: 'skip' },
      { status: 'warn' },
    ];
    expect(summarizeChecks(checks)).toEqual({
      pass: 2,
      fail: 0,
      warn: 1,
      skip: 1,
      ok: true,
    });
    expect(selectExitCode(checks)).toBe(EXIT_OK);
    const failed = [...checks, { status: 'fail' }];
    expect(summarizeChecks(failed).ok).toBe(false);
    expect(selectExitCode(failed)).toBe(EXIT_FAILED);
  });

  it('resolves target URLs from options and env with precedence', () => {
    expect(
      resolveTargets(
        { appUrl: 'https://override.example.com/', workerUrl: null },
        {
          WACRM_APP_URL: 'https://env.example.com',
          NEXT_PUBLIC_SITE_URL: 'https://site.example.com',
          WHATSAPP_WORKER_URL: 'http://worker:3100/',
          WHATSAPP_WORKER_SECRET: ' secret ',
          WACRM_API_KEY: ' key ',
          WACRM_SMOKE_TO: ' +14155550123 ',
        }
      )
    ).toEqual({
      appUrl: 'https://override.example.com',
      workerUrl: 'http://worker:3100',
      workerSecret: 'secret',
      apiKey: 'key',
      smokeTo: '+14155550123',
      smokeText: null,
    });
    expect(resolveTargets({ appUrl: null, workerUrl: null }, {})).toMatchObject(
      {
        appUrl: 'http://localhost:3000',
        workerUrl: null,
      }
    );
  });
});

describe('account and worker normalization', () => {
  it('normalizes worker session summaries from the /health contract', () => {
    expect(
      normalizeWorkerSessions({
        sessionSummaries: [
          {
            accountId: 'a',
            status: 'connected',
            phoneE164: '+1',
            pushName: 'A',
            lastDisconnectCode: null,
            lastError: null,
          },
          {
            accountId: 'b',
            status: 'logged_out',
            phoneE164: null,
            pushName: null,
            lastDisconnectCode: 401,
            lastError: 'logged out',
          },
        ],
      })
    ).toEqual([
      {
        accountId: 'a',
        status: 'connected',
        phone: '+1',
        pushName: 'A',
        lastDisconnectCode: null,
        lastError: null,
      },
      {
        accountId: 'b',
        status: 'logged_out',
        phone: null,
        pushName: null,
        lastDisconnectCode: 401,
        lastError: 'logged out',
      },
    ]);
    expect(normalizeWorkerSessions({ sessionSummaries: [null, {}] })).toEqual(
      []
    );
    expect(normalizeWorkerSessions({ sessions: 2 })).toEqual([]);
    expect(normalizeWorkerSessions(null)).toEqual([]);
    expect(normalizeWorkerSessions({})).toEqual([]);
  });

  it('counts worker sessions from the numeric count or summaries', () => {
    expect(workerSessionCount({ sessions: 3 })).toBe(3);
    expect(workerSessionCount({ sessions: 0 })).toBe(0);
    expect(
      workerSessionCount({
        sessionSummaries: [{ accountId: 'a', status: 'connected' }],
      })
    ).toBe(1);
    expect(workerSessionCount({ sessionSummaries: [] })).toBe(0);
    expect(workerSessionCount({ sessions: [] })).toBeNull();
    expect(workerSessionCount({})).toBeNull();
    expect(workerSessionCount(null)).toBeNull();
  });

  it('normalizes worker queue stats from the /health contract', () => {
    expect(
      normalizeWorkerQueue({
        queue: {
          queued: 3,
          processing: 1,
          failed: 0,
          oldestQueuedAgeMs: 1200,
        },
      })
    ).toEqual({ queued: 3, processing: 1, failed: 0, oldestAgeMs: 1200 });
    expect(
      normalizeWorkerQueue({
        queue: { queued: 2, processing: 0, failed: 0, oldestQueuedAgeMs: null },
      })
    ).toEqual({ queued: 2, processing: 0, failed: 0, oldestAgeMs: null });
    expect(normalizeWorkerQueue({ queue: null })).toBeNull();
    expect(normalizeWorkerQueue({ outbound_queue: { pending: 2 } })).toBeNull();
    expect(normalizeWorkerQueue({})).toBeNull();
    expect(normalizeWorkerQueue(null)).toBeNull();
  });

  it('summarizes accounts by provider and Baileys session state', () => {
    const configs = [
      { account_id: 'cloud-1', provider: 'cloud_api' },
      { account_id: 'web-ok', provider: 'baileys' },
      { account_id: 'web-bad', provider: 'baileys' },
      { account_id: 'web-new', provider: 'baileys' },
      { account_id: 'web-nosession', provider: 'baileys' },
    ];
    const sessions = [
      { account_id: 'cloud-1', status: 'logged_out' },
      { account_id: 'web-ok', status: 'connected' },
      {
        account_id: 'web-bad',
        status: 'banned',
        last_disconnect_code: 403,
      },
      { account_id: 'web-new', status: 'disconnected' },
    ];
    const summary = summarizeAccounts(configs, sessions);
    expect(summary.total).toBe(5);
    expect(summary.cloudApi).toBe(1);
    expect(summary.baileys).toBe(4);
    expect(summary.hasBaileys).toBe(true);
    expect(
      summary.connected.map((a: { accountId: string }) => a.accountId)
    ).toEqual(['web-ok']);
    expect(
      summary.attention.map((a: { accountId: string }) => a.accountId)
    ).toEqual(['web-bad']);
    expect(
      summary.unpaired.map((a: { accountId: string }) => a.accountId)
    ).toEqual(['web-new']);
    expect(
      summary.missingSession.map((a: { accountId: string }) => a.accountId)
    ).toEqual(['web-nosession']);
  });

  it('treats a missing provider as cloud_api and ignores cloud sessions', () => {
    const summary = summarizeAccounts(
      [{ account_id: 'legacy' }],
      [{ account_id: 'legacy', status: 'banned' }]
    );
    expect(summary.cloudApi).toBe(1);
    expect(summary.baileys).toBe(0);
    expect(summary.attention).toEqual([]);
  });
});

describe('formatting', () => {
  it('renders a human report with hints and summary', () => {
    const result = {
      ok: false,
      runId: 'run-1',
      startedAt: '2027-01-01T12:00:00.000Z',
      durationMs: 10,
      context: {
        appUrl: 'https://crm.example.com',
        workerUrl: null,
        db: 'not configured',
        smoke: false,
      },
      checks: [
        {
          id: 'app.health',
          title: 'App health endpoint',
          status: 'fail',
          detail: 'HTTP 503',
          hint: 'Check the app container logs',
        },
        {
          id: 'smoke.send',
          title: 'API v1 send smoke test',
          status: 'skip',
          detail: 'read-only run',
        },
      ],
      summary: { pass: 0, fail: 1, warn: 0, skip: 1, ok: false },
    };
    const text = formatHumanReport(result);
    expect(text).toContain('run-1');
    expect(text).toContain('[FAIL] app.health — HTTP 503');
    expect(text).toContain('hint: Check the app container logs');
    expect(text).toContain('[SKIP] smoke.send');
    expect(text).toContain(
      'Summary: 0 passed, 1 failed, 0 warning(s), 1 skipped'
    );
    expect(JSON.parse(formatJsonReport(result))).toEqual(result);
  });
});

describe('runVerification — read-only checks', () => {
  it('passes a healthy stack without sending any message', async () => {
    const { fetchImpl, calls } = makeFetch(healthyHandler);
    const result = await runVerification({
      options: { ...parseOptions([]), appUrl: null, workerUrl: null },
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe: makeDbProbe(),
      now: () => Date.parse('2027-01-01T12:00:00.000Z'),
      sleep: async () => {},
      log: () => {},
    });

    expect(result.ok).toBe(true);
    expect(result.summary.fail).toBe(0);
    expect(result.checks.map((c: { id: string }) => c.id)).toEqual([
      'app.health',
      'worker.health',
      'app.guards',
      'db.provider_columns',
      'db.worker_tables',
      'db.migrations',
      'db.feature_schema',
      'db.recovery',
      'accounts.sessions',
      'smoke.send',
      'smoke.receipt',
      'smoke.receive',
      'smoke.persistence',
      'smoke.inbound_persistence',
    ]);
    for (const id of [
      'app.health',
      'worker.health',
      'app.guards',
      'db.provider_columns',
      'db.worker_tables',
      'db.migrations',
      'db.feature_schema',
      'db.recovery',
      'accounts.sessions',
    ]) {
      expect(checkById(result, id).status).toBe('pass');
    }
    for (const id of [
      'smoke.send',
      'smoke.receipt',
      'smoke.receive',
      'smoke.persistence',
      'smoke.inbound_persistence',
    ]) {
      expect(checkById(result, id).status).toBe('skip');
    }
    expect(checkById(result, 'app.guards').detail).toContain('guarded endpoints');
    expect(checkById(result, 'db.feature_schema').detail).toContain(
      `${FEATURE_SCHEMA_PROBES.length}/${FEATURE_SCHEMA_PROBES.length}`
    );
    expect(checkById(result, 'db.recovery').detail).toContain(
      'stale session leases: 0'
    );
    expect(checkById(result, 'db.provider_columns').detail).toContain(
      'enforce_24h_window default true'
    );
    expect(checkById(result, 'app.health').detail).toContain('version 0.8.2');
    expect(checkById(result, 'worker.health').detail).toContain(
      'worker worker-test'
    );
    expect(checkById(result, 'worker.health').detail).toContain(
      'auth store: postgres'
    );
    expect(checkById(result, 'worker.health').detail).toContain(
      '1 active session(s)'
    );
    expect(checkById(result, 'db.provider_columns').detail).toContain(
      'default baileys'
    );
    expect(checkById(result, 'db.worker_tables').detail).toContain(
      'schema whatsapp_auth'
    );
    expect(checkById(result, 'db.worker_tables').detail).toContain(
      'worker reports authStore=postgres'
    );
    expect(checkById(result, 'accounts.sessions').detail).toContain(
      '2 account(s): 0 cloud_api, 2 baileys, all connected'
    );
    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    const workerCall = calls.find((c) => c.url.includes('worker:3100'));
    expect(workerCall?.headers.authorization).toBe(
      'Bearer worker-secret-value'
    );
    expect(result.context).toMatchObject({
      appUrl: 'https://crm.example.com',
      workerUrl: 'http://worker:3100',
      db: 'direct Postgres (SUPABASE_DB_URL)',
      smoke: false,
    });
  });

  it('fails app.health on a degraded app', async () => {
    const { fetchImpl } = makeFetch((call) =>
      call.url.includes('/api/health')
        ? jsonResponse(503, {
            status: 'degraded',
            version: '0.8.2',
            checks: { database: 'unreachable' },
          })
        : healthyHandler(call)
    );
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe: makeDbProbe(),
      log: () => {},
    });
    expect(checkById(result, 'app.health').status).toBe('fail');
    expect(checkById(result, 'app.health').detail).toContain('HTTP 503');
    expect(result.ok).toBe(false);
    expect(selectExitCode(result.checks)).toBe(EXIT_FAILED);
  });

  it('fails app.health when the request throws', async () => {
    const { fetchImpl } = makeFetch((call) => {
      if (call.url.includes('/api/health')) throw new Error('ECONNREFUSED');
      return healthyHandler(call);
    });
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe: makeDbProbe(),
      log: () => {},
    });
    const check = checkById(result, 'app.health');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('ECONNREFUSED');
  });

  it('reports worker auth rejection with a secret hint', async () => {
    const { fetchImpl } = makeFetch((call) =>
      call.url.includes('worker:3100')
        ? jsonResponse(401, { error: 'unauthorized' })
        : healthyHandler(call)
    );
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe: makeDbProbe(),
      log: () => {},
    });
    const check = checkById(result, 'worker.health');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('HTTP 401');
    expect(check.hint).toContain('WHATSAPP_WORKER_SECRET');
  });

  it('skips worker.health when WHATSAPP_WORKER_URL is unset', async () => {
    const { fetchImpl } = makeFetch(healthyHandler);
    const result = await runVerification({
      env: { WACRM_APP_URL: 'https://crm.example.com' },
      fetchImpl,
      dbProbe: makeDbProbe(),
      log: () => {},
    });
    const check = checkById(result, 'worker.health');
    expect(check.status).toBe('skip');
    expect(check.detail).toContain('WHATSAPP_WORKER_URL');
  });

  it('warns when the worker reports a non-ok status', async () => {
    const { fetchImpl } = makeFetch((call) =>
      call.url.includes('worker:3100')
        ? jsonResponse(200, { ok: false })
        : healthyHandler(call)
    );
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe: makeDbProbe(),
      log: () => {},
    });
    const check = checkById(result, 'worker.health');
    expect(check.status).toBe('warn');
    expect(check.detail).toContain('not ok');
    expect(result.ok).toBe(true);
  });

  it('fails db.provider_columns when a provider column is missing', async () => {
    const { fetchImpl } = makeFetch(healthyHandler);
    const dbProbe = makeDbProbe({
      columns: async () => ({
        ok: true,
        columns: {
          configProvider: { exists: true },
          messagesProvider: { exists: false },
          messagesKey: { exists: true },
        },
      }),
    });
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe,
      log: () => {},
    });
    const check = checkById(result, 'db.provider_columns');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('messages.provider');
    expect(check.hint).toContain('075_whatsapp_provider.sql');
  });

  it('fails db.worker_tables when required tables are missing', async () => {
    const { fetchImpl } = makeFetch(healthyHandler);
    const dbProbe = makeDbProbe({
      tables: async () => ({
        ok: true,
        tables: {
          whatsapp_sessions: false,
          whatsapp_session_commands: true,
          whatsapp_outbound_queue: true,
          whatsapp_auth_creds: false,
          whatsapp_auth_keys: false,
          whatsapp_auth_schema: true,
        },
      }),
    });
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe,
      log: () => {},
    });
    const check = checkById(result, 'db.worker_tables');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('whatsapp_sessions');
    expect(check.hint).toContain('076_whatsapp_sessions.sql');
  });

  it('reports both auth store objects after migration 077', async () => {
    const { fetchImpl } = makeFetch(healthyHandler);
    const dbProbe = makeDbProbe({
      tables: async () => ({
        ok: true,
        tables: {
          whatsapp_sessions: true,
          whatsapp_session_commands: true,
          whatsapp_outbound_queue: true,
          whatsapp_auth_creds: true,
          whatsapp_auth_keys: true,
          whatsapp_auth_schema: true,
        },
      }),
    });
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe,
      log: () => {},
    });
    const check = checkById(result, 'db.worker_tables');
    expect(check.status).toBe('pass');
    expect(check.detail).toContain('schema whatsapp_auth');
    expect(check.detail).toContain('whatsapp_auth_creds + whatsapp_auth_keys');
  });

  it('warns when no auth store is detected', async () => {
    const { fetchImpl } = makeFetch(healthyHandler);
    const dbProbe = makeDbProbe({
      tables: async () => ({
        ok: true,
        tables: {
          whatsapp_sessions: true,
          whatsapp_session_commands: true,
          whatsapp_outbound_queue: true,
          whatsapp_auth_creds: false,
          whatsapp_auth_keys: false,
          whatsapp_auth_schema: false,
        },
      }),
    });
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe,
      log: () => {},
    });
    expect(checkById(result, 'db.worker_tables').status).toBe('warn');
    expect(result.ok).toBe(true);
  });

  it('fails db.migrations when a required migration is missing', async () => {
    const { fetchImpl } = makeFetch(healthyHandler);
    const dbProbe = makeDbProbe({
      migrations: async () => ({
        available: true,
        versions: ['075', '077', '078', '079', '080', '081'],
      }),
    });
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe,
      log: () => {},
    });
    const check = checkById(result, 'db.migrations');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('076');
  });

  it('fails db.migrations when the auth-state migration 077 is missing', async () => {
    const { fetchImpl } = makeFetch(healthyHandler);
    const dbProbe = makeDbProbe({
      migrations: async () => ({
        available: true,
        versions: ['075', '076', '078', '079', '080', '081'],
      }),
    });
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe,
      log: () => {},
    });
    const check = checkById(result, 'db.migrations');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('077');
    expect(result.ok).toBe(false);
  });

  it('fails db.migrations when a later WhatsApp migration is missing', async () => {
    const { fetchImpl } = makeFetch(healthyHandler);
    const dbProbe = makeDbProbe({
      migrations: async () => ({
        available: true,
        versions: ['075', '076', '077', '078', '079', '080', '081', '082', '083'],
      }),
    });
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe,
      log: () => {},
    });
    const check = checkById(result, 'db.migrations');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('084');
    expect(result.ok).toBe(false);
  });

  it('fails db.migrations when the guardrail migration 079 is missing', async () => {
    const { fetchImpl } = makeFetch(healthyHandler);
    const dbProbe = makeDbProbe({
      migrations: async () => ({
        available: true,
        versions: ALL_MIGRATION_VERSIONS.filter((v) => v !== '079'),
      }),
    });
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe,
      log: () => {},
    });
    const check = checkById(result, 'db.migrations');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('079');
  });

  it('warns on an unrecognized migration history format instead of failing', async () => {
    const { fetchImpl } = makeFetch(healthyHandler);
    const dbProbe = makeDbProbe({
      migrations: async () => ({
        available: true,
        versions: ['20270101000001', '20270101000002'],
      }),
    });
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe,
      log: () => {},
    });
    expect(checkById(result, 'db.migrations').status).toBe('warn');
    expect(checkById(result, 'db.migrations').detail).toContain(
      'format not recognized'
    );
  });

  it('skips db.migrations for REST-only probes', async () => {
    const { fetchImpl } = makeFetch(healthyHandler);
    const dbProbe = makeDbProbe({
      mode: 'rest',
      label: 'Supabase REST (service role)',
      migrations: async () => ({ available: false }),
      recovery: async () => ({
        ok: false,
        unavailable: true,
        error:
          'recovery state requires a direct Postgres connection (SUPABASE_DB_URL)',
      }),
    });
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe,
      log: () => {},
    });
    expect(checkById(result, 'db.migrations').status).toBe('skip');
    expect(checkById(result, 'db.recovery').status).toBe('skip');
  });

  it('fails db.feature_schema when a required schema object is missing', async () => {
    const { fetchImpl } = makeFetch(healthyHandler);
    const dbProbe = makeDbProbe({
      featureSchema: async (probes: Array<{ key: string }>) => ({
        ok: true,
        probed: { columns: true, tables: true, rpcs: true, constraints: true },
        results: Object.fromEntries(
          probes.map((probe) => [probe.key, probe.key !== 'rpc.cancel_broadcast'])
        ),
      }),
    });
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe,
      log: () => {},
    });
    const check = checkById(result, 'db.feature_schema');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('rpc.cancel_broadcast');
    expect(check.detail).toContain('085_broadcast_cancellation.sql');
  });

  it('notes skipped RPC/constraint probes in REST mode', async () => {
    const { fetchImpl } = makeFetch(healthyHandler);
    const dbProbe = makeDbProbe({
      mode: 'rest',
      featureSchema: async (probes: Array<{ key: string; kind: string }>) => ({
        ok: true,
        probed: { columns: true, tables: true, rpcs: false, constraints: false },
        results: Object.fromEntries(
          probes
            .filter((probe) => probe.kind === 'column' || probe.kind === 'table')
            .map((probe) => [probe.key, true])
        ),
      }),
    });
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe,
      log: () => {},
    });
    const check = checkById(result, 'db.feature_schema');
    expect(check.status).toBe('pass');
    expect(check.detail).toContain('RPC probe(s) need direct Postgres');
    expect(check.detail).toContain('constraint probe(s) need direct Postgres');
  });

  it('warns db.recovery on a backlog and fails on probe errors', async () => {
    const { fetchImpl } = makeFetch(healthyHandler);
    const backlog = makeDbProbe({
      recovery: async () => ({
        ok: true,
        staleLeases: 1,
        pendingCommands: 0,
        staleCommands: 0,
        queue: {
          queued: 0,
          processing: 0,
          failed: 0,
          cancelled: 0,
          staleProcessing: 0,
          oldestQueuedSeconds: null,
        },
        inboundEvents: null,
        pendingReactions: null,
      }),
    });
    const warnResult = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe: backlog,
      log: () => {},
    });
    expect(checkById(warnResult, 'db.recovery').status).toBe('warn');
    expect(checkById(warnResult, 'db.recovery').hint).toContain(
      'Recovery backlog'
    );
    expect(warnResult.ok).toBe(true);

    const errored = makeDbProbe({
      recovery: async () => ({ ok: false, error: 'permission denied' }),
    });
    const failResult = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe: errored,
      log: () => {},
    });
    expect(checkById(failResult, 'db.recovery').status).toBe('fail');
    expect(failResult.ok).toBe(false);
  });

  it('fails db.provider_columns when the guardrail column is missing', async () => {
    const { fetchImpl } = makeFetch(healthyHandler);
    const dbProbe = makeDbProbe({
      columns: async () => ({
        ok: true,
        columns: {
          configProvider: { exists: true },
          enforce24hWindow: { exists: false },
          messagesProvider: { exists: true },
          messagesKey: { exists: true },
        },
      }),
    });
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe,
      log: () => {},
    });
    const check = checkById(result, 'db.provider_columns');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('enforce_24h_window');
    expect(check.hint).toContain('079_whatsapp_templates_local.sql');
  });

  it('fails app.guards when an endpoint is not guarded', async () => {
    const { fetchImpl } = makeFetch((call) =>
      call.url.endsWith('/api/whatsapp/health')
        ? jsonResponse(200, { state: 'connected' })
        : healthyHandler(call)
    );
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe: makeDbProbe(),
      log: () => {},
    });
    const check = checkById(result, 'app.guards');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('/api/whatsapp/health');
    expect(check.detail).toContain('HTTP 200');
    expect(result.ok).toBe(false);
  });

  it('fails app.guards when a guarded endpoint errors', async () => {
    const { fetchImpl } = makeFetch((call) =>
      call.url.endsWith('/api/whatsapp/provider')
        ? jsonResponse(500, { error: 'boom' })
        : healthyHandler(call)
    );
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe: makeDbProbe(),
      log: () => {},
    });
    const check = checkById(result, 'app.guards');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('/api/whatsapp/provider');
    expect(check.detail).toContain('HTTP 500');
  });

  it('fails accounts.sessions when a Baileys session is in an attention state', async () => {
    const { fetchImpl } = makeFetch(healthyHandler);
    const dbProbe = makeDbProbe({
      accounts: async () => ({
        ok: true,
        configs: [{ account_id: 'acc-web', provider: 'baileys' }],
        sessions: [
          {
            account_id: 'acc-web',
            status: 'banned',
            last_disconnect_code: 403,
          },
        ],
      }),
    });
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe,
      log: () => {},
    });
    const check = checkById(result, 'accounts.sessions');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('banned');
    expect(check.detail).toContain('403');
  });

  it('warns when a Baileys account has not been paired yet', async () => {
    const { fetchImpl } = makeFetch(healthyHandler);
    const dbProbe = makeDbProbe({
      accounts: async () => ({
        ok: true,
        configs: [{ account_id: 'acc-web', provider: 'baileys' }],
        sessions: [{ account_id: 'acc-web', status: 'disconnected' }],
      }),
    });
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe,
      log: () => {},
    });
    const check = checkById(result, 'accounts.sessions');
    expect(check.status).toBe('warn');
    expect(check.detail).toContain('not connected');
  });

  it('warns when a legacy cloud_api account remains alongside Baileys accounts', async () => {
    const { fetchImpl } = makeFetch(healthyHandler);
    const dbProbe = makeDbProbe({
      accounts: async () => ({
        ok: true,
        configs: [
          { account_id: 'acc-cloud', provider: 'cloud_api' },
          { account_id: 'acc-web', provider: 'baileys' },
        ],
        sessions: [{ account_id: 'acc-web', status: 'connected' }],
      }),
    });
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe,
      log: () => {},
    });
    const check = checkById(result, 'accounts.sessions');
    expect(check.status).toBe('warn');
    expect(check.detail).toContain(
      '2 account(s): 1 cloud_api, 1 baileys, all connected'
    );
    expect(check.detail).toContain('migrate:cloud-api-data');
  });

  it('fails when all accounts are still cloud_api (data migration not run)', async () => {
    const { fetchImpl } = makeFetch(healthyHandler);
    const dbProbe = makeDbProbe({
      accounts: async () => ({
        ok: true,
        configs: [{ account_id: 'acc-cloud', provider: 'cloud_api' }],
        sessions: [],
      }),
    });
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe,
      log: () => {},
    });
    const check = checkById(result, 'accounts.sessions');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('all cloud_api');
    expect(check.detail).toContain('migrate:cloud-api-data');
  });

  it('skips database checks when no probe is available', async () => {
    const { fetchImpl } = makeFetch(healthyHandler);
    const result = await runVerification({
      env: { WACRM_APP_URL: 'https://crm.example.com' },
      fetchImpl,
      dbProbe: null,
      log: () => {},
    });
    expect(checkById(result, 'db.provider_columns').status).toBe('skip');
    expect(checkById(result, 'db.worker_tables').status).toBe('skip');
    expect(checkById(result, 'db.migrations').status).toBe('skip');
    expect(checkById(result, 'db.feature_schema').status).toBe('skip');
    expect(checkById(result, 'db.recovery').status).toBe('skip');
    expect(checkById(result, 'accounts.sessions').status).toBe('skip');
    expect(result.ok).toBe(true);
  });

  it('falls back to worker session data when the database is unavailable', async () => {
    const { fetchImpl } = makeFetch((call) =>
      call.url.includes('worker:3100')
        ? jsonResponse(200, {
            ok: true,
            sessions: 1,
            sessionSummaries: [
              { accountId: 'acc-web', status: 'connected' },
            ],
            queue: null,
          })
        : healthyHandler(call)
    );
    const result = await runVerification({
      env: HEALTHY_ENV,
      fetchImpl,
      dbProbe: null,
      log: () => {},
    });
    const check = checkById(result, 'accounts.sessions');
    expect(check.status).toBe('pass');
    expect(check.detail).toContain('from worker /health');
    expect(check.detail).toContain('1/1 connected');
  });
});

describe('runVerification — guarded API v1 smoke test', () => {
  const SMOKE_ENV = {
    ...HEALTHY_ENV,
    WACRM_API_KEY: 'wacrm_live_test_key',
    WACRM_SMOKE_TO: '+14155550123',
  };

  function smokeHandler(state: {
    listCalls: number;
  }): (call: FetchCall) => FakeResponse {
    return (call) => {
      if (call.url === 'https://crm.example.com/api/v1/me') {
        if (!call.headers.authorization) {
          return jsonResponse(401, { error: 'Unauthorized' });
        }
        return jsonResponse(200, {
          data: {
            account: { id: 'acc-web', name: 'Acme' },
            key: {
              id: 'key-1',
              scopes: ['messages:send', 'messages:read', 'conversations:read'],
            },
          },
        });
      }
      if (
        call.url === 'https://crm.example.com/api/v1/messages' &&
        call.method === 'POST'
      ) {
        return jsonResponse(201, {
          data: {
            message_id: 'msg-1',
            whatsapp_message_id: 'BAE5',
            conversation_id: 'conv-1',
            contact_id: 'contact-1',
            contact_created: false,
          },
        });
      }
      if (
        call.url.startsWith(
          'https://crm.example.com/api/v1/conversations/conv-1/messages'
        )
      ) {
        state.listCalls += 1;
        const outbound = {
          id: 'msg-1',
          conversation_id: 'conv-1',
          direction: 'outbound',
          content_type: 'text',
          content_text: '[wacrm-verify test] hi',
          status: state.listCalls >= 2 ? 'delivered' : 'sent',
          whatsapp_message_id: 'BAE5',
          created_at: '2027-01-01T12:00:00.500Z',
        };
        const inbound = {
          id: 'msg-2',
          conversation_id: 'conv-1',
          direction: 'inbound',
          content_type: 'text',
          content_text: 'confirmed',
          status: 'delivered',
          whatsapp_message_id: 'BAE6',
          created_at: '2027-01-01T12:00:05.000Z',
        };
        if (state.listCalls >= 3) {
          return jsonResponse(200, {
            data: [inbound, outbound],
            meta: { next_cursor: null },
          });
        }
        return jsonResponse(200, {
          data: [outbound],
          meta: { next_cursor: null },
        });
      }
      return healthyHandler(call);
    };
  }

  it('sends one tagged message, waits for receipt and inbound reply, checks persistence', async () => {
    const state = { listCalls: 0 };
    const { fetchImpl, calls } = makeFetch(smokeHandler(state));
    let clock = Date.parse('2027-01-01T12:00:00.000Z');
    const result = await runVerification({
      options: {
        ...parseOptions([
          '--smoke',
          '--wait-receipt',
          '10',
          '--wait-reply',
          '10',
        ]),
      },
      env: SMOKE_ENV,
      fetchImpl,
      dbProbe: makeDbProbe(),
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
      log: () => {},
    });

    expect(result.ok).toBe(true);
    expect(checkById(result, 'smoke.send').status).toBe('pass');
    expect(checkById(result, 'smoke.send').detail).toContain(
      'message_id=msg-1'
    );
    expect(checkById(result, 'smoke.receipt').status).toBe('pass');
    expect(checkById(result, 'smoke.receipt').detail).toContain(
      'status=delivered'
    );
    expect(checkById(result, 'smoke.receive').status).toBe('pass');
    expect(checkById(result, 'smoke.receive').detail).toContain(
      'inbound reply received'
    );
    expect(checkById(result, 'smoke.persistence').status).toBe('pass');
    expect(checkById(result, 'smoke.persistence').detail).toContain(
      'messages.provider=baileys'
    );
    expect(checkById(result, 'smoke.persistence').detail).toContain(
      'whatsapp_message_key present'
    );
    expect(checkById(result, 'smoke.inbound_persistence').status).toBe('pass');
    expect(checkById(result, 'smoke.inbound_persistence').detail).toContain(
      'inbound messages.provider=baileys'
    );
    expect(checkById(result, 'smoke.inbound_persistence').detail).toContain(
      'whatsapp_message_key present'
    );

    const post = calls.find(
      (c) => c.method === 'POST' && c.url.endsWith('/api/v1/messages')
    );
    expect(post).toBeDefined();
    expect(post?.headers.authorization).toBe('Bearer wacrm_live_test_key');
    const body = JSON.parse(post?.body ?? '{}');
    expect(body.to).toBe('+14155550123');
    expect(body.type).toBe('text');
    expect(body.text).toContain('[wacrm-verify ');
    expect(body.text).toContain('20270101T120000Z');
    const meCall = calls.find(
      (c) => c.url.endsWith('/api/v1/me') && c.headers.authorization
    );
    expect(meCall?.headers.authorization).toBe('Bearer wacrm_live_test_key');
    const guardMeCall = calls.find(
      (c) => c.url.endsWith('/api/v1/me') && !c.headers.authorization
    );
    expect(guardMeCall).toBeDefined();
  });

  it('never sends when --smoke is not passed', async () => {
    const { fetchImpl, calls } = makeFetch((call) => {
      if (call.method === 'POST') {
        throw new Error('read-only run must not POST');
      }
      return healthyHandler(call);
    });
    const result = await runVerification({
      env: SMOKE_ENV,
      fetchImpl,
      dbProbe: makeDbProbe(),
      log: () => {},
    });
    expect(checkById(result, 'smoke.send').status).toBe('skip');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    expect(result.ok).toBe(true);
  });

  it('fails smoke.send when the API key is missing', async () => {
    const { fetchImpl, calls } = makeFetch(healthyHandler);
    const result = await runVerification({
      options: { ...parseOptions(['--smoke']) },
      env: { ...HEALTHY_ENV, WACRM_SMOKE_TO: '+14155550123' },
      fetchImpl,
      dbProbe: makeDbProbe(),
      log: () => {},
    });
    const check = checkById(result, 'smoke.send');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('WACRM_API_KEY');
    expect(checkById(result, 'smoke.receipt').status).toBe('skip');
    expect(checkById(result, 'smoke.persistence').status).toBe('skip');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('fails smoke.send when WACRM_SMOKE_TO is missing or not E.164', async () => {
    const { fetchImpl } = makeFetch(healthyHandler);
    for (const [smokeTo, expected] of [
      [undefined, 'WACRM_SMOKE_TO is not set'],
      ['14155550123', 'not an E.164 phone number'],
    ] as const) {
      const result = await runVerification({
        options: { ...parseOptions(['--smoke']) },
        env: {
          ...HEALTHY_ENV,
          WACRM_API_KEY: 'wacrm_live_test_key',
          ...(smokeTo ? { WACRM_SMOKE_TO: smokeTo } : {}),
        },
        fetchImpl,
        dbProbe: makeDbProbe(),
        log: () => {},
      });
      const check = checkById(result, 'smoke.send');
      expect(check.status).toBe('fail');
      expect(check.detail).toContain(expected);
    }
  });

  it('fails smoke.send when the key lacks required scopes', async () => {
    const { fetchImpl } = makeFetch((call) => {
      if (call.url.endsWith('/api/v1/me')) {
        if (!call.headers.authorization) {
          return jsonResponse(401, { error: 'Unauthorized' });
        }
        return jsonResponse(200, {
          data: {
            account: { id: 'acc-web', name: 'Acme' },
            key: { id: 'key-1', scopes: ['messages:send'] },
          },
        });
      }
      return healthyHandler(call);
    });
    const result = await runVerification({
      options: { ...parseOptions(['--smoke']) },
      env: SMOKE_ENV,
      fetchImpl,
      dbProbe: makeDbProbe(),
      log: () => {},
    });
    const check = checkById(result, 'smoke.send');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('messages:read');
    expect(check.detail).toContain('conversations:read');
  });

  it('surfaces provider errors with an actionable hint', async () => {
    const { fetchImpl } = makeFetch((call) => {
      if (call.method === 'POST') {
        return jsonResponse(503, {
          error: {
            code: 'whatsapp_provider_unavailable',
            message: 'Baileys transport unavailable',
          },
        });
      }
      if (call.url.endsWith('/api/v1/me')) {
        if (!call.headers.authorization) {
          return jsonResponse(401, { error: 'Unauthorized' });
        }
        return jsonResponse(200, {
          data: {
            account: { id: 'acc-web', name: 'Acme' },
            key: {
              id: 'key-1',
              scopes: ['messages:send', 'messages:read', 'conversations:read'],
            },
          },
        });
      }
      return healthyHandler(call);
    });
    const result = await runVerification({
      options: { ...parseOptions(['--smoke']) },
      env: SMOKE_ENV,
      fetchImpl,
      dbProbe: makeDbProbe(),
      log: () => {},
    });
    const check = checkById(result, 'smoke.send');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('whatsapp_provider_unavailable');
    expect(check.hint).toContain('WHATSAPP_WORKER_URL');
    expect(result.ok).toBe(false);
  });

  it('explains a 24-hour guardrail rejection with an actionable hint', async () => {
    const { fetchImpl } = makeFetch((call) => {
      if (call.method === 'POST') {
        return jsonResponse(403, {
          error: {
            code: 'window_expired',
            message:
              'The 24-hour customer service window has expired — send a template to reopen the conversation.',
          },
        });
      }
      if (call.url.endsWith('/api/v1/me')) {
        if (!call.headers.authorization) {
          return jsonResponse(401, { error: 'Unauthorized' });
        }
        return jsonResponse(200, {
          data: {
            account: { id: 'acc-web', name: 'Acme' },
            key: {
              id: 'key-1',
              scopes: ['messages:send', 'messages:read', 'conversations:read'],
            },
          },
        });
      }
      return healthyHandler(call);
    });
    const result = await runVerification({
      options: { ...parseOptions(['--smoke']) },
      env: SMOKE_ENV,
      fetchImpl,
      dbProbe: makeDbProbe(),
      log: () => {},
    });
    const check = checkById(result, 'smoke.send');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('window_expired');
    expect(check.hint).toContain('24-hour');
    expect(check.hint).toContain('enforce_24h_window');
  });

  it('fails smoke.receive when no inbound reply arrives before the deadline', async () => {
    const state = { listCalls: 0 };
    const { fetchImpl } = makeFetch((call) => {
      if (call.url.endsWith('/api/v1/me')) {
        if (!call.headers.authorization) {
          return jsonResponse(401, { error: 'Unauthorized' });
        }
        return jsonResponse(200, {
          data: {
            account: { id: 'acc-web', name: 'Acme' },
            key: {
              id: 'key-1',
              scopes: ['messages:send', 'messages:read', 'conversations:read'],
            },
          },
        });
      }
      if (call.method === 'POST') {
        return jsonResponse(201, {
          data: {
            message_id: 'msg-1',
            whatsapp_message_id: 'BAE5',
            conversation_id: 'conv-1',
            contact_id: 'contact-1',
            contact_created: false,
          },
        });
      }
      if (call.url.includes('/conversations/conv-1/messages')) {
        state.listCalls += 1;
        return jsonResponse(200, {
          data: [
            {
              id: 'msg-1',
              conversation_id: 'conv-1',
              direction: 'outbound',
              content_type: 'text',
              content_text: 'hi',
              status: 'delivered',
              whatsapp_message_id: 'BAE5',
              created_at: '2027-01-01T12:00:00.500Z',
            },
          ],
          meta: { next_cursor: null },
        });
      }
      return healthyHandler(call);
    });
    let clock = Date.parse('2027-01-01T12:00:00.000Z');
    const result = await runVerification({
      options: { ...parseOptions(['--smoke', '--wait-reply', '4']) },
      env: SMOKE_ENV,
      fetchImpl,
      dbProbe: makeDbProbe(),
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
      log: () => {},
    });
    const check = checkById(result, 'smoke.receive');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('no inbound reply');
    expect(result.ok).toBe(false);
  });

  it('warns when the delivery receipt times out', async () => {
    const { fetchImpl } = makeFetch((call) => {
      if (call.url.endsWith('/api/v1/me')) {
        if (!call.headers.authorization) {
          return jsonResponse(401, { error: 'Unauthorized' });
        }
        return jsonResponse(200, {
          data: {
            account: { id: 'acc-web', name: 'Acme' },
            key: {
              id: 'key-1',
              scopes: ['messages:send', 'messages:read', 'conversations:read'],
            },
          },
        });
      }
      if (call.method === 'POST') {
        return jsonResponse(201, {
          data: {
            message_id: 'msg-1',
            whatsapp_message_id: 'BAE5',
            conversation_id: 'conv-1',
            contact_id: 'contact-1',
            contact_created: false,
          },
        });
      }
      if (call.url.includes('/conversations/conv-1/messages')) {
        return jsonResponse(200, {
          data: [
            {
              id: 'msg-1',
              conversation_id: 'conv-1',
              direction: 'outbound',
              content_type: 'text',
              content_text: 'hi',
              status: 'sent',
              whatsapp_message_id: 'BAE5',
              created_at: '2027-01-01T12:00:00.500Z',
            },
          ],
          meta: { next_cursor: null },
        });
      }
      return healthyHandler(call);
    });
    let clock = Date.parse('2027-01-01T12:00:00.000Z');
    const result = await runVerification({
      options: { ...parseOptions(['--smoke', '--wait-receipt', '4']) },
      env: SMOKE_ENV,
      fetchImpl,
      dbProbe: makeDbProbe(),
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
      log: () => {},
    });
    const check = checkById(result, 'smoke.receipt');
    expect(check.status).toBe('warn');
    expect(check.detail).toContain('status still sent');
    expect(result.ok).toBe(true);
  });

  it('fails smoke.persistence when messages.provider does not match the account', async () => {
    const state = { listCalls: 0 };
    const { fetchImpl } = makeFetch(smokeHandler(state));
    const dbProbe = makeDbProbe({
      message: async () => ({
        provider: 'cloud_api',
        whatsapp_message_key: null,
        message_id: 'wamid.x',
        status: 'sent',
      }),
    });
    const result = await runVerification({
      options: { ...parseOptions(['--smoke']) },
      env: SMOKE_ENV,
      fetchImpl,
      dbProbe,
      log: () => {},
    });
    const check = checkById(result, 'smoke.persistence');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('messages.provider=cloud_api');
    expect(check.detail).toContain('expected baileys');
  });

  it('warns when a Baileys message row has no whatsapp_message_key', async () => {
    const state = { listCalls: 0 };
    const { fetchImpl } = makeFetch(smokeHandler(state));
    const dbProbe = makeDbProbe({
      message: async () => ({
        provider: 'baileys',
        whatsapp_message_key: null,
        message_id: 'BAE5',
        status: 'sent',
      }),
    });
    const result = await runVerification({
      options: { ...parseOptions(['--smoke']) },
      env: SMOKE_ENV,
      fetchImpl,
      dbProbe,
      log: () => {},
    });
    const check = checkById(result, 'smoke.persistence');
    expect(check.status).toBe('warn');
    expect(check.detail).toContain('whatsapp_message_key is null');
  });

  it('skips smoke.persistence without database access', async () => {
    const state = { listCalls: 0 };
    const { fetchImpl } = makeFetch(smokeHandler(state));
    const result = await runVerification({
      options: { ...parseOptions(['--smoke']) },
      env: SMOKE_ENV,
      fetchImpl,
      dbProbe: null,
      log: () => {},
    });
    expect(checkById(result, 'smoke.persistence').status).toBe('skip');
    expect(checkById(result, 'smoke.inbound_persistence').status).toBe('skip');
    expect(checkById(result, 'smoke.send').status).toBe('pass');
  });

  it('fails smoke.inbound_persistence when the inbound row has the wrong provider', async () => {
    const state = { listCalls: 0 };
    const { fetchImpl } = makeFetch(smokeHandler(state));
    const dbProbe = makeDbProbe({
      message: async (id: string) =>
        id === 'msg-2'
          ? {
              provider: 'cloud_api',
              whatsapp_message_key: null,
              message_id: 'wamid.inbound',
              status: 'delivered',
            }
          : {
              provider: 'baileys',
              whatsapp_message_key: { id: 'BAE5' },
              message_id: 'BAE5',
              status: 'sent',
            },
    });
    let clock = Date.parse('2027-01-01T12:00:00.000Z');
    const result = await runVerification({
      options: {
        ...parseOptions(['--smoke', '--wait-reply', '10']),
      },
      env: SMOKE_ENV,
      fetchImpl,
      dbProbe,
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
      log: () => {},
    });
    const check = checkById(result, 'smoke.inbound_persistence');
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('inbound messages.provider=cloud_api');
    expect(check.detail).toContain('expected baileys');
    expect(checkById(result, 'smoke.persistence').status).toBe('pass');
  });

  it('warns when the inbound Baileys row has no message key', async () => {
    const state = { listCalls: 0 };
    const { fetchImpl } = makeFetch(smokeHandler(state));
    const dbProbe = makeDbProbe({
      message: async (id: string) =>
        id === 'msg-2'
          ? {
              provider: 'baileys',
              whatsapp_message_key: null,
              message_id: 'BAE6',
              status: 'delivered',
            }
          : {
              provider: 'baileys',
              whatsapp_message_key: { id: 'BAE5' },
              message_id: 'BAE5',
              status: 'sent',
            },
    });
    let clock = Date.parse('2027-01-01T12:00:00.000Z');
    const result = await runVerification({
      options: { ...parseOptions(['--smoke', '--wait-reply', '10']) },
      env: SMOKE_ENV,
      fetchImpl,
      dbProbe,
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
      log: () => {},
    });
    const check = checkById(result, 'smoke.inbound_persistence');
    expect(check.status).toBe('warn');
    expect(check.detail).toContain('whatsapp_message_key is null');
    expect(result.ok).toBe(true);
  });

  it('skips smoke.inbound_persistence when no reply arrives', async () => {
    const { fetchImpl } = makeFetch((call) => {
      if (call.url.endsWith('/api/v1/me')) {
        if (!call.headers.authorization) {
          return jsonResponse(401, { error: 'Unauthorized' });
        }
        return jsonResponse(200, {
          data: {
            account: { id: 'acc-web', name: 'Acme' },
            key: {
              id: 'key-1',
              scopes: ['messages:send', 'messages:read', 'conversations:read'],
            },
          },
        });
      }
      if (call.method === 'POST') {
        return jsonResponse(201, {
          data: {
            message_id: 'msg-1',
            whatsapp_message_id: 'BAE5',
            conversation_id: 'conv-1',
            contact_id: 'contact-1',
            contact_created: false,
          },
        });
      }
      if (call.url.includes('/conversations/conv-1/messages')) {
        return jsonResponse(200, {
          data: [
            {
              id: 'msg-1',
              conversation_id: 'conv-1',
              direction: 'outbound',
              content_type: 'text',
              content_text: 'hi',
              status: 'delivered',
              whatsapp_message_id: 'BAE5',
              created_at: '2027-01-01T12:00:00.500Z',
            },
          ],
          meta: { next_cursor: null },
        });
      }
      return healthyHandler(call);
    });
    let clock = Date.parse('2027-01-01T12:00:00.000Z');
    const result = await runVerification({
      options: { ...parseOptions(['--smoke', '--wait-reply', '4']) },
      env: SMOKE_ENV,
      fetchImpl,
      dbProbe: makeDbProbe(),
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
      log: () => {},
    });
    expect(checkById(result, 'smoke.inbound_persistence').status).toBe('skip');
    expect(checkById(result, 'smoke.receive').status).toBe('fail');
  });
});

describe('main', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prints usage and returns 0 for --help', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const code = await main(['--help']);
    expect(code).toBe(EXIT_OK);
    expect(String(log.mock.calls[0]?.[0])).toContain(
      'Usage: npm run verify:whatsapp-web'
    );
  });

  it('prints an error and returns 2 for invalid options', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const code = await main(['--bogus']);
    expect(code).toBe(EXIT_USAGE);
    expect(String(err.mock.calls[0]?.[0])).toContain('Unknown option');
  });

  it('prints a JSON report and returns the exit code', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { fetchImpl } = makeFetch((call) =>
      call.url.includes('/api/health')
        ? jsonResponse(503, { status: 'degraded' })
        : healthyHandler(call)
    );
    const code = await main(['--json'], {
      env: { WACRM_APP_URL: 'https://crm.example.com' },
      fetchImpl,
      dbProbe: null,
      log: () => {},
    });
    expect(code).toBe(EXIT_FAILED);
    const printed = String(log.mock.calls[0]?.[0]);
    const parsed = JSON.parse(printed);
    expect(parsed.ok).toBe(false);
    expect(
      parsed.checks.some((c: { id: string }) => c.id === 'app.health')
    ).toBe(true);
  });
});
