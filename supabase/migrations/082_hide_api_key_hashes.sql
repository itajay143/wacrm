-- ============================================================
-- 082_hide_api_key_hashes.sql — hide api_keys.key_hash from PostgREST
--
-- `api_keys_select` (026) lets any account member read the key roster
-- through the RLS client, and 064 granted table-level SELECT to
-- `authenticated`. That exposed `key_hash` (the SHA-256 of a live key)
-- to every member via PostgREST, even though the dashboard never
-- selects it. A member who can read the hash can not replay it directly
-- (the API hashes the presented plaintext), but it still widens the
-- credential surface unnecessarily — 074 applied the same column-grant
-- treatment to webhook and WhatsApp secrets.
--
-- The auth path (`findActiveKeyByHash` / `touchLastUsed`) uses the
-- service-role client, which bypasses column privileges, so it keeps
-- working. Management routes select explicit safe columns
-- (`SAFE_COLUMNS`) and never `key_hash`.
-- ============================================================

REVOKE SELECT ON TABLE public.api_keys FROM anon, authenticated;
GRANT SELECT (
  id, account_id, created_by, name, key_prefix, scopes, last_used_at,
  expires_at, revoked_at, created_at
) ON TABLE public.api_keys TO authenticated;
