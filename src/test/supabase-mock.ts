import { vi } from 'vitest'

export interface QueryResult {
  data?: unknown
  error?: unknown
  count?: number | null
}

export interface QueryOp {
  method: string
  args: unknown[]
}

export interface QueryCall {
  table: string
  ops: QueryOp[]
}

export interface RpcCall {
  fn: string
  args?: Record<string, unknown>
}

export interface SupabaseMockOptions {
  /** Resolve a query result from the table and recorded chain calls. */
  resolve?: (call: QueryCall) => QueryResult | undefined
  /** Fallback when `resolve` returns undefined. */
  defaultResult?: QueryResult
  /** Resolve an rpc() call. Defaults to `{ data: null, error: null }`. */
  rpc?: (call: RpcCall) => QueryResult | Promise<QueryResult>
  /** User returned by auth.getUser()/getSession(). */
  user?: { id: string } | null
  /** Session returned by auth.getSession(). */
  session?: { user: { id: string } } | null
}

const CHAIN_METHODS = [
  'select',
  'insert',
  'update',
  'upsert',
  'delete',
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'is',
  'ilike',
  'like',
  'or',
  'order',
  'limit',
  'range',
  'match',
  'filter',
  'single',
  'maybeSingle',
  'returns',
]

export function createSupabaseMock(options: SupabaseMockOptions = {}) {
  const calls: QueryCall[] = []
  const rpcCalls: RpcCall[] = []

  const rpc = vi.fn(async (fn: string, args?: Record<string, unknown>) => {
    const call: RpcCall = { fn, args }
    rpcCalls.push(call)
    if (!options.rpc) return { data: null, error: null }
    return options.rpc(call)
  })

  const from = vi.fn((table: string) => {
    const call: QueryCall = { table, ops: [] }
    calls.push(call)
    const builder: Record<string, unknown> = {}
    for (const method of CHAIN_METHODS) {
      builder[method] = (...args: unknown[]) => {
        call.ops.push({ method, args })
        return builder
      }
    }
    builder.then = (
      onFulfilled: (value: QueryResult) => unknown,
      onRejected?: (reason: unknown) => unknown,
    ) => {
      const resolved = options.resolve?.(call)
      const result =
        resolved !== undefined
          ? resolved
          : (options.defaultResult ?? { data: null, error: null })
      return Promise.resolve(result).then(onFulfilled, onRejected)
    }
    return builder
  })

  const channelHandlers: {
    event: string
    filter: unknown
    callback: (payload: unknown) => void
  }[] = []
  const channel = {
    on: vi.fn((event: string, filter: unknown, callback: (payload: unknown) => void) => {
      channelHandlers.push({ event, filter, callback })
      return channel
    }),
    subscribe: vi.fn(() => channel),
    unsubscribe: vi.fn(() => channel),
  }

  const client = {
    from,
    rpc,
    auth: {
      getUser: vi.fn(async () => ({
        data: { user: options.user === undefined ? { id: 'user-1' } : options.user },
        error: null,
      })),
      getSession: vi.fn(async () => {
        const session =
          options.session !== undefined
            ? options.session
            : options.user === null
              ? null
              : { user: options.user ?? { id: 'user-1' } }
        return { data: { session }, error: null }
      }),
    },
    channel: vi.fn(() => channel),
    removeChannel: vi.fn(),
    storage: {
      from: vi.fn(() => ({
        upload: vi.fn(async () => ({ error: null })),
        remove: vi.fn(async () => ({ error: null })),
        getPublicUrl: vi.fn(() => ({ data: { publicUrl: 'https://example.test/file' } })),
      })),
    },
  }

  return { client, from, calls, channel, channelHandlers, rpc, rpcCalls }
}

export function findOp(call: QueryCall, method: string): QueryOp | undefined {
  return [...call.ops].reverse().find((op) => op.method === method)
}

export function hasOp(call: QueryCall, method: string, ...args: unknown[]): boolean {
  return call.ops.some(
    (op) =>
      op.method === method &&
      (args.length === 0 || args.every((arg, index) => op.args[index] === arg)),
  )
}
