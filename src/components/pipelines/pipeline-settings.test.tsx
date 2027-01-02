// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, renderWithIntl, screen, within } from '@/test/dom'
import { createSupabaseMock } from '@/test/supabase-mock'
import type { Pipeline, PipelineStage } from '@/types'
import { PipelineSettings } from './pipeline-settings'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

const pipeline: Pipeline = {
  id: 'p1',
  user_id: 'user-1',
  name: 'Sales',
  created_at: '2027-01-01T10:00:00.000Z',
}

const stages: PipelineStage[] = [
  {
    id: 's1',
    pipeline_id: 'p1',
    name: 'New',
    position: 0,
    color: '#3b82f6',
    created_at: '2027-01-01T10:00:00.000Z',
  },
  {
    id: 's2',
    pipeline_id: 'p1',
    name: 'Won',
    position: 1,
    color: '#22c55e',
    created_at: '2027-01-01T10:00:00.000Z',
  },
]

function setup() {
  const supabase = createSupabaseMock({
    resolve: () => ({ data: [], error: null }),
  })
  mocks.createClient.mockReturnValue(supabase.client)
  return supabase
}

function renderSettings() {
  return renderWithIntl(
    <PipelineSettings
      open
      onOpenChange={vi.fn()}
      pipeline={pipeline}
      stages={stages}
      onPipelinesChanged={vi.fn()}
      onStagesChanged={vi.fn()}
      onCreateNewPipeline={vi.fn()}
    />,
  )
}

beforeEach(() => {
  mocks.createClient.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('PipelineSettings', () => {
  it('exposes accessible names for pipeline, stage and color controls', async () => {
    setup()
    renderSettings()

    expect(await screen.findByText('Manage Pipeline')).toBeTruthy()
    expect(screen.getByLabelText('Pipeline Name')).toBe(
      screen.getByDisplayValue('Sales'),
    )
    expect(screen.getByLabelText('New stage name')).toBeTruthy()
    expect(screen.getAllByLabelText('Stage name')).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: 'Remove stage' })).toHaveLength(2)
  })

  it('toggles the color picker with aria-expanded and closes it on Escape', async () => {
    setup()
    renderSettings()
    await screen.findByText('Manage Pipeline')

    const triggers = screen.getAllByRole('button', { name: 'Change color' })
    expect(triggers).toHaveLength(2)
    const trigger = triggers[0]
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(trigger.getAttribute('aria-haspopup')).toBe('true')

    const swatch = trigger.parentElement!
    expect(within(swatch).queryByRole('button', { name: 'Pick color #3b82f6' })).toBeNull()

    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(within(swatch).getByRole('button', { name: 'Pick color #3b82f6' })).toBeTruthy()
    expect(within(swatch).getByRole('button', { name: 'Pick color #22c55e' })).toBeTruthy()

    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(within(swatch).queryByRole('button', { name: 'Pick color #3b82f6' })).toBeNull()
  })
})
