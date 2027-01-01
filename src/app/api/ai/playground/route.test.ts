import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  loadAiConfig: vi.fn(),
  retrieveKnowledge: vi.fn(),
  generateReply: vi.fn(),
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
    accountId: 'acct-1',
    userId: 'user-1',
    role: 'agent',
    supabase: {},
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 500,
  }),
}))

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: h.checkRateLimit,
  rateLimitResponse: (r: unknown) => ({ body: { error: 'rate limited', r }, status: 429 }),
  RATE_LIMITS: {
    aiDraft: { limit: 20, windowMs: 60_000 },
    aiDraftAccount: { limit: 60, windowMs: 60_000 },
  },
}))

vi.mock('@/lib/ai/config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('@/lib/ai/knowledge', () => ({ retrieveKnowledge: h.retrieveKnowledge }))
vi.mock('@/lib/ai/generate', () => ({ generateReply: h.generateReply }))
vi.mock('@/lib/ai/defaults', () => ({ buildSystemPrompt: () => 'system' }))
vi.mock('@/lib/ai/query', () => ({ latestUserMessage: () => 'hi' }))

import { POST } from './route'

function post() {
  return POST(
    new Request('http://t/api/ai/playground', {
      method: 'POST',
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    }),
  ) as unknown as Promise<{ status: number; body: Record<string, unknown> }>
}

beforeEach(() => {
  h.checkRateLimit.mockReset().mockReturnValue({ success: true })
  h.loadAiConfig.mockReset().mockResolvedValue({ provider: 'openai', model: 'm' })
  h.retrieveKnowledge.mockReset().mockResolvedValue([])
  h.generateReply.mockReset().mockResolvedValue({ text: 'hello', handoff: false })
})

describe('POST /api/ai/playground rate limits', () => {
  it('rejects once the per-user limit is hit', async () => {
    h.checkRateLimit.mockImplementation((key: string) => ({
      success: key !== 'ai-playground:user-1',
    }))
    const res = await post()
    expect(res.status).toBe(429)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.checkRateLimit).toHaveBeenCalledWith(
      'ai-playground:user-1',
      expect.objectContaining({ limit: 20 }),
    )
  })

  it('enforces the account-wide cap on the shared provider key', async () => {
    h.checkRateLimit.mockImplementation((key: string) => ({
      success: key !== 'ai-playground-acct:acct-1',
    }))
    const res = await post()
    expect(res.status).toBe(429)
    expect(h.generateReply).not.toHaveBeenCalled()
    expect(h.checkRateLimit).toHaveBeenCalledWith(
      'ai-playground-acct:acct-1',
      expect.objectContaining({ limit: 60 }),
    )
  })

  it('returns the generated reply when both limits pass', async () => {
    const res = await post()
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ reply: 'hello', handoff: false })
    expect(h.checkRateLimit).toHaveBeenCalledTimes(2)
  })
})
