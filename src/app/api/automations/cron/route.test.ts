import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  expireAwaitingReplies: vi.fn(),
  requeueStalledExecutions: vi.fn(),
  claimPendingExecution: vi.fn(),
  resumePendingExecution: vi.fn(),
  loadDueExecutions: vi.fn(),
  dispatchDueTimeBasedAutomations: vi.fn(),
}));

vi.mock('@/lib/automations/due-executions', () => ({
  loadDueExecutions: h.loadDueExecutions,
}));

vi.mock('@/lib/automations/time-based', () => ({
  dispatchDueTimeBasedAutomations: h.dispatchDueTimeBasedAutomations,
}));

vi.mock('@/lib/automations/engine', () => ({
  expireAwaitingReplies: h.expireAwaitingReplies,
  requeueStalledExecutions: h.requeueStalledExecutions,
  claimPendingExecution: h.claimPendingExecution,
  resumePendingExecution: h.resumePendingExecution,
}));

import { GET } from './route';

function call(secret = 'cron-secret') {
  return GET(
    new Request('http://localhost/api/automations/cron', {
      headers: secret ? { 'x-cron-secret': secret } : {},
    })
  );
}

function dueRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'pe-1',
    automation_id: 'auto-1',
    account_id: 'acct-1',
    user_id: 'user-1',
    contact_id: 'contact-1',
    log_id: 'log-1',
    parent_step_id: null,
    branch: null,
    next_step_position: 2,
    parked_step_id: null,
    context: { message_text: 'hello' },
    ...overrides,
  };
}

beforeEach(() => {
  process.env.AUTOMATION_CRON_SECRET = 'cron-secret';
  h.expireAwaitingReplies.mockReset();
  h.requeueStalledExecutions.mockReset();
  h.claimPendingExecution.mockReset();
  h.resumePendingExecution.mockReset();
  h.loadDueExecutions.mockReset();
  h.dispatchDueTimeBasedAutomations.mockReset();
  h.dispatchDueTimeBasedAutomations.mockResolvedValue(0);
  h.expireAwaitingReplies.mockResolvedValue(0);
  h.requeueStalledExecutions.mockResolvedValue(0);
  h.loadDueExecutions.mockResolvedValue({ data: [], error: null });
  h.claimPendingExecution.mockResolvedValue(true);
  h.resumePendingExecution.mockResolvedValue(undefined);
});

describe('GET /api/automations/cron', () => {
  it('returns 503 when the cron secret is not configured', async () => {
    delete process.env.AUTOMATION_CRON_SECRET;
    const res = await call();
    expect(res.status).toBe(503);
    expect(h.loadDueExecutions).not.toHaveBeenCalled();
  });

  it('returns 401 for a missing or wrong secret', async () => {
    for (const secret of ['', 'wrong-secret']) {
      const res = await call(secret);
      expect(res.status).toBe(401);
    }
    expect(h.loadDueExecutions).not.toHaveBeenCalled();
  });

  it('trims whitespace around the configured secret', async () => {
    process.env.AUTOMATION_CRON_SECRET = '  cron-secret  ';
    const res = await call('cron-secret');
    expect(res.status).toBe(200);
    expect(h.loadDueExecutions).toHaveBeenCalledTimes(1);
  });

  it('sweeps expired waits and stalled claims, then reports zero due rows', async () => {
    h.expireAwaitingReplies.mockResolvedValue(2);
    h.requeueStalledExecutions.mockResolvedValue(1);
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ processed: 0, expired: 2, requeued: 1, scheduled: 0 });
    expect(h.expireAwaitingReplies).toHaveBeenCalledTimes(1);
    expect(h.requeueStalledExecutions).toHaveBeenCalledTimes(1);
  });

  it('dispatches due time-based automations on each cron tick', async () => {
    h.dispatchDueTimeBasedAutomations.mockResolvedValue(2);
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      processed: 0,
      expired: 0,
      requeued: 0,
      scheduled: 2,
    });
    expect(h.dispatchDueTimeBasedAutomations).toHaveBeenCalledTimes(1);
  });

  it('claims and resumes each due execution (including Baileys accounts)', async () => {
    const rows = [dueRow(), dueRow({ id: 'pe-2', account_id: 'acct-2' })];
    h.loadDueExecutions.mockResolvedValue({ data: rows, error: null });
    h.claimPendingExecution
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ processed: 1, expired: 0, requeued: 0, scheduled: 0 });
    expect(h.claimPendingExecution).toHaveBeenCalledWith('pe-1');
    expect(h.claimPendingExecution).toHaveBeenCalledWith('pe-2');
    expect(h.resumePendingExecution).toHaveBeenCalledTimes(1);
    expect(h.resumePendingExecution).toHaveBeenCalledWith({
      id: 'pe-1',
      automation_id: 'auto-1',
      account_id: 'acct-1',
      user_id: 'user-1',
      contact_id: 'contact-1',
      log_id: 'log-1',
      parent_step_id: null,
      branch: null,
      next_step_position: 2,
      parked_step_id: null,
      context: { message_text: 'hello' },
    });
  });

  it('preserves null optional fields and defaults a missing context', async () => {
    h.loadDueExecutions.mockResolvedValue({
      data: [
        dueRow({
          contact_id: null,
          log_id: null,
          context: null,
          parked_step_id: 'step-9',
        }),
      ],
      error: null,
    });
    await call();
    expect(h.resumePendingExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        contact_id: null,
        log_id: null,
        context: {},
        parked_step_id: 'step-9',
      })
    );
  });

  it('keeps processing the batch when one execution throws', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      h.loadDueExecutions.mockResolvedValue({
        data: [dueRow({ id: 'pe-bad' }), dueRow({ id: 'pe-good' })],
        error: null,
      });
      h.resumePendingExecution
        .mockRejectedValueOnce(new Error('provider send failed'))
        .mockResolvedValueOnce(undefined);

      const res = await call();
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ processed: 1, expired: 0, requeued: 0, scheduled: 0 });
      expect(h.resumePendingExecution).toHaveBeenCalledTimes(2);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('stops claiming new rows once the batch time budget is spent', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const nowSpy = vi.spyOn(Date, 'now');
    let now = 1_000_000;
    nowSpy.mockImplementation(() => now);
    try {
      h.loadDueExecutions.mockResolvedValue({
        data: [dueRow({ id: 'pe-1' }), dueRow({ id: 'pe-2' })],
        error: null,
      });
      h.resumePendingExecution.mockImplementation(async () => {
        now += 50_000;
      });

      const res = await call();
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ processed: 1, expired: 0, requeued: 0, scheduled: 0 });
      expect(h.claimPendingExecution).toHaveBeenCalledTimes(1);
      expect(h.claimPendingExecution).toHaveBeenCalledWith('pe-1');
      expect(h.resumePendingExecution).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('returns 500 when loading due executions fails', async () => {
    h.loadDueExecutions.mockResolvedValue({
      data: null,
      error: { message: 'function missing' },
    });
    const res = await call();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'function missing' });
  });
});
