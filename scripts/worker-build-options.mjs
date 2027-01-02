// Shared esbuild options for the standalone Baileys worker bundle
// (worker/index.ts -> dist/worker/index.mjs). Imported by both the build
// script and the bundle-size test so the size budget and the
// forbidden-module guard are enforced against exactly what production
// ships.
//
// Phase 23.4: strip whitespace and simplify syntax without renaming
// identifiers. Stack traces keep real function names, while the bundle
// drops from ~300 KB to ~218 KB and parses faster on worker start.
/** @type {import('esbuild').BuildOptions} */
export const WORKER_BUILD_OPTIONS = {
  entryPoints: ['worker/index.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  tsconfig: 'tsconfig.json',
  metafile: true,
  minifyWhitespace: true,
  minifySyntax: true,
  logLevel: 'warning',
}
