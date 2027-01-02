// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, renderWithIntl, screen, waitFor } from '@/test/dom'
import {
  createSupabaseMock,
  findOp,
  hasOp,
  type QueryCall,
} from '@/test/supabase-mock'
import type { Deal, Pipeline, PipelineStage } from '@/types'
import PipelinesPage from './page'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  auth: { accountId: 'acct-1' as string | null },
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('@/hooks/use-can', () => ({ useCan: () => true }))
vi.mock('@/hooks/use-auth', () => ({ useAuth: () => mocks.auth }))
vi.mock('sonner', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}))
vi.mock('@/components/pipelines/pipeline-board', () => ({
  PipelineBoard: ({
    stages,
    deals,
    onDealMoved,
    onAddDeal,
    onEditDeal,
  }: {
    stages: PipelineStage[]
    deals: Deal[]
    onDealMoved: (dealId: string, stageId: string) => void
    onAddDeal: (stageId?: string) => void
    onEditDeal: (deal: Deal) => void
  }) => (
    <div>
      pipeline-board stages:{stages.length} deals:{deals.length}
      <button onClick={() => onDealMoved('d1', 's2')}>mock-move-deal</button>
      <button onClick={() => onAddDeal('s1')}>mock-add-deal</button>
      <button onClick={() => onEditDeal(deals[0])}>mock-edit-deal</button>
    </div>
  ),
}))
vi.mock('@/components/pipelines/pipeline-analytics', () => ({
  PipelineAnalytics: ({ stages, deals }: { stages: PipelineStage[]; deals: Deal[] }) => (
    <div>
      pipeline-analytics stages:{stages.length} deals:{deals.length}
    </div>
  ),
}))
vi.mock('@/components/pipelines/pipeline-settings', () => ({
  PipelineSettings: ({
    open,
    pipeline,
  }: {
    open: boolean
    pipeline: Pipeline
  }) => (
    <div>
      pipeline-settings open:{String(open)} pipeline:{pipeline.name}
    </div>
  ),
}))
vi.mock('@/components/pipelines/deal-form', () => ({
  DealForm: ({
    open,
    deal,
    pipelineId,
    defaultStageId,
  }: {
    open: boolean
    deal: Deal | null
    pipelineId: string
    defaultStageId: string
  }) => (
    <div>
      deal-form open:{String(open)} deal:{deal?.id ?? 'new'} stage:{defaultStageId} pipeline:{pipelineId}
    </div>
  ),
}))

function pipeline(overrides: Partial<Pipeline> = {}): Pipeline {
  return {
    id: 'p1',
    user_id: 'user-1',
    account_id: 'acct-1',
    name: 'Sales Pipeline',
    created_at: '2027-01-01T10:00:00.000Z',
    ...overrides,
  } as Pipeline
}

function stage(overrides: Partial<PipelineStage> = {}): PipelineStage {
  return {
    id: 's1',
    pipeline_id: 'p1',
    name: 'New Lead',
    color: '#3b82f6',
    position: 0,
    created_at: '2027-01-01T10:00:00.000Z',
    ...overrides,
  } as PipelineStage
}

function deal(overrides: Partial<Deal> = {}): Deal {
  return {
    id: 'd1',
    user_id: 'user-1',
    account_id: 'acct-1',
    pipeline_id: 'p1',
    stage_id: 's1',
    title: 'Acme renewal',
    value: 1200,
    currency: 'USD',
    contact_id: null,
    assigned_to: null,
    created_at: '2027-01-01T10:00:00.000Z',
    updated_at: '2027-01-01T10:00:00.000Z',
    ...overrides,
  } as Deal
}

interface SetupOptions {
  pipelines?: Pipeline[]
  stages?: PipelineStage[]
  deals?: Deal[]
  createError?: { message: string } | null
  moveError?: { message: string } | null
}

