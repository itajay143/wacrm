/**
 * Next.js instrumentation hook.
 *
 * The embedded WhatsApp Web (Baileys) worker fallback is Node-only, so
 * the edge build skips it. `src/instrumentation-node.ts` holds the
 * runtime check and the dynamic import of `worker/embedded`.
 */

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'edge') return
  const nodeRuntime = await import('./instrumentation-node')
  await nodeRuntime.registerNode()
}
