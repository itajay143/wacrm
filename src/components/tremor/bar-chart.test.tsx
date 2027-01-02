// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'

import { fireEvent, renderWithIntl, screen } from '@/test/dom'
import { BarChart } from './bar-chart'

vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>()
  const React = await import('react')
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: React.ReactNode }) =>
      React.cloneElement(
        children as React.ReactElement<{ width?: number; height?: number }>,
        { width: 600, height: 300 },
      ),
  }
})

describe('BarChart legend accessibility', () => {
  it('exposes legend items as keyboard-operable toggle buttons', () => {
    const onValueChange = vi.fn()
    renderWithIntl(
      <BarChart
        data={[{ month: 'Jan', Sales: 10, Refunds: 2 }]}
        index="month"
        categories={['Sales', 'Refunds']}
        colors={['blue', 'emerald']}
        onValueChange={onValueChange}
      />,
    )

    const sales = screen.getByText('Sales').closest('li')!
    expect(sales.getAttribute('role')).toBe('button')
    expect(sales.getAttribute('tabindex')).toBe('0')
    expect(sales.getAttribute('aria-pressed')).toBe('false')

    fireEvent.keyDown(sales, { key: 'Enter' })
    expect(onValueChange).toHaveBeenCalledWith({
      eventType: 'category',
      categoryClicked: 'Sales',
    })
    const pressed = screen.getByText('Sales').closest('li')!
    expect(pressed.getAttribute('aria-pressed')).toBe('true')

    fireEvent.keyDown(pressed, { key: ' ' })
    expect(onValueChange).toHaveBeenLastCalledWith(null)
    expect(screen.getByText('Sales').closest('li')!.getAttribute('aria-pressed')).toBe('false')
  })
})
