// @vitest-environment jsdom
import { useState } from 'react'
import { describe, expect, it } from 'vitest'

import { fireEvent, renderWithIntl, screen } from '@/test/dom'
import type { InteractiveMessagePayload } from '@/lib/whatsapp/interactive'
import {
  InteractiveBuilder,
  blankButtonsPayload,
  blankListPayload,
} from './interactive-builder'

function Harness({
  initial,
  showPreview = true,
}: {
  initial: InteractiveMessagePayload
  showPreview?: boolean
}) {
  const [value, setValue] = useState(initial)
  return (
    <>
      <InteractiveBuilder value={value} onChange={setValue} showPreview={showPreview} />
      <pre data-testid="value">{JSON.stringify(value)}</pre>
    </>
  )
}

function currentValue(): InteractiveMessagePayload {
  return JSON.parse(screen.getByTestId('value').textContent ?? '{}')
}

function bodyField(): HTMLTextAreaElement {
  return screen.getByPlaceholderText(
    'What the customer reads above the options',
  ) as HTMLTextAreaElement
}

describe('InteractiveBuilder', () => {
  it('validates buttons payloads and updates body and button labels', () => {
    renderWithIntl(<Harness initial={blankButtonsPayload()} />)

    expect(screen.getByText('Interactive message body text is required.')).toBeTruthy()
    expect(screen.getByText('Buttons (1/3)')).toBeTruthy()
    expect(screen.getByText('0/20')).toBeTruthy()

    fireEvent.change(bodyField(), { target: { value: 'Pick one' } })
    expect(screen.getByText('Every button needs a label.')).toBeTruthy()
    expect(currentValue()).toEqual({
      kind: 'buttons',
      body: 'Pick one',
      buttons: [{ id: 'btn_1', title: '' }],
    })

    fireEvent.change(screen.getByPlaceholderText('Button label'), {
      target: { value: 'Yes' },
    })
    expect(screen.queryByText(/Interactive message body text is required|Every button needs a label/)).toBeNull()
    expect(currentValue().body).toBe('Pick one')
    expect(screen.getByText('3/20')).toBeTruthy()
  })

  it('adds and removes reply buttons without colliding ids', () => {
    renderWithIntl(<Harness initial={blankButtonsPayload()} />)

    fireEvent.click(screen.getByRole('button', { name: /Add button/ }))
    fireEvent.click(screen.getByRole('button', { name: /Add button/ }))
    expect(currentValue()).toMatchObject({
      kind: 'buttons',
      buttons: [
        { id: 'btn_1' },
        { id: 'btn_2' },
        { id: 'btn_3' },
      ],
    })
    expect(screen.getByText('Buttons (3/3)')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Add button/ })).toBeNull()

    const removeButtons = screen
      .getAllByRole('button')
      .filter((btn) => btn.className.includes('text-red-400'))
    expect(removeButtons).toHaveLength(3)
    fireEvent.click(removeButtons[1])
    expect((currentValue() as { buttons: { id: string }[] }).buttons.map((b) => b.id)).toEqual([
      'btn_1',
      'btn_3',
    ])

    fireEvent.click(screen.getByRole('button', { name: /Add button/ }))
    expect((currentValue() as { buttons: { id: string }[] }).buttons.map((b) => b.id)).toEqual([
      'btn_1',
      'btn_3',
      'btn_4',
    ])
  })

  it('reveals editable reply ids in advanced mode and slugifies them', () => {
    renderWithIntl(<Harness initial={blankButtonsPayload()} />)

    expect(screen.queryByPlaceholderText('id')).toBeNull()
    fireEvent.click(screen.getByLabelText('Show reply IDs (advanced)'))

    const idInput = screen.getByPlaceholderText('id') as HTMLInputElement
    expect(idInput.value).toBe('btn_1')
    fireEvent.change(idInput, { target: { value: 'Yes Please!' } })
    expect((currentValue() as { buttons: { id: string }[] }).buttons[0].id).toBe(
      'yes_please',
    )

    fireEvent.change(idInput, { target: { value: '!!!' } })
    expect((currentValue() as { buttons: { id: string }[] }).buttons[0].id).toBe('btn_1')
  })

  it('switches to a list payload while keeping shared fields', () => {
    renderWithIntl(<Harness initial={blankButtonsPayload()} />)

    fireEvent.change(bodyField(), { target: { value: 'Choose a topic' } })
    fireEvent.change(screen.getAllByRole('textbox')[1], {
      target: { value: 'Header' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'List' }))

    expect(currentValue()).toMatchObject({
      kind: 'list',
      body: 'Choose a topic',
      header: 'Header',
      button_label: 'Menu',
      sections: [{ title: '', rows: [{ id: 'row_1', title: '' }] }],
    })
    expect(screen.getByText('List button label')).toBeTruthy()
    expect(screen.getByText('Rows (1/10)')).toBeTruthy()
    expect(screen.getByText('Every list row needs a title.')).toBeTruthy()
  })

  it('edits list sections and rows and validates row titles', () => {
    renderWithIntl(<Harness initial={blankListPayload()} />)

    fireEvent.change(bodyField(), { target: { value: 'Pick a topic' } })
    expect(screen.getByText('Every list row needs a title.')).toBeTruthy()

    const listButtonInput = screen.getByDisplayValue('Menu')
    fireEvent.change(listButtonInput, { target: { value: 'Options' } })
    fireEvent.change(screen.getByPlaceholderText('Row title'), {
      target: { value: 'Support' },
    })
    fireEvent.change(screen.getByPlaceholderText('Description (optional)'), {
      target: { value: 'Talk to a human' },
    })
    fireEvent.change(screen.getByPlaceholderText('Section title (optional)'), {
      target: { value: 'Help' },
    })
    expect(screen.queryByText(/needs a title|needs a button label/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Add row/ }))
    expect(screen.getByText('Rows (2/10)')).toBeTruthy()
    const rowTitles = screen.getAllByPlaceholderText('Row title') as HTMLInputElement[]
    expect(rowTitles).toHaveLength(2)
    expect(currentValue()).toMatchObject({
      kind: 'list',
      button_label: 'Options',
      sections: [
        {
          title: 'Help',
          rows: [
            { id: 'row_1', title: 'Support', description: 'Talk to a human' },
            { id: 'row_2', title: '' },
          ],
        },
      ],
    })

    const trashButtons = screen
      .getAllByRole('button')
      .filter((btn) => btn.className.includes('text-red-400'))
    fireEvent.click(trashButtons[1])
    expect(screen.getByText('Rows (1/10)')).toBeTruthy()
    expect(
      currentValue().kind === 'list' &&
        (currentValue() as { sections: { rows: unknown[] }[] }).sections[0].rows,
    ).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: /Add section/ }))
    expect(
      currentValue().kind === 'list' &&
        (currentValue() as { sections: unknown[] }).sections,
    ).toHaveLength(2)
    const sectionTitles = screen.getAllByPlaceholderText('Section title (optional)')
    const sectionRemove = sectionTitles[1]
      .closest('div')!
      .querySelector('button')!
    fireEvent.click(sectionRemove)
    expect(
      currentValue().kind === 'list' &&
        (currentValue() as { sections: unknown[] }).sections,
    ).toHaveLength(1)
  })

  it('hides the preview when showPreview is false', () => {
    renderWithIntl(<Harness initial={blankButtonsPayload()} showPreview={false} />)
    expect(screen.queryByText('Preview')).toBeNull()

    const first = renderWithIntl(<Harness initial={blankButtonsPayload()} />)
    expect(screen.getAllByText('Preview').length).toBeGreaterThanOrEqual(1)
    first.unmount()
  })

  it('shows the live preview text for body, header, footer and buttons', () => {
    renderWithIntl(
      <Harness
        initial={{
          kind: 'buttons',
          body: 'Hello there',
          header: 'Greeting',
          footer: 'Tap a button',
          buttons: [{ id: 'btn_1', title: 'Start' }],
        }}
      />,
    )

    expect(screen.getByText('Preview')).toBeTruthy()
    expect(screen.getAllByText('Hello there').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('Greeting').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('Tap a button').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('Start').length).toBeGreaterThanOrEqual(1)
  })

  it('exposes accessible names and pressed state for builder controls', () => {
    renderWithIntl(<Harness initial={blankButtonsPayload()} />)

    const replyKind = screen.getByRole('button', { name: 'Reply buttons' })
    const listKind = screen.getByRole('button', { name: 'List' })
    expect(replyKind.getAttribute('aria-pressed')).toBe('true')
    expect(listKind.getAttribute('aria-pressed')).toBe('false')

    // Field labels are tied to their controls.
    expect(screen.getByLabelText('Body')).toBe(bodyField())
    expect(screen.getByLabelText('Header (optional)')).toBeTruthy()
    expect(screen.getByLabelText('Footer (optional)')).toBeTruthy()
    expect(screen.getByLabelText('Button 1 label')).toBe(
      screen.getByPlaceholderText('Button label'),
    )
    expect(screen.queryByRole('button', { name: 'Remove button' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Add button/ }))
    expect(screen.getAllByRole('button', { name: 'Remove button' })).toHaveLength(2)

    fireEvent.click(listKind)
    expect(
      screen.getByRole('button', { name: 'List' }).getAttribute('aria-pressed'),
    ).toBe('true')
    expect(
      screen.getByRole('button', { name: 'Reply buttons' }).getAttribute('aria-pressed'),
    ).toBe('false')
    expect(screen.getByLabelText('List button label')).toBeTruthy()
    expect(screen.getByLabelText('Section 1 title')).toBeTruthy()
    expect(screen.getByLabelText('Row 1 title')).toBeTruthy()
    expect(screen.getByLabelText('Row 1 description')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Remove row' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove section' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Add row/ }))
    expect(screen.getAllByRole('button', { name: 'Remove row' })).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: /Add section/ }))
    expect(screen.getAllByRole('button', { name: 'Remove section' })).toHaveLength(2)
  })
})
