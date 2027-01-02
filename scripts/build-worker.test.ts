import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { build } from 'esbuild'
import { WORKER_BUILD_OPTIONS } from './worker-build-options.mjs'

const FORBIDDEN_INPUTS = [
  /^messages\//,
  /^src\/lib\/i18n\/translate\.ts$/,
  /^src\/lib\/whatsapp\/template-validators\.ts$/,
]

let dir = ''
let outfile = ''
let metafile: {
  inputs: Record<string, unknown>
  outputs: Record<string, { bytes: number }>
}

beforeAll(async () => {
  // Build inside dist/ (gitignored) so Node resolves the external
  // node_modules packages from the repository root, as in production.
  mkdirSync(join(process.cwd(), 'dist'), { recursive: true })
  dir = mkdtempSync(join(process.cwd(), 'dist', '.bundle-test-'))
  outfile = join(dir, 'index.mjs')
  const result = await build({
    ...WORKER_BUILD_OPTIONS,
    outfile,
    logLevel: 'silent',
  })
  metafile = result.metafile as unknown as typeof metafile
})

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
})

describe('worker bundle', () => {
  it('does not pull the app message catalogue or next-intl into the worker', () => {
    const inputs = Object.keys(metafile.inputs)
    expect(inputs.filter((input) => FORBIDDEN_INPUTS.some((re) => re.test(input)))).toEqual([])
    const source = readFileSync(outfile, 'utf8')
    expect(source).not.toContain('next-intl')
    expect(source).not.toContain('"LoginPage"')
  })

  it('does not load the whole date-fns barrel at startup', () => {
    // Importing `date-fns` root pulls in every locale and function
    // (~1.1 s and ~300 MB RSS in the worker process). Only the
    // `date-fns/format` subpath belongs in the worker graph.
    const source = readFileSync(outfile, 'utf8')
    expect(source).not.toMatch(/from\s*["']date-fns["']/)
    expect(source).toContain('date-fns/format')
  })

  it('stays within the expected size budget', () => {
    // Budget for the shipped (whitespace + syntax minified) bundle. It
    // sits above the current ~218 KB with enough headroom for normal
    // growth, while still failing if an app-only dependency such as the
    // message catalogue or next-intl is pulled into the worker graph.
    const output = Object.values(metafile.outputs)[0]
    expect(output.bytes).toBeLessThan(250_000)
  })

  it('loads and fails cleanly with a config error when env is missing', () => {
    const result = spawnSync(process.execPath, [outfile], {
      env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test' },
      encoding: 'utf8',
      timeout: 15_000,
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('"msg":"worker failed to start"')
    expect(result.stderr).toContain('NEXT_PUBLIC_SUPABASE_URL')
  })
})
