import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  automations: [] as Array<Record<string, unknown>>,
  logs: [] as Array<Record<string, unknown>>,
  automationsError: null as { message: string } | null,
  logError: null as { message: string } | null,
  runAutomationsForTrigger: vi.fn(),
}))

vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      const filters: Array<[string, string, unknown]> = []
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: (k: string, v: unknown) => (filters.push(['eq', k, v]), builder),
        gte: (k: string, v: unknown) => (filters.push(['gte', k, v]), builder),
        limit: () => builder,
        maybeSingle: () => {
          if (table === 'automation_logs') {
            if (h.logError) return Promise.resolve({ data: null, error: h.logError })
            const hit = h.logs.find((row) =>
              filters.every(([op, k, v]) =>
                op === 'eq'
                  ? row[k] === v
                  : typeof row[k] === 'string' && (row[k] as string) >= (v as string),
              ),
            )
            return Promise.resolve({ data: hit ?? null, error: null })
          }
          return Promise.resolve({ data: null, error: null })
        },
        then: (onF: (v: unknown) => unknown, onR?: (e: unknown) => unknown) => {
          if (table === 'automations') {
            if (h.automationsError) {
              return Promise.resolve({ data: null, error: h.automationsError }).then(onF, onR)
            }
            const rows = h.automations.filter((row) =>
              filters.every(([op, k, v]) => (op === 'eq' ? row[k] === v : true)),
            )
            return Promise.resolve({ data: rows, error: null }).then(onF, onR)
          }
          return Promise.resolve({ data: null, error: null }).then(onF, onR)
        },
      }
      return builder
    },
  }),
}))

vi.mock('./engine', () => ({
  runAutomationsForTrigger: h.runAutomationsForTrigger,
}))

import { dispatchDueTimeBasedAutomations } from './time-based'

const NOW = new Date('2026-01-05T09:00:00Z')

beforeEach(() => {
  h.automations = []
  h.logs = []
  h.automationsError = null
  h.logError = null
  h.runAutomationsForTrigger.mockReset().mockResolvedValue(undefined)
})

describe('dispatchDueTimeBasedAutomations', () => {
  it('does nothing when there are no active time-based automations', async () => {
    expect(await dispatchDueTimeBasedAutomations(NOW)).toBe(0)
    expect(h.runAutomationsForTrigger).not.toHaveBeenCalled()
  })

  it('dispatches due automations once per account with the slot clock', async () => {
    h.automations = [
      { id: 'a1', account_id: 'acct-1', trigger_type: 'time_based', is_active: true, trigger_config: { schedule: '0 9 * * 1-5' } },
      { id: 'a2', account_id: 'acct-1', trigger_type: 'time_based', is_active: true, trigger_config: { schedule: '09:00' } },
      { id: 'a3', account_id: 'acct-2', trigger_type: 'time_based', is_active: true, trigger_config: { schedule: '0 9 * * 1-5' } },
      { id: 'a4', account_id: 'acct-2', trigger_type: 'time_based', is_active: true, trigger_config: { schedule: '0 10 * * 1-5' } },
    ]
    expect(await dispatchDueTimeBasedAutomations(NOW)).toBe(3)
    expect(h.runAutomationsForTrigger).toHaveBeenCalledTimes(2)
    expect(h.runAutomationsForTrigger).toHaveBeenCalledWith({
      accountId: 'acct-1',
      triggerType: 'time_based',
      contactId: null,
      context: {},
      now: NOW,
    })
    expect(h.runAutomationsForTrigger).toHaveBeenCalledWith({
      accountId: 'acct-2',
      triggerType: 'time_based',
      contactId: null,
      context: {},
      now: NOW,
    })
  })

  it('skips a slot that already has a time_based log in the same minute', async () => {
    h.automations = [
      { id: 'a1', account_id: 'acct-1', trigger_type: 'time_based', is_active: true, trigger_config: { schedule: '0 9 * * *' } },
    ]
    h.logs = [
      {
        automation_id: 'a1',
        trigger_event: 'time_based',
        created_at: '2026-01-05T09:00:05.000Z',
      },
    ]
    expect(await dispatchDueTimeBasedAutomations(NOW)).toBe(0)
    expect(h.runAutomationsForTrigger).not.toHaveBeenCalled()
  })

  it('fires again when the previous log is from an earlier slot', async () => {
    h.automations = [
      { id: 'a1', account_id: 'acct-1', trigger_type: 'time_based', is_active: true, trigger_config: { schedule: '0 9 * * *' } },
    ]
    h.logs = [
      {
        automation_id: 'a1',
        trigger_event: 'time_based',
        created_at: '2026-01-04T09:00:05.000Z',
      },
    ]
    expect(await dispatchDueTimeBasedAutomations(NOW)).toBe(1)
    expect(h.runAutomationsForTrigger).toHaveBeenCalledTimes(1)
  })

  it('returns 0 when the automation lookup fails', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      h.automationsError = { message: 'db down' }
      expect(await dispatchDueTimeBasedAutomations(NOW)).toBe(0)
      expect(h.runAutomationsForTrigger).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  it('skips an automation whose dedupe lookup errors', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      h.automations = [
        { id: 'a1', account_id: 'acct-1', trigger_type: 'time_based', is_active: true, trigger_config: { schedule: '0 9 * * *' } },
      ]
      h.logError = { message: 'log lookup failed' }
      expect(await dispatchDueTimeBasedAutomations(NOW)).toBe(0)
      expect(h.runAutomationsForTrigger).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })
})
