// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'

import { fireEvent, renderWithIntl, screen } from '@/test/dom'
import type { Deal, PipelineStage } from '@/types'
import { DealCard } from './deal-card'

function deal(overrides: Partial<Deal> = {}): Deal {
  return {
    id: 'deal-1',
    user_id: 'user-1',
    account_id: 'acct-1',
    pipeline_id: 'p1',
    stage_id: 's1',
    title: 'Renewal',
    value: 1200,
    currency: 'USD',
    status: 'open',
    contact_id: 'c1',
    contact: {
      id: 'c1',
      name: 'Ada Lovelace',
      phone: '+15550001111',
      wa_username: null,
    },
    expected_close_date: '2027-02-15',
    created_at: '2027-01-01T10:00:00.000Z',
    updated_at: '2027-01-01T10:00:00.000Z',
    ...overrides,
  } as unknown as Deal
}

const stage = {
  id: 's1',
  pipeline_id: 'p1',
  name: 'Negotiation',
  color: '#22c55e',
  position: 1,
} as unknown as PipelineStage

describe('DealCard', () => {
  it('renders deal details and opens edit on click', () => {
    const onEdit = vi.fn()
    renderWithIntl(<DealCard deal={deal()} stage={stage} onEdit={onEdit} />)

    expect(screen.getByText('Renewal')).toBeTruthy()
    expect(screen.getByText('Ada Lovelace')).toBeTruthy()
    expect(screen.getByText('$1,200')).toBeTruthy()
    expect(screen.getByText('Feb 15, 2027')).toBeTruthy()
    expect(screen.queryByText('Won')).toBeNull()
    expect(screen.queryByText('Lost')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Renewal/ }))
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 'deal-1' }))
  })

  it('does not trigger edit while acting as a drag overlay', () => {
    const onEdit = vi.fn()
    renderWithIntl(<DealCard deal={deal()} stage={stage} onEdit={onEdit} isOverlay />)

    fireEvent.click(screen.getByRole('button', { name: /Renewal/ }))
    expect(onEdit).not.toHaveBeenCalled()
  })

  it('uses display-safe contact fallbacks for raw LID names and missing contacts', () => {
    const { rerender } = renderWithIntl(
      <DealCard
        deal={deal({
          contact: {
            id: 'c2',
            name: '123456789012345@lid',
            phone: '+15550002222',
            wa_username: null,
          } as Deal['contact'],
        })}
        stage={stage}
        onEdit={vi.fn()}
      />,
    )
    expect(screen.getByText('+15550002222')).toBeTruthy()
    expect(screen.queryByText(/@lid/)).toBeNull()

    rerender(
      <DealCard
        deal={deal({ contact: undefined, contact_id: null })}
        stage={stage}
        onEdit={vi.fn()}
      />,
    )
    expect(screen.getByText('No contact')).toBeTruthy()
  })

  it('shows won/lost badges, assignee initial and default stage accent', () => {
    renderWithIntl(
      <DealCard
        deal={deal({
          status: 'won',
          assignee: { full_name: 'Grace Hopper' },
          expected_close_date: undefined,
        } as Partial<Deal>)}
        stage={null}
        onEdit={vi.fn()}
      />,
    )

    expect(screen.getByText('Won')).toBeTruthy()
    const assignee = screen.getByTitle('Grace Hopper')
    expect(assignee.textContent).toBe('G')
    expect(screen.queryByText('Feb 15, 2027')).toBeNull()
  })

  it('shows the lost badge', () => {
    renderWithIntl(
      <DealCard deal={deal({ status: 'lost' })} stage={stage} onEdit={vi.fn()} />,
    )
    expect(screen.getByText('Lost')).toBeTruthy()
  })
})
