import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Flip a broadcast out of `sending` once no recipient is left pending.
 *
 * Derived from the recipient rows rather than from a counter local to
 * one delivery pass: a resume (issue #472) delivers only the leftovers,
 * so "nothing sent *this* pass" must not mark a campaign failed when
 * 800 of its 1 000 recipients went out earlier. `failed` means every
 * single recipient failed; anything else that reached the transport is `sent`,
 * with the per-recipient failures visible in `failed_count`.
 *
 * Per-status counts stay trigger-owned (migrations 003/005) — only the
 * terminal `status` is written here.
 */
export async function finalizeBroadcastStatus(
  db: SupabaseClient,
  accountId: string,
  broadcastId: string
): Promise<boolean> {
  // Ownership + state check: another account's broadcast must never be
  // finalized, and cancelled/terminal statuses are final. The update
  // below repeats both filters atomically so a cancel racing this pass
  // still wins.
  const { data: broadcast, error: broadcastError } = await db
    .from('broadcasts')
    .select('id, status')
    .eq('id', broadcastId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (broadcastError || !broadcast) return false;
  if ((broadcast as { status?: string }).status !== 'sending') return false;

  const countWhere = async (status: string): Promise<number> => {
    const { count } = await db
      .from('broadcast_recipients')
      .select('id', { count: 'exact', head: true })
      .eq('broadcast_id', broadcastId)
      .eq('status', status);
    return count ?? 0;
  };

  // Still work outstanding (a capped resume pass) — leave it 'sending'
  // so the UI keeps offering Resume.
  if ((await countWhere('pending')) > 0) return false;

  const failed = await countWhere('failed');
  const { count: total } = await db
    .from('broadcast_recipients')
    .select('id', { count: 'exact', head: true })
    .eq('broadcast_id', broadcastId);

  // Only a broadcast still in `sending` may be finalized. Cancelled is
  // terminal and must never be flipped to sent/failed; a retry pass on
  // an already-settled broadcast keeps its existing terminal status.
  const { data: updated, error: updateError } = await db
    .from('broadcasts')
    .update({
      status: failed > 0 && failed === (total ?? 0) ? 'failed' : 'sent',
      updated_at: new Date().toISOString(),
    })
    .eq('id', broadcastId)
    .eq('account_id', accountId)
    .eq('status', 'sending')
    .select('id');
  if (updateError) return false;
  return Array.isArray(updated) && updated.length > 0;
}
