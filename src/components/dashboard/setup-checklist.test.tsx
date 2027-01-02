// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'

import { renderWithIntl, screen } from '@/test/dom'
import type { OverviewSetup } from '@/lib/dashboard/overview'
import { SetupChecklist } from './setup-checklist'

function setup(overrides: Partial<OverviewSetup> = {}): OverviewSetup {
  return {
    whatsappConnected: false,
    hasContacts: false,
    hasApprovedTemplate: false,
    memberCount: 1,
    hasConversations: false,
    ...overrides,
  }
}

describe('SetupChecklist', () => {
  it('lists all four onboarding steps with actions and a preview card', () => {
    renderWithIntl(<SetupChecklist setup={setup()} />)

    expect(screen.getByText('Get set up')).toBeTruthy()
    expect(screen.getByText('0 of 4 done')).toBeTruthy()
    expect(
      screen.getByRole('progressbar').getAttribute('aria-valuenow')
    ).toBe('0')

    expect(screen.getByText('Connect your WhatsApp number')).toBeTruthy()
    expect(screen.getByText('Add your contacts')).toBeTruthy()
    expect(screen.getByText('Get a message template approved')).toBeTruthy()
    expect(screen.getByText('Invite a teammate')).toBeTruthy()

    expect(screen.getByRole('link', { name: 'Connect' }).getAttribute('href')).toBe(
      '/settings?tab=whatsapp'
    )
    expect(screen.getByRole('link', { name: 'Add contacts' }).getAttribute('href')).toBe(
      '/contacts'
    )
    expect(screen.getByRole('link', { name: 'Create template' }).getAttribute('href')).toBe(
      '/settings?tab=templates'
    )
    expect(screen.getByRole('link', { name: 'Invite' }).getAttribute('href')).toBe(
      '/settings?tab=members'
    )
    expect(screen.getByText('Your numbers will show up here')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Open inbox' }).getAttribute('href')).toBe('/inbox')
  })

  it('marks completed steps, hides their actions and counts progress', () => {
    renderWithIntl(
      <SetupChecklist
        setup={setup({ whatsappConnected: true, hasContacts: true, memberCount: 2 })}
      />
    )

    expect(screen.getByText('3 of 4 done')).toBeTruthy()
    expect(
      screen.getByRole('progressbar').getAttribute('aria-valuenow')
    ).toBe('3')
    expect(screen.getAllByText('(done)')).toHaveLength(3)
    expect(screen.getByText('(to do)')).toBeTruthy()
    expect(screen.queryByRole('link', { name: 'Connect' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Add contacts' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Invite' })).toBeNull()
    // The remaining step still offers its action.
    expect(screen.getByRole('link', { name: 'Create template' })).toBeTruthy()
  })

  it('shows full progress and no step actions once everything is done', () => {
    renderWithIntl(
      <SetupChecklist
        setup={setup({
          whatsappConnected: true,
          hasContacts: true,
          hasApprovedTemplate: true,
          memberCount: 3,
        })}
      />
    )

    expect(screen.getByText('4 of 4 done')).toBeTruthy()
    expect(
      screen.getByRole('progressbar').getAttribute('aria-valuenow')
    ).toBe('4')
    expect(screen.getAllByText('(done)')).toHaveLength(4)
    expect(screen.queryByRole('link', { name: 'Connect' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Create template' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Open inbox' })).toBeTruthy()
  })
})
