// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'

import { fireEvent, renderWithIntl, screen, waitFor } from '@/test/dom'
import { createSupabaseMock, type QueryCall } from '@/test/supabase-mock'
import type { BuilderNode } from '../shared'
import { NodeConfigForm } from './node-config-form'

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
}))

vi.mock('@/lib/supabase/client', () => ({ createClient: mocks.createClient }))

// Radix Select is awkward to drive in jsdom; swap in a native select so
// the option lists and onValueChange wiring are what gets exercised.
vi.mock('@/components/ui/select', () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value?: string
    onValueChange?: (value: string) => void
    children: ReactNode
  }) => (
    <select
      data-testid="mock-select"
      value={value}
      onChange={(e) => onValueChange?.(e.target.value)}
    >
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  SelectItem: ({
    value,
    children,
  }: {
    value: string
    children: ReactNode
  }) => <option value={value}>{children}</option>,
}))

const PROFILES = [
  { id: 'p-2', user_id: 'user-2', full_name: 'Bea Agent' },
  { id: 'p-1', user_id: 'user-1', full_name: 'Ana Agent' },
]

const TAGS = [
  { id: 'tag-1', name: 'VIP', color: '#ff0000' },
  { id: 'tag-2', name: 'Lead', color: '#00ff00' },
]

function setup() {
  const supabase = createSupabaseMock({
    resolve: (call: QueryCall) => {
      if (call.table === 'profiles') return { data: PROFILES, error: null }
      if (call.table === 'tags') return { data: TAGS, error: null }
      return undefined
    },
  })
  mocks.createClient.mockReturnValue(supabase.client)
  return supabase
}

function node(
  node_type: BuilderNode['node_type'],
  config: Record<string, unknown>
): BuilderNode {
  return { node_key: 'n1', node_type, config }
}

beforeEach(() => {
  mocks.createClient.mockReset()
})

describe('NodeConfigForm — handoff', () => {
  it('loads account teammates and lets the author pick an assignee', async () => {
    const supabase = setup()
    const onUpdateConfig = vi.fn()
    renderWithIntl(
      <NodeConfigForm
        node={node('handoff', { note: 'Escalate' })}
        allNodes={[]}
        showAdvanced={false}
        onUpdateConfig={onUpdateConfig}
      />
    )

    const select = (await screen.findByRole('combobox')) as HTMLSelectElement
    await waitFor(() => {
      const options = Array.from(select.options).map((o) => o.textContent)
      expect(options).toContain('Ana Agent')
      expect(options).toContain('Bea Agent')
    })
    expect(supabase.calls.find((c) => c.table === 'profiles')).toBeTruthy()

    const bea = Array.from(select.options).find(
      (o) => o.textContent === 'Bea Agent'
    )!
    fireEvent.change(select, { target: { value: bea.value } })
    expect(onUpdateConfig).toHaveBeenLastCalledWith({ assign_to: 'user-2' })

    const unassigned = Array.from(select.options).find((o) =>
      o.textContent?.includes('Unassigned queue')
    )!
    fireEvent.change(select, { target: { value: unassigned.value } })
    expect(onUpdateConfig).toHaveBeenLastCalledWith({ assign_to: undefined })
  })
})

describe('NodeConfigForm — tag pickers', () => {
  it('populates the condition tag picker from the account tags table', async () => {
    const supabase = setup()
    const onUpdateConfig = vi.fn()
    renderWithIntl(
      <NodeConfigForm
        node={node('condition', {
          subject: 'tag',
          subject_key: '',
          operator: 'present',
          true_next: '',
          false_next: '',
        })}
        allNodes={[]}
        showAdvanced={false}
        onUpdateConfig={onUpdateConfig}
      />
    )

    await waitFor(() => {
      const options = screen
        .getAllByRole('combobox')
        .flatMap((s) => Array.from((s as HTMLSelectElement).options))
        .map((o) => o.textContent)
      expect(options).toContain('VIP')
      expect(options).toContain('Lead')
    })
    expect(supabase.calls.find((c) => c.table === 'tags')).toBeTruthy()

    const tagSelect = screen
      .getAllByRole('combobox')
      .find((s) =>
        Array.from((s as HTMLSelectElement).options).some(
          (o) => o.textContent === 'VIP'
        )
      ) as HTMLSelectElement
    fireEvent.change(tagSelect, { target: { value: 'tag-1' } })
    expect(onUpdateConfig).toHaveBeenLastCalledWith({ subject_key: 'tag-1' })
  })

  it('populates the set_tag picker from the account tags table', async () => {
    const supabase = setup()
    const onUpdateConfig = vi.fn()
    renderWithIntl(
      <NodeConfigForm
        node={node('set_tag', { mode: 'add', tag_id: '', next_node_key: '' })}
        allNodes={[]}
        showAdvanced={false}
        onUpdateConfig={onUpdateConfig}
      />
    )

    await waitFor(() => {
      const tagSelect = screen
        .getAllByRole('combobox')
        .find((s) =>
          Array.from((s as HTMLSelectElement).options).some(
            (o) => o.textContent === 'Lead'
          )
        ) as HTMLSelectElement | undefined
      expect(tagSelect).toBeTruthy()
    })
    expect(supabase.calls.find((c) => c.table === 'tags')).toBeTruthy()

    const tagSelect = screen
      .getAllByRole('combobox')
      .find((s) =>
        Array.from((s as HTMLSelectElement).options).some(
          (o) => o.textContent === 'Lead'
        )
      ) as HTMLSelectElement
    fireEvent.change(tagSelect, { target: { value: 'tag-2' } })
    expect(onUpdateConfig).toHaveBeenLastCalledWith({ tag_id: 'tag-2' })
  })

describe('NodeConfigForm — accessibility', () => {
  it('associates TextRow labels with their controls', () => {
    renderWithIntl(
      <NodeConfigForm
        node={node('collect_input', { prompt_text: 'Your name?', var_key: 'name' })}
        allNodes={[]}
        showAdvanced={false}
        onUpdateConfig={vi.fn()}
      />
    )

    expect(
      (screen.getByLabelText('Prompt sent to the customer') as HTMLTextAreaElement).value,
    ).toBe('Your name?')
    expect((screen.getByLabelText(/Variable key/) as HTMLInputElement).value).toBe('name')
  })

  it('names repeated option inputs and delete controls', () => {
    renderWithIntl(
      <NodeConfigForm
        node={node('send_buttons', {
          text: 'Pick one',
          buttons: [
            { reply_id: 'yes', title: 'Yes', next_node_key: '' },
            { reply_id: 'no', title: 'No', next_node_key: '' },
          ],
        })}
        allNodes={[]}
        showAdvanced
        onUpdateConfig={vi.fn()}
      />
    )

    expect((screen.getByLabelText('Option 1 reply ID') as HTMLInputElement).value).toBe('yes')
    expect((screen.getByLabelText('Option 2 title') as HTMLInputElement).value).toBe('No')
    expect(screen.getAllByRole('button', { name: 'Remove button' })).toHaveLength(2)
    expect(screen.getByLabelText('Body text')).toBeTruthy()
  })
})
})
