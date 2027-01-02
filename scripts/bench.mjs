#!/usr/bin/env node
// Local performance benchmark harness (Phase 23.4).
//
// Measures, on this machine, without network or external services:
//   1. Worker bundle size, module count, build time and JS parse cost.
//   2. Worker cold-start time to the config-error exit path.
//   3. Worker pipeline microbenchmarks (durable event spool, durable
//      event sink, event normalizer, pacer, template render, JID parse)
//      executed from a bundle of the same modules the worker ships.
//   4. Next.js route initial JS/CSS payloads, read from the last
//      `npm run build` output (.next/server/app/*.html). Skipped when
//      .next is missing.
//
// Database query plans are measured separately by scripts/bench-db.mjs
// (needs a Postgres database; see docs/performance.md).
//
// Usage: npm run bench [-- --json] [-- --skip-app]
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'
import { build } from 'esbuild'

import { WORKER_BUILD_OPTIONS } from './worker-build-options.mjs'

const args = process.argv.slice(2)
const jsonOnly = args.includes('--json')
const skipApp = args.includes('--skip-app')

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

async function measureWorkerBundle() {
  const t0 = performance.now()
  const result = await build({
    ...WORKER_BUILD_OPTIONS,
    outfile: 'dist/worker/index.mjs',
  })
  const buildMs = performance.now() - t0
  const output = Object.values(result.metafile.outputs)[0]

  // Parse + compile cost: `node --check` parses the bundle as ESM and
  // exits without running it; subtract the same command on an empty
  // module to cancel Node's own boot time.
  const emptyCheck = path.join(mkdtempSync(path.join(tmpdir(), 'wacrm-bench-')), 'empty.mjs')
  writeFileSync(emptyCheck, 'export {}\n')
  const checkTime = (file) => {
    const start = performance.now()
    const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
    if (res.status !== 0) throw new Error(`node --check failed for ${file}: ${res.stderr}`)
    return performance.now() - start
  }
  checkTime(emptyCheck)
  const baselineMs = median([1, 2, 3, 4, 5].map(() => checkTime(emptyCheck)))
  const bundleMs = median([1, 2, 3, 4, 5].map(() => checkTime('dist/worker/index.mjs')))
  rmSync(path.dirname(emptyCheck), { recursive: true, force: true })
  const compileMs = Math.max(0, bundleMs - baselineMs)

  const coldStarts = []
  for (let i = 0; i < 5; i++) {
    const start = performance.now()
    const res = spawnSync(process.execPath, ['dist/worker/index.mjs'], {
      env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test' },
      encoding: 'utf8',
      timeout: 15_000,
    })
    coldStarts.push(performance.now() - start)
    if (res.status !== 1) {
      throw new Error(`worker cold start exited with ${res.status}: ${res.stderr}`)
    }
  }

  return {
    bytes: output.bytes,
    modules: Object.keys(result.metafile.inputs).length,
    buildMs: Number(buildMs.toFixed(1)),
    compileMs: Number(compileMs.toFixed(2)),
    coldStartMs: Number(median(coldStarts).toFixed(1)),
  }
}

// Memory footprint of a worker process after it has loaded every module
// in the bundle (baileys, pg, supabase-js, ...). The bundle's config-error
// exit is stubbed out so the process stays alive to report memoryUsage().
function measureWorkerMemory() {
  const entry = pathToFileURL(path.resolve('dist/worker/index.mjs')).href
  const script = `
    process.exit = () => {};
    process.stderr.write = () => true;
    await import(${JSON.stringify(entry)});
    console.log(JSON.stringify(process.memoryUsage()));
  `
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 30_000,
  })
  if (res.status !== 0) {
    throw new Error(`worker memory probe failed: ${res.stderr || res.stdout}`)
  }
  const usage = JSON.parse(res.stdout.trim().split('\n').pop())
  return {
    rssBytes: usage.rss,
    heapUsedBytes: usage.heapUsed,
    externalBytes: usage.external,
  }
}

