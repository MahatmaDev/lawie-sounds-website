BEGIN;

ALTER TABLE media_assets DROP CONSTRAINT IF EXISTS media_assets_status_check;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_status_check
  CHECK (status IN ('uploading', 'queued', 'processing', 'ready', 'failed', 'deleting'));

CREATE OR REPLACE FUNCTION claim_media_jobs(
  p_worker TEXT,
  p_limit  INT      DEFAULT 1,
  p_lease  INTERVAL DEFAULT INTERVAL '10 minutes'
)
RETURNS SETOF media_jobs
LANGUAGE sql
AS $claim$
  UPDATE media_jobs j
     SET status     = 'claimed',
         claimed_at = NOW(),
         claimed_by = p_worker,
         attempts   = j.attempts + 1
   WHERE j.id IN (
     SELECT c.id
       FROM media_jobs c
      WHERE ((c.status = 'queued'  AND c.run_after <= NOW())
         OR (c.status = 'claimed' AND c.claimed_at < NOW() - p_lease))
        AND NOT EXISTS (
          SELECT 1 FROM media_assets a
           WHERE a.id = c.asset_id AND a.status = 'deleting'
        )
      ORDER BY c.run_after
      FOR UPDATE SKIP LOCKED
      LIMIT GREATEST(p_limit, 1)
   )
  RETURNING j.*;
$claim$;

CREATE OR REPLACE FUNCTION begin_media_asset_deletion(p_asset UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $begin$
DECLARE
  v_created_at TIMESTAMPTZ;
BEGIN
  SELECT created_at INTO v_created_at
    FROM media_assets
   WHERE id = p_asset
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN FALSE;
  END IF;

  IF v_created_at > NOW() - INTERVAL '16 minutes' THEN
    RAISE EXCEPTION USING
      ERRCODE = '55P03',
      MESSAGE = 'The upload URL may still be active. Wait 16 minutes after upload creation, then retry deletion.';
  END IF;

  PERFORM 1 FROM media_jobs WHERE asset_id = p_asset FOR UPDATE;
  IF EXISTS (
    SELECT 1 FROM media_jobs
     WHERE asset_id = p_asset AND status = 'claimed'
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '55P03',
      MESSAGE = 'This media item is currently being processed. Try again after processing finishes.';
  END IF;

  UPDATE media_assets
     SET status = 'deleting'
   WHERE id = p_asset;

  DELETE FROM media_jobs WHERE asset_id = p_asset;
  DELETE FROM gallery WHERE asset_id = p_asset;
  DELETE FROM album_items WHERE asset_id = p_asset;
  UPDATE albums SET cover_asset_id = NULL WHERE cover_asset_id = p_asset;
  RETURN TRUE;
END;
$begin$;

CREATE OR REPLACE FUNCTION guard_active_media_asset_link()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $guard$
DECLARE
  v_asset UUID;
BEGIN
  v_asset := NULLIF(to_jsonb(NEW)->>TG_ARGV[0], '')::UUID;
  IF v_asset IS NULL THEN
    RETURN NEW;
  END IF;

  PERFORM 1
    FROM media_assets
   WHERE id = v_asset
     AND status <> 'deleting'
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'The media asset is being permanently deleted or no longer exists.';
  END IF;
  RETURN NEW;
END;
$guard$;

DROP TRIGGER IF EXISTS trg_gallery_active_asset_guard ON gallery;
CREATE TRIGGER trg_gallery_active_asset_guard
  BEFORE INSERT OR UPDATE OF asset_id ON gallery
  FOR EACH ROW EXECUTE FUNCTION guard_active_media_asset_link('asset_id');

DROP TRIGGER IF EXISTS trg_album_items_active_asset_guard ON album_items;
CREATE TRIGGER trg_album_items_active_asset_guard
  BEFORE INSERT OR UPDATE OF asset_id ON album_items
  FOR EACH ROW EXECUTE FUNCTION guard_active_media_asset_link('asset_id');

DROP TRIGGER IF EXISTS trg_media_jobs_active_asset_guard ON media_jobs;
CREATE TRIGGER trg_media_jobs_active_asset_guard
  BEFORE INSERT OR UPDATE OF asset_id ON media_jobs
  FOR EACH ROW EXECUTE FUNCTION guard_active_media_asset_link('asset_id');

DROP TRIGGER IF EXISTS trg_media_renditions_active_asset_guard ON media_renditions;
CREATE TRIGGER trg_media_renditions_active_asset_guard
  BEFORE INSERT OR UPDATE OF asset_id ON media_renditions
  FOR EACH ROW EXECUTE FUNCTION guard_active_media_asset_link('asset_id');

DROP TRIGGER IF EXISTS trg_albums_active_cover_asset_guard ON albums;
CREATE TRIGGER trg_albums_active_cover_asset_guard
  BEFORE INSERT OR UPDATE OF cover_asset_id ON albums
  FOR EACH ROW EXECUTE FUNCTION guard_active_media_asset_link('cover_asset_id');

CREATE OR REPLACE FUNCTION finish_media_asset_deletion(p_asset UUID)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $finish$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM media_assets
     WHERE id = p_asset AND status = 'deleting'
  ) THEN
    RETURN;
  END IF;

  DELETE FROM media_assets WHERE id = p_asset AND status = 'deleting';
END;
$finish$;

COMMIT;
