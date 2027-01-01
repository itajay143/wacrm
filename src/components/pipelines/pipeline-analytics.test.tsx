// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { renderWithIntl, screen } from '@/test/dom'
import type { Deal, PipelineStage } from '@/types'
import { PipelineAnalytics } from './pipeline-analytics'

const mocks = vi.hoisted(() => ({
  defaultCurrency: 'USD',
}))

vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ defaultCurrency: mocks.defaultCurrency }),
}))

const stages: PipelineStage[] = [
  { id: 's2', pipeline_id: 'p1', name: 'Won', color: '#22c55e', position: 2 },
  { id: 's1', pipeline_id: 'p1', name: 'Open', color: '#3b82f6', position: 1 },
] as PipelineStage[]

function deal(overrides: Partial<Deal> = {}): Deal {
  return {
    id: 'd1',
    title: 'Deal',
    value: 1000,
    currency: 'USD',
    status: 'open',
    stage_id: 's1',
    pipeline_id: 'p1',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  } as Deal
}

beforeEach(() => {
  mocks.defaultCurrency = 'USD'
})

describe('PipelineAnalytics', () => {
  it('computes totals, weighted value and this-month won/lost counts', () => {
    const now = new Date()
    const old = new Date(now.getTime() - 60 * 86400_000).toISOString()
    const deals: Deal[] = [
      deal({ id: 'd1', value: 1000, status: 'open', stage_id: 's1' }),
      deal({
        id: 'd2',
        value: 500,
        status: 'won',
        stage_id: 's2',
        closed_at: now.toISOString(),
      }),
      deal({
        id: 'd3',
        value: 400,
        status: 'won',
        stage_id: 's2',
        closed_at: old,
      }),
      deal({
        id: 'd4',
        value: 300,
        status: 'lost',
        stage_id: 's2',
        closed_at: now.toISOString(),
      }),
    ]
    renderWithIntl(<PipelineAnalytics stages={stages} deals={deals} />)

    expect(screen.getByText('Total Deals')).toBeTruthy()
    expect(screen.getByText('Pipeline Value')).toBeTruthy()
    expect(screen.getByText('Avg Deal Size')).toBeTruthy()
    expect(screen.getByText('Weighted Value')).toBeTruthy()
    expect(screen.getByText('Won This Month')).toBeTruthy()
    expect(screen.getByText('Lost This Month')).toBeTruthy()

    expect(screen.getByText('3')).toBeTruthy()
    expect(screen.getByText('$1,900')).toBeTruthy()
    expect(screen.getByText('$633')).toBeTruthy()
    expect(screen.getByText('$100')).toBeTruthy()
    expect(screen.getAllByText('1')).toHaveLength(2)
    expect(
      screen.getByRole('button', { name: 'How Total Deals is calculated' }),
    ).toBeTruthy()
  })

  it('weights a single-stage pipeline at 100% and excludes lost deals', () => {
    const old = new Date(Date.now() - 60 * 86400_000).toISOString()
    renderWithIntl(
      <PipelineAnalytics
        stages={[stages[1]]}
        deals={[
          deal({ id: 'd1', value: 1000, status: 'open', stage_id: 's2' }),
          deal({ id: 'd2', value: 500, status: 'lost', stage_id: 's2', closed_at: old }),
        ]}
      />,
    )

    expect(screen.getByText('1')).toBeTruthy()
    expect(screen.getAllByText('$1,000')).toHaveLength(2)
  })

  it('renders zeros for an empty pipeline', () => {
    renderWithIntl(<PipelineAnalytics stages={stages} deals={[]} />)

    expect(screen.getAllByText('0')).toHaveLength(3)
    expect(screen.getAllByText('$0')).toHaveLength(3)
  })

  it('uses the account default currency for money metrics', () => {
    mocks.defaultCurrency = 'EUR'
    renderWithIntl(
      <PipelineAnalytics
        stages={[stages[1]]}
        deals={[deal({ id: 'd1', value: 1200, currency: 'USD' })]}
      />,
    )

    expect(screen.getAllByText(/€1,200/).length).toBeGreaterThanOrEqual(1)
  })
})