async function measureWorkerMicrobenchmarks() {
  const outfile = 'dist/bench-worker.mjs'
  await build({
    entryPoints: ['scripts/bench-worker-entry.ts'],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'external',
    tsconfig: 'tsconfig.json',
    logLevel: 'silent',
  })
  try {
    const res = spawnSync(process.execPath, [outfile], {
      encoding: 'utf8',
      timeout: 120_000,
    })
    if (res.status !== 0) {
      throw new Error(`worker microbenchmarks failed: ${res.stderr || res.stdout}`)
    }
    return JSON.parse(res.stdout)
  } finally {
    rmSync(outfile, { force: true })
  }
}

function measureAppRoutes() {
  const appDir = path.join('.next', 'server', 'app')
  if (!existsSync(appDir)) return null
  const routes = {}
  for (const file of readdirSync(appDir).filter((f) => f.endsWith('.html')).sort()) {
    const html = readFileSync(path.join(appDir, file), 'utf8')
    const assets = [
      ...new Set(
        [...html.matchAll(/(?:src|href)="(\/_next\/static\/[^"]+\.(?:js|css))(?:\?[^"]*)?"/g)].map(
          (m) => m[1]
        )
      ),
    ]
    let jsBytes = 0
    let cssBytes = 0
    let jsChunks = 0
    for (const asset of assets) {
      const filePath = path.join('.next', asset.replace('/_next', ''))
      if (!existsSync(filePath)) continue
      const size = statSync(filePath).size
      if (asset.endsWith('.js')) {
        jsBytes += size
        jsChunks += 1
      } else {
        cssBytes += size
      }
    }
    routes[file.replace(/\.html$/, '')] = { jsBytes, jsChunks, cssBytes }
  }
  return routes
}

function formatBytes(bytes) {
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`
}

const workerBundle = await measureWorkerBundle()
const workerMemory = measureWorkerMemory()
const micro = await measureWorkerMicrobenchmarks()
const appRoutes = skipApp ? null : measureAppRoutes()

const report = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  platform: `${process.platform}/${process.arch}`,
  workerBundle,
  workerMemory,
  microbenchmarks: micro.benchmarks,
  appRoutes,
}

if (jsonOnly) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log('worker bundle')
  console.log(`  size:        ${workerBundle.bytes} bytes (${formatBytes(workerBundle.bytes)}), ${workerBundle.modules} modules`)
  console.log(`  build:       ${workerBundle.buildMs} ms`)
  console.log(`  parse:       ${workerBundle.compileMs} ms (node --check minus empty-module baseline, median of 5)`)
  console.log(`  cold start:  ${workerBundle.coldStartMs} ms to config-error exit (median of 5)`)
  console.log(
    `  process mem: rss ${formatBytes(workerMemory.rssBytes)}, heap ${formatBytes(workerMemory.heapUsedBytes)}, external ${formatBytes(workerMemory.externalBytes)} (after loading all bundle imports)`
  )
  console.log('')
  console.log('worker microbenchmarks')
  for (const b of micro.benchmarks) {
    const extra = b.bytesPerEvent ? ` (${b.bytesPerEvent} B/event)` : ''
    console.log(
      `  ${b.name.padEnd(24)} ${String(b.perSec).padStart(10)} ${b.unit}/s  ${String(b.ms).padStart(9)} ms / ${b.iterations}${extra}`
    )
  }
  console.log('')
  if (!appRoutes) {
    console.log('app routes: skipped (run `npm run build` first, or pass --skip-app)')
  } else {
    console.log('app route initial payload (from .next/server/app/*.html)')
    for (const [route, stats] of Object.entries(appRoutes)) {
      console.log(
        `  ${route.padEnd(20)} js ${formatBytes(stats.jsBytes).padStart(9)} (${stats.jsChunks} chunks)  css ${formatBytes(stats.cssBytes).padStart(9)}`
      )
    }
  }
}
