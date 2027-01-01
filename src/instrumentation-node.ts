/**
 * Node-runtime half of `src/instrumentation.ts`.
 *
 * Embedded WhatsApp Web (Baileys) worker fallback: when
 * ENABLE_EMBEDDED_WHATSAPP_WORKER=true the same SessionManager / internal
 * server used by the dedicated `worker` service is started inside the
 * Next.js server process. This is for single-process hosting that cannot
 * run a second container — SINGLE REPLICA ONLY (the worker logs a loud
 * warning, and the DB lease in whatsapp_sessions prevents two instances
 * from owning the same socket). The dedicated Compose worker service is
 * the primary deployment.
 */

export async function registerNode(): Promise<void> {
  // Read the runtime environment off globalThis: static `process.env.X`
  // member reads are substituted at build time (which would fold this
  // function away), while the worker must be toggled at runtime.
  const runtimeEnv =
    (globalThis as { process?: { env?: Record<string, string | undefined> } })
      .process?.env ?? {}
  if (runtimeEnv.ENABLE_EMBEDDED_WHATSAPP_WORKER !== 'true') return

  try {
    const { installEmbeddedWorkerShutdownHooks, startEmbeddedWorker } =
      await import('../worker/embedded')
    installEmbeddedWorkerShutdownHooks()
    await startEmbeddedWorker()
  } catch (err) {
    console.error(
      '[instrumentation] embedded WhatsApp worker failed to start:',
      err instanceof Error ? err.message : err
    )
  }
}
