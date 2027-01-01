import { describe, expect, it } from 'vitest'
import { isScheduleDue } from './schedule'

describe('isScheduleDue', () => {
  it('matches HH:mm schedules at the exact UTC minute', () => {
    const at = new Date('2026-01-05T09:30:00Z')
    expect(isScheduleDue('09:30', at)).toBe(true)
    expect(isScheduleDue('9:30', at)).toBe(true)
    expect(isScheduleDue('09:31', at)).toBe(false)
    expect(isScheduleDue('25:00', at)).toBe(false)
  })

  it('matches five-field cron expressions in UTC', () => {
    // 2026-01-05 is a Monday.
    const monday = new Date('2026-01-05T09:00:00Z')
    expect(isScheduleDue('0 9 * * 1-5', monday)).toBe(true)
    expect(isScheduleDue('0 9 * * 0,6', monday)).toBe(false)
    expect(isScheduleDue('0 9 * * 1', monday)).toBe(true)
    expect(isScheduleDue('1 9 * * 1-5', monday)).toBe(false)
    expect(isScheduleDue('0 10 * * 1-5', monday)).toBe(false)
  })

  it('supports steps, lists and ranges', () => {
    const at = new Date('2026-01-05T09:45:00Z')
    expect(isScheduleDue('*/15 * * * *', at)).toBe(true)
    expect(isScheduleDue('0,15,30,45 * * * *', at)).toBe(true)
    expect(isScheduleDue('40-50 * * * *', at)).toBe(true)
    expect(isScheduleDue('*/10 * * * *', at)).toBe(false)
  })

  it('treats 7 as Sunday', () => {
    // 2026-01-04 is a Sunday.
    const sunday = new Date('2026-01-04T12:00:00Z')
    expect(isScheduleDue('0 12 * * 7', sunday)).toBe(true)
    expect(isScheduleDue('0 12 * * 0', sunday)).toBe(true)
    expect(isScheduleDue('0 12 * * 1', sunday)).toBe(false)
  })

  it('matches the month field', () => {
    const janFirst = new Date('2026-01-01T00:00:00Z')
    const febFirst = new Date('2026-02-01T00:00:00Z')
    expect(isScheduleDue('0 0 1 1 *', janFirst)).toBe(true)
    expect(isScheduleDue('0 0 1 1 *', febFirst)).toBe(false)
  })

  it('uses OR semantics when both day fields are restricted', () => {
    // Monday 2026-01-05 (not the 1st), Tuesday 2026-01-06, Thursday 2026-01-01.
    expect(isScheduleDue('0 0 1 * 1', new Date('2026-01-05T00:00:00Z'))).toBe(true)
    expect(isScheduleDue('0 0 1 * 1', new Date('2026-01-06T00:00:00Z'))).toBe(false)
    expect(isScheduleDue('0 0 1 * 1', new Date('2026-01-01T00:00:00Z'))).toBe(true)
  })

  it('treats malformed schedules as never due', () => {
    const at = new Date('2026-01-05T09:00:00Z')
    for (const bad of [
      '',
      '   ',
      null,
      undefined,
      42,
      'abc',
      '09:00 extra',
      '* * * *',
      '* * * * * *',
      '60 * * * *',
      '* 24 * * *',
      '* * 0 * *',
      '* * * 13 *',
      '* * * * 8',
      '*/0 * * * *',
      '5-1 * * * *',
      '1,,2 * * * *',
      'a * * * *',
    ]) {
      expect(isScheduleDue(bad, at)).toBe(false)
    }
  })
})
