import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  conv: null as Record<string, unknown> | null,
  updateError: null as { message: string } | null,
  updates: [] as Record<string, unknown>[],
  triggers: [] as unknown[],
  reset: vi.fn(),
}))

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}))

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'agent',
    supabase: {
      from: () => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: h.conv, error: null }),
            }),
          }),
        }),
        update: (patch: Record<string, unknown>) => ({
          eq: () => ({
            eq: async () => {
              if (h.updateError) return { error: h.updateError }
              h.updates.push(patch)
              return { error: null }
            },
          }),
        }),
      }),
    },
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 403,
  }),
}))

vi.mock('@/lib/automations/engine', () => ({
  runAutomationsForTrigger: async (input: unknown) => {
    h.triggers.push(input)
  },
}))

vi.mock('@/lib/rate-limit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/rate-limit')>()
  return {
    ...actual,
    checkRateLimit: () => ({ success: true, remaining: 10, resetAt: Date.now() + 1000 }),
  }
})

import { POST } from './route'

function post(conversationId: string, body: Record<string, unknown>) {
  return POST(
    new Request(`http://t/api/ai/autoreply/${conversationId}`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ conversationId }) },
  ) as unknown as Promise<{ status: number; body: Record<string, unknown> }>
}

beforeEach(() => {
  h.conv = { id: 'conv-1', contact_id: 'contact-1' }
  h.updateError = null
  h.updates = []
  h.triggers = []
})

describe('POST /api/ai/autoreply/[conversationId]', () => {
  it('assigns the caller on Take over and fires conversation_assigned', async () => {
    const res = await post('conv-1', { paused: true, assign_to_me: true })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ success: true, paused: true })
    expect(h.updates).toEqual([
      { ai_autoreply_disabled: true, assigned_agent_id: 'user-1' },
    ])
    expect(h.triggers).toEqual([
      {
        accountId: 'acc-1',
        triggerType: 'conversation_assigned',
        contactId: 'contact-1',
        context: { conversation_id: 'conv-1', agent_id: 'user-1' },
      },
    ])
  })

  it('pauses without assigning or firing the trigger when assign_to_me is absent', async () => {
    const res = await post('conv-1', { paused: true })
    expect(res.status).toBe(200)
    expect(h.updates).toEqual([{ ai_autoreply_disabled: true }])
    expect(h.triggers).toEqual([])
  })

  it('resumes without firing conversation_assigned', async () => {
    const res = await post('conv-1', { paused: false })
    expect(res.status).toBe(200)
    expect(h.updates).toEqual([
      {
        ai_autoreply_disabled: false,
        assigned_agent_id: null,
        ai_reply_count: 0,
        ai_handoff_summary: null,
      },
    ])
    expect(h.triggers).toEqual([])
  })

  it('returns 404 for a conversation outside the caller account', async () => {
    h.conv = null
    const res = await post('conv-missing', { paused: true, assign_to_me: true })
    expect(res.status).toBe(404)
    expect(h.updates).toEqual([])
    expect(h.triggers).toEqual([])
  })

  it('does not fire the trigger when the update fails', async () => {
    h.updateError = { message: 'boom' }
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await post('conv-1', { paused: true, assign_to_me: true })
    expect(res.status).toBe(500)
    expect(h.triggers).toEqual([])
    err.mockRestore()
  })
})
