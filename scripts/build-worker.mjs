#!/usr/bin/env node
// Bundles the standalone Baileys worker (worker/index.ts) into
// dist/worker/index.mjs. Node built-ins and npm packages (baileys, pg,
// @supabase/supabase-js) stay external and are resolved from
// node_modules at runtime; our own worker + shared lib code is bundled.
import { build } from 'esbuild'
import { mkdir } from 'node:fs/promises'

await mkdir('dist/worker', { recursive: true })
await build({
  entryPoints: ['worker/index.ts'],
  outfile: 'dist/worker/index.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  tsconfig: 'tsconfig.json',
  logLevel: 'info',
})
