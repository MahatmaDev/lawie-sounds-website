-- ============================================================================
--  Migration: 2026-12-10  —  SECURITY HARDENING (Supabase advisor findings)
--  Safe to re-run.
--
--  Every view and function below is used only by the Express server, which
--  connects with the service-role key. Nothing in the browser talks to
--  Supabase directly. So the public `anon` and `authenticated` roles need no
--  access to any of them, and removing it changes nothing for the site.
--
--  1. SECURITY DEFINER VIEWS  (advisor: 0010, level ERROR)
--     album_view, showcase_view and media_asset_view ran with their creator's
--     rights, which bypass row level security. Combined with the default
--     SELECT grant to anon, anyone holding the project's public API key could
--     read album, showcase and media rows through /rest/v1/ even though the
--     underlying tables are locked down by RLS.
--     → security_invoker = on, and SELECT revoked from anon/authenticated.
--       service_role bypasses RLS, so the server sees exactly what it did.
--
--  2. SECURITY DEFINER FUNCTIONS CALLABLE BY THE PUBLIC  (advisors: 0028, 0029)
--     bump_banner_metric — the server calls it; the public could call it
--       directly to inflate banner impressions and clicks.
--     rls_auto_enable — an event-trigger function; it never needs to be
--       callable over the API at all.
--     → EXECUTE revoked from PUBLIC, anon and authenticated.
--
--  3. MUTABLE search_path  (advisor: 0011)
--     Fourteen functions resolved table names through the caller's
--     search_path. Pinned to `public, pg_temp`. None of them call extension
--     functions or reference other schemas (checked before writing this).
--     Their EXECUTE is also revoked from the public roles: they are
--     server-only, and trigger functions do not need EXECUTE to fire.
-- ============================================================================

-- 1. Views ---------------------------------------------------------------
ALTER VIEW public.album_view       SET (security_invoker = on);
ALTER VIEW public.showcase_view    SET (security_invoker = on);
ALTER VIEW public.media_asset_view SET (security_invoker = on);

REVOKE ALL ON public.album_view, public.showcase_view, public.media_asset_view FROM anon, authenticated;
GRANT SELECT ON public.album_view, public.showcase_view, public.media_asset_view TO service_role;

-- 2. SECURITY DEFINER functions -----------------------------------------
REVOKE EXECUTE ON FUNCTION public.bump_banner_metric(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.rls_auto_enable()              FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.bump_banner_metric(uuid, text) TO service_role;

-- 3. search_path + server-only execute ----------------------------------
DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname IN ('media_archival_variant', 'media_master_guard', 'claim_media_jobs',
                         'finish_media_job', 'fail_media_job', 'enqueue_expired_masters',
                         'media_storage_summary', 'record_album_view', 'showcase_publish_guard',
                         'sync_showcase_services', 'bump_showcase_view', 'site_stats',
                         'reply_time_reality', 'gallery_highlight_guard')
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET search_path = public, pg_temp', f);
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
