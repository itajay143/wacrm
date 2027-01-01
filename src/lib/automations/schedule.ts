interface CronField {
  values: Set<number>
  restricted: boolean
}

function parseCronField(
  raw: string,
  min: number,
  max: number,
  wrap?: { from: number; to: number },
): CronField | null {
  const field = raw.trim()
  if (!field) return null
  const values = new Set<number>()
  const restricted = field !== '*'
  for (const part of field.split(',')) {
    if (!part) return null
    const [rangePart, stepPart, extra] = part.split('/')
    if (extra !== undefined) return null
    let step = 1
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) return null
      step = Number(stepPart)
      if (step < 1) return null
    }
    let start: number
    let end: number
    if (rangePart === '*') {
      start = min
      end = max
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-')
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) {
        return null
      }
      start = Number(bounds[0])
      end = Number(bounds[1])
    } else {
      if (!/^\d+$/.test(rangePart)) return null
      start = Number(rangePart)
      end = stepPart !== undefined ? max : start
    }
    if (start < min || end > max || start > end) return null
    for (let v = start; v <= end; v += step) {
      values.add(wrap && v === wrap.from ? wrap.to : v)
    }
  }
  if (values.size === 0) return null
  return { values, restricted }
}

function matchesClock(schedule: string, now: Date): boolean {
  const match = /^(\d{1,2}):(\d{2})$/.exec(schedule)
  if (!match) return false
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour > 23 || minute > 59) return false
  return now.getUTCHours() === hour && now.getUTCMinutes() === minute
}

/**
 * Whether a `time_based` automation's `trigger_config.schedule` is due at
 * `now` (UTC). Accepts either `HH:mm` or a standard five-field cron
 * expression (`minute hour day-of-month month day-of-week`, 0 and 7 both
 * Sunday). Anything malformed is treated as never due.
 */
export function isScheduleDue(
  schedule: unknown,
  now: Date = new Date(),
): boolean {
  if (typeof schedule !== 'string') return false
  const value = schedule.trim()
  if (!value) return false
  if (!value.includes(' ')) return matchesClock(value, now)

  const fields = value.split(/\s+/)
  if (fields.length !== 5) return false
  const [minute, hour, dom, month, dow] = fields
  const minuteField = parseCronField(minute, 0, 59)
  const hourField = parseCronField(hour, 0, 23)
  const domField = parseCronField(dom, 1, 31)
  const monthField = parseCronField(month, 1, 12)
  const dowField = parseCronField(dow, 0, 7, { from: 7, to: 0 })
  if (
    !minuteField ||
    !hourField ||
    !domField ||
    !monthField ||
    !dowField
  ) {
    return false
  }

  if (!minuteField.values.has(now.getUTCMinutes())) return false
  if (!hourField.values.has(now.getUTCHours())) return false
  if (!monthField.values.has(now.getUTCMonth() + 1)) return false

  const domMatch = domField.values.has(now.getUTCDate())
  const dowMatch = dowField.values.has(now.getUTCDay())
  if (domField.restricted && dowField.restricted) return domMatch || dowMatch
  return domMatch && dowMatch
}
