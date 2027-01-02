import { describe, expect, it } from 'vitest'

import { parseFailedEntries } from './event-forwarder'

describe('parseFailedEntries', () => {
  it('returns numeric failed indexes sorted with the default error', () => {
    expect(parseFailedEntries({ failed: [2, 0] }, 3)).toEqual([
      { index: 0, error: 'Event processing failed' },
      { index: 2, error: 'Event processing failed' },
    ])
  })

  it('accepts object entries with messages and ignores out-of-range indexes', () => {
    expect(
      parseFailedEntries(
        {
          failed: [
            { index: 1, error: 'bad payload' },
            { index: 5, error: 'out of range' },
            { index: -1 },
            { index: 'x' },
          ],
        },
        3
      )
    ).toEqual([{ index: 1, error: 'bad payload' }])
  })

  it('returns an empty list for malformed bodies', () => {
    expect(parseFailedEntries(null, 2)).toEqual([])
    expect(parseFailedEntries('nope', 2)).toEqual([])
    expect(parseFailedEntries({ failed: 'nope' }, 2)).toEqual([])
    expect(parseFailedEntries({}, 2)).toEqual([])
  })
})
