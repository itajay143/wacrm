// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { fireEvent, renderWithIntl, screen } from '@/test/dom'
import SettingsPage from './page'

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  search: '' as string,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace }),
  useSearchParams: () => new URLSearchParams(mocks.search),
}))
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ defaultCurrency: 'USD' }),
}))
vi.mock('@/hooks/use-theme', () => ({
  useTheme: () => ({ mode: 'dark' }),
}))
vi.mock('@/components/settings/settings-overview', () => ({
  SettingsOverview: ({ onSelect }: { onSelect: (section: string) => void }) => (
    <div>
      panel-overview
      <button onClick={() => onSelect('profile')}>mock-select-profile</button>
    </div>
  ),
}))
vi.mock('@/components/settings/profile-form', () => ({
  ProfileForm: () => <div>panel-profile</div>,
}))
vi.mock('@/components/settings/security-panel', () => ({
  SecurityPanel: () => <div>panel-security</div>,
}))
vi.mock('@/components/settings/appearance-panel', () => ({
  AppearancePanel: () => <div>panel-appearance</div>,
}))
vi.mock('@/components/settings/whatsapp-config', () => ({
  WhatsAppConfig: () => <div>panel-whatsapp</div>,
}))
vi.mock('@/components/settings/template-manager', () => ({
  TemplateManager: () => <div>panel-templates</div>,
}))
vi.mock('@/components/settings/quick-replies-manager', () => ({
  QuickRepliesManager: () => <div>panel-quick-replies</div>,
}))
vi.mock('@/components/settings/fields-and-tags-panel', () => ({
  FieldsAndTagsPanel: () => <div>panel-fields</div>,
}))
vi.mock('@/components/settings/deals-settings', () => ({
  DealsSettings: () => <div>panel-deals</div>,
}))
vi.mock('@/components/settings/inbox-settings', () => ({
  InboxSettings: () => <div>panel-inbox</div>,
}))
vi.mock('@/components/settings/members-tab', () => ({
  MembersTab: () => <div>panel-members</div>,
}))
vi.mock('@/components/settings/api-keys-settings', () => ({
  ApiKeysSettings: () => <div>panel-api</div>,
}))

beforeEach(() => {
  mocks.replace.mockReset()
  mocks.search = ''
})

describe('SettingsPage', () => {
  it('renders the Overview landing when no tab is in the URL', async () => {
    renderWithIntl(<SettingsPage />)

    expect(await screen.findByText('panel-overview')).toBeTruthy()
    expect(screen.getByText('Settings')).toBeTruthy()
    expect(
      screen.getByRole('button', { name: /Overview/ }).getAttribute('aria-current')
    ).toBe('page')
    // Rail hints come from the theme and account currency.
    expect(screen.getByText('Dark')).toBeTruthy()
    expect(screen.getByText('USD')).toBeTruthy()
  })

  it('renders the section named by ?tab=', async () => {
    mocks.search = 'tab=whatsapp'
    renderWithIntl(<SettingsPage />)

    expect(await screen.findByText('panel-whatsapp')).toBeTruthy()
    expect(screen.queryByText('panel-overview')).toBeNull()
    expect(
      screen.getByRole('button', { name: /WhatsApp/ }).getAttribute('aria-current')
    ).toBe('page')
  })

  it.each(['tags', 'custom-fields'])(
    'maps the legacy ?tab=%s value onto Fields & tags',
    async (legacy) => {
      mocks.search = `tab=${legacy}`
      renderWithIntl(<SettingsPage />)

      expect(await screen.findByText('panel-fields')).toBeTruthy()
      expect(
        screen.getByRole('button', { name: /Fields & tags/ }).getAttribute('aria-current')
      ).toBe('page')
    }
  )

  it('falls back to Overview for an unknown tab value', async () => {
    mocks.search = 'tab=does-not-exist'
    renderWithIntl(<SettingsPage />)

    expect(await screen.findByText('panel-overview')).toBeTruthy()
  })

  it('navigates between sections through the URL without losing other params', async () => {
    mocks.search = 'tab=overview&ref=email'
    renderWithIntl(<SettingsPage />)

    await screen.findByText('panel-overview')
    fireEvent.click(screen.getByRole('button', { name: /Templates/ }))
    expect(mocks.replace).toHaveBeenCalledWith('/settings?tab=templates&ref=email', {
      scroll: false,
    })

    fireEvent.click(screen.getByRole('button', { name: 'mock-select-profile' }))
    expect(mocks.replace).toHaveBeenCalledWith('/settings?tab=profile&ref=email', {
      scroll: false,
    })
  })
})
