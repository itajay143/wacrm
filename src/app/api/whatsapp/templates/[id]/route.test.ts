import { beforeEach, describe, expect, it, vi } from 'vitest'

/** Role `requireRole` reads off the caller's profile row. */
let callerRole = 'admin'

const TEMPLATE = {
  id: '3f1c9d2e-4b5a-4c6d-8e7f-0a1b2c3d4e5f',
  name: 'order_update',
  status: 'APPROVED',
  category: 'Marketing',
  meta_template_id: null,
  language: 'en_US',
  source: 'local',
}

let templateRow: Record<string, unknown> | null = TEMPLATE

/** Local writes the route managed to land. */
const templateUpdates: Record<string, unknown>[] = []
let templateDeletes = 0

function makeSupabaseMock() {
  function builder(table: string) {
    const result = () => {
      switch (table) {
        case 'profiles':
          return {
            data: { account_id: 'acct-1', account_role: callerRole },
            error: null,
          }
        case 'accounts':
          return { data: { id: 'acct-1', name: 'Acme' }, error: null }
        case 'message_templates':
          return { data: templateRow, error: null }
        default:
          return { data: null, error: null }
      }
    }

    const b: Record<string, unknown> = {}
    const chain = () => b
    for (const m of ['select', 'eq', 'in', 'order', 'limit']) b[m] = vi.fn(chain)
    b.update = vi.fn((patch: Record<string, unknown>) => {
      if (table === 'message_templates') templateUpdates.push(patch)
      return b
    })
    b.delete = vi.fn(() => {
      if (table === 'message_templates') templateDeletes += 1
      return b
    })
    b.single = vi.fn(async () => result())
    b.maybeSingle = vi.fn(async () => result())
    b.then = (resolve: (v: unknown) => unknown) => resolve(result())
    return b
  }

  return {
    auth: {
      getUser: vi.fn(async () => ({
        data: { user: { id: 'user-1' } },
        error: null,
      })),
    },
    from: vi.fn((table: string) => builder(table)),
  }
}

let supabaseMock = makeSupabaseMock()

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => supabaseMock),
}))

vi.mock('@/lib/flows/admin-client', () => ({ supabaseAdmin: () => supabaseMock }))

import { PATCH, DELETE } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

const params = Promise.resolve({ id: TEMPLATE.id })

function patchTemplate(overrides: Record<string, unknown> = {}) {
  return PATCH(
    new Request('http://localhost/api/whatsapp/templates/' + TEMPLATE.id, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'order_update',
        category: 'Marketing',
        language: 'en_US',
        body_text: 'Updated template body',
        ...overrides,
      }),
    }),
    { params },
  )
}

beforeEach(() => {
  __resetRateLimitForTests()
  templateUpdates.length = 0
  templateDeletes = 0
  callerRole = 'admin'
  templateRow = TEMPLATE
  supabaseMock = makeSupabaseMock()
})

describe('template lifecycle role gate (GHSA-m4fx-g6pr-hrw8)', () => {
  for (const role of ['viewer', 'agent']) {
    it(`refuses PATCH for a ${role} and writes nothing`, async () => {
      callerRole = role
      const res = await patchTemplate()
      expect(res.status).toBe(403)
      expect(templateUpdates).toHaveLength(0)
    })

    it(`refuses DELETE for a ${role} and writes nothing`, async () => {
      callerRole = role
      const res = await DELETE(new Request('http://localhost/t'), { params })
      expect(res.status).toBe(403)
      expect(templateDeletes).toBe(0)
    })
  }

  it('still lets an admin edit and delete', async () => {
    const patched = await patchTemplate()
    expect(patched.status).toBe(200)
    expect(templateUpdates).toHaveLength(1)

    const deleted = await DELETE(new Request('http://localhost/t'), { params })
    expect(deleted.status).toBe(200)
    expect(templateDeletes).toBe(1)
  })
})

describe('template lifecycle rate limit', () => {
  it('answers 429 once the per-user budget is spent', async () => {
    for (let i = 0; i < 30; i++) {
      const res = await DELETE(new Request('http://localhost/t'), { params })
      expect(res.status).toBe(200)
    }
    templateDeletes = 0

    const limited = await DELETE(new Request('http://localhost/t'), { params })
    expect(limited.status).toBe(429)
    expect(limited.headers.get('Retry-After')).toMatch(/^\d+$/)
    expect(templateDeletes).toBe(0)
  })
})

describe('PATCH local template', () => {
  it('saves edits immediately and keeps the template active', async () => {
    const res = await patchTemplate({ category: 'Utility' })

    expect(res.status).toBe(200)
    expect(templateUpdates[0]).toMatchObject({
      category: 'Utility',
      status: 'APPROVED',
      source: 'local',
      meta_template_id: null,
    })
  })

  it('rejects invalid payloads with 400 and writes nothing', async () => {
    const res = await patchTemplate({ body_text: '' })

    expect(res.status).toBe(400)
    expect(templateUpdates).toHaveLength(0)
  })

  it('404s a template outside the caller account', async () => {
    templateRow = null
    const res = await patchTemplate()
    expect(res.status).toBe(404)
    expect(templateUpdates).toHaveLength(0)
  })

  it('400s a malformed template id before any lookup', async () => {
    const res = await PATCH(
      new Request('http://localhost/api/whatsapp/templates/not-a-uuid', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'x', category: 'Marketing', language: 'en', body_text: 'hi' }),
      }),
      { params: Promise.resolve({ id: 'not-a-uuid' }) },
    )
    expect(res.status).toBe(400)
  })
})

describe('DELETE local template', () => {
  it('404s a template outside the caller account', async () => {
    templateRow = null
    const res = await DELETE(new Request('http://localhost/t'), { params })
    expect(res.status).toBe(404)
    expect(templateDeletes).toBe(0)
  })
})