function setup(options: SetupOptions = {}) {
  const state = {
    pipelines: options.pipelines ?? [pipeline()],
    stages: options.stages ?? [stage(), stage({ id: 's2', name: 'Won', position: 1 })],
    deals: options.deals ?? [deal()],
    createError: options.createError ?? null,
    moveError: options.moveError ?? null,
    created: [] as Array<{ table: string; row: Record<string, unknown> }>,
  }
  const supabase = createSupabaseMock({
    resolve: (call: QueryCall) => {
      if (call.table === 'pipelines') {
        if (hasOp(call, 'insert')) {
          if (state.createError) return { data: null, error: state.createError }
          const insertOp = findOp(call, 'insert')!
          const row = insertOp.args[0] as Record<string, unknown>
          const created = { id: 'p-new', created_at: '2027-01-02T10:00:00.000Z', ...row } as Pipeline
          state.created.push({ table: 'pipelines', row })
          state.pipelines = [...state.pipelines, created]
          return { data: created, error: null }
        }
        return { data: state.pipelines, error: null }
      }
      if (call.table === 'pipeline_stages') {
        if (hasOp(call, 'insert')) {
          const insertOp = findOp(call, 'insert')!
          state.created.push({ table: 'pipeline_stages', row: insertOp.args[0] as Record<string, unknown> })
          return { data: null, error: null }
        }
        const eq = findOp(call, 'eq')
        const pipelineId = eq?.args[1]
        return {
          data: state.stages.filter((s) => !pipelineId || s.pipeline_id === pipelineId),
          error: null,
        }
      }
      if (call.table === 'deals') {
        if (hasOp(call, 'update')) {
          const updateOp = findOp(call, 'update')!
          const patch = updateOp.args[0] as Partial<Deal>
          if (state.moveError) return { data: null, error: state.moveError }
          const id = findOp(call, 'eq')?.args[1]
          state.deals = state.deals.map((d) => (d.id === id ? { ...d, ...patch } : d))
          return { data: null, error: null }
        }
        const eq = findOp(call, 'eq')
        const pipelineId = eq?.args[1]
        return {
          data: state.deals.filter((d) => !pipelineId || d.pipeline_id === pipelineId),
          error: null,
        }
      }
      return undefined
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)
  return { supabase, state }
}

beforeEach(() => {
  mocks.createClient.mockReset()
  mocks.toastSuccess.mockReset()
  mocks.toastError.mockReset()
  mocks.auth.accountId = 'acct-1'
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('PipelinesPage', () => {
  it('loads pipelines, stages and deals into the board and analytics', async () => {
    setup()
    renderWithIntl(<PipelinesPage />)

    expect(await screen.findByText(/pipeline-board stages:2 deals:1/)).toBeTruthy()
    expect(screen.getByText(/pipeline-analytics stages:2 deals:1/)).toBeTruthy()
    expect(screen.getByText('Sales Pipeline')).toBeTruthy()
    expect(screen.getByText(/pipeline-settings open:false pipeline:Sales Pipeline/)).toBeTruthy()
    expect(screen.getByText(/deal-form open:false deal:new/)).toBeTruthy()
  })

  it('seeds a default pipeline and five stages when the account has none', async () => {
    const { state } = setup({ pipelines: [], stages: [], deals: [] })
    renderWithIntl(<PipelinesPage />)

    expect(await screen.findByText(/pipeline-board stages:0 deals:0/)).toBeTruthy()
    expect(screen.getByText('Sales Pipeline')).toBeTruthy()
    const pipelineInsert = state.created.find((c) => c.table === 'pipelines')
    expect(pipelineInsert?.row).toMatchObject({
      user_id: 'user-1',
      account_id: 'acct-1',
      name: 'Sales Pipeline',
    })
    const stageInsert = state.created.find((c) => c.table === 'pipeline_stages')
    expect(stageInsert?.row).toHaveLength(5)
    expect((stageInsert?.row as unknown as Array<Record<string, unknown>>)[0]).toMatchObject({
      pipeline_id: 'p-new',
      name: 'New Lead',
      position: 0,
    })
  })

  it('shows the empty state when there is no pipeline and no account to seed into', async () => {
    mocks.auth.accountId = null
    setup({ pipelines: [], stages: [], deals: [] })
    renderWithIntl(<PipelinesPage />)

    expect(await screen.findByText('No pipelines yet')).toBeTruthy()
    expect(screen.getByText('Create a pipeline to start tracking deals')).toBeTruthy()
  })

  it('opens the deal form for add and edit, and moves deals with rollback on failure', async () => {
    const { state } = setup()
    renderWithIntl(<PipelinesPage />)

    await screen.findByText(/pipeline-board/)
    fireEvent.click(screen.getByRole('button', { name: 'mock-add-deal' }))
    expect(await screen.findByText(/deal-form open:true deal:new stage:s1 pipeline:p1/)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'mock-edit-deal' }))
    expect(await screen.findByText(/deal-form open:true deal:d1 stage:s1 pipeline:p1/)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'mock-move-deal' }))
    await waitFor(() => expect(state.deals[0].stage_id).toBe('s2'))
    expect(mocks.toastError).not.toHaveBeenCalled()

    state.moveError = { message: 'nope' }
    fireEvent.click(screen.getByRole('button', { name: 'mock-move-deal' }))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('Failed to move deal'))
  })

  it('creates a pipeline with default stages and selects it', async () => {
    const { state } = setup()
    renderWithIntl(<PipelinesPage />)

    await screen.findByText(/pipeline-board/)
    fireEvent.click(screen.getAllByRole('button', { name: /Add Pipeline/ })[0])
    expect(await screen.findByText('New Pipeline')).toBeTruthy()
    const createButton = screen.getByRole('button', { name: 'Create Pipeline' })
    expect((createButton as HTMLButtonElement).disabled).toBe(true)

    fireEvent.change(screen.getByPlaceholderText('e.g., Enterprise Sales'), {
      target: { value: 'Enterprise Sales' },
    })
    fireEvent.click(createButton)

    await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith('Pipeline created'))
    expect(state.created.filter((c) => c.table === 'pipelines').map((c) => c.row.name)).toEqual([
      'Enterprise Sales',
    ])
    const stageInserts = state.created.filter((c) => c.table === 'pipeline_stages')
    expect(stageInserts).toHaveLength(1)
    expect(await screen.findByText('Enterprise Sales')).toBeTruthy()
  })

  it('reports pipeline creation failures', async () => {
    setup({ createError: { message: 'denied' } })
    renderWithIntl(<PipelinesPage />)

    await screen.findByText(/pipeline-board/)
    fireEvent.click(screen.getAllByRole('button', { name: /Add Pipeline/ })[0])
    fireEvent.change(await screen.findByPlaceholderText('e.g., Enterprise Sales'), {
      target: { value: 'Broken' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Create Pipeline' }))
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Failed to create pipeline'),
    )
  })

  it('switches pipelines from the selector and reloads stages and deals', async () => {
    const second = pipeline({ id: 'p2', name: 'Support Pipeline' })
    const { state } = setup({
      pipelines: [pipeline(), second],
      stages: [
        stage(),
        stage({ id: 's2', name: 'Won', position: 1 }),
        stage({ id: 's3', pipeline_id: 'p2', name: 'Triage' }),
      ],
      deals: [deal(), deal({ id: 'd2', pipeline_id: 'p2', title: 'Ticket' })],
    })
    renderWithIntl(<PipelinesPage />)

    expect(await screen.findByText(/pipeline-board stages:2 deals:1/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Sales Pipeline/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /Support Pipeline/ }))

    await waitFor(() =>
      expect(screen.getByText(/pipeline-board stages:1 deals:1/)).toBeTruthy(),
    )
    expect(screen.getAllByText('Support Pipeline').length).toBeGreaterThanOrEqual(1)
    expect(state.deals).toHaveLength(2)
  })
})
