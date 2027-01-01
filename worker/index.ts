/**
 * Standalone Baileys worker entrypoint.
 *
 * Boots the runtime from environment variables, starts the internal
 * HTTP server and consumers, resumes previously connected sessions, and
 * shuts down gracefully on SIGTERM/SIGINT (closes sockets without
 * logging out, releases session leases; credentials and status stay in
 * the database so the next worker process reconnects without re-pairing).
 */

import { loadWorkerConfig } from './config'
import { createLogger } from './logger'
import { createWorkerRuntime } from './runtime'

async function main(): Promise<void> {
  const config = loadWorkerConfig(process.env)
  const logger = createLogger('worker', { level: config.logLevel })
  const runtime = createWorkerRuntime({ config, logger })

  let shuttingDown = false
  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return
    shuttingDown = true
    logger.info('shutdown signal received', { signal })
    try {
      await runtime.stop()
    } catch (err) {
      logger.error('shutdown failed', {
        error: err instanceof Error ? err.message : String(err),
      })
    }
    process.exit(0)
  }

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM')
  })
  process.on('SIGINT', () => {
    void shutdown('SIGINT')
  })
  process.on('unhandledRejection', (reason) => {
    logger.error('unhandled rejection', {
      error: reason instanceof Error ? reason.message : String(reason),
    })
  })

  await runtime.start()
}

main().catch((err) => {
  // Config errors happen before the logger exists — print a plain line
  // without secrets and exit non-zero so the container restarts visibly.
  const message = err instanceof Error ? err.message : String(err)
  process.stderr.write(
    `${JSON.stringify({
      ts: new Date().toISOString(),
      level: 'error',
      scope: 'worker',
      msg: 'worker failed to start',
      error: message,
    })}\n`
  )
  process.exit(1)
})
