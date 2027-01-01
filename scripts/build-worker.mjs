#!/usr/bin/env node
// Bundles the standalone Baileys worker (worker/index.ts) into
// dist/worker/index.mjs. Node built-ins and npm packages (baileys, pg,
// @supabase/supabase-js, undici, date-fns) stay external and are resolved
// from node_modules at runtime; our own worker + shared lib code is
// bundled.
//
// The worker must stay decoupled from app-only modules: in particular the
// full message catalogue (`messages/*.json`) and `next-intl` belong to the
// Next app, not the worker. Worker errors travel as structured codes and
// the app localizes them (see `src/lib/whatsapp/worker-error-messages.ts`).
// The guard below fails the build if a shared module ever re-introduces
// that coupling.
import { build } from 'esbuild'
import { mkdir } from 'node:fs/promises'

const FORBIDDEN_INPUTS = [
  /^messages\//,
  /^src\/lib\/i18n\/translate\.ts$/,
  /^src\/lib\/whatsapp\/template-validators\.ts$/,
]

await mkdir('dist/worker', { recursive: true })
const result = await build({
  entryPoints: ['worker/index.ts'],
  outfile: 'dist/worker/index.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  tsconfig: 'tsconfig.json',
  metafile: true,
  logLevel: 'warning',
})

const inputs = Object.keys(result.metafile.inputs)
const forbidden = inputs.filter((input) =>
  FORBIDDEN_INPUTS.some((pattern) => pattern.test(input))
)
if (forbidden.length > 0) {
  console.error(
    `worker bundle pulled in app-only modules: ${forbidden.join(', ')}`
  )
  process.exit(1)
}
const output = Object.values(result.metafile.outputs)[0]
console.log(
  `worker bundle: ${output.bytes} bytes (${(output.bytes / 1024).toFixed(1)} kb), ${inputs.length} modules`
)
