import { createClient, type SupabaseClient } from '@supabase/supabase-js'

// Lazy, shared service-role client for server-side paths that run without a
// user session (webhooks, automations, flows, AI auto-reply, media helpers).
// One client per process keeps connection reuse and memory predictable; the
// domain-specific modules re-export this function so existing imports keep
// working.
let _adminClient: SupabaseClient | null = null

export function supabaseAdmin(): SupabaseClient {
  if (!_adminClient) {
    _adminClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    )
  }
  return _adminClient
}
