BEGIN;

CREATE OR REPLACE FUNCTION guard_album_item_media_kind()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $guard$
DECLARE
  v_new_kind TEXT;
  v_existing_kind TEXT;
  v_existing_kind_count INT;
BEGIN
  PERFORM 1 FROM albums WHERE id = NEW.album_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'album not found';
  END IF;

  SELECT kind::text INTO v_new_kind
    FROM media_assets
   WHERE id = NEW.asset_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'media item not found';
  END IF;

  SELECT COUNT(DISTINCT a.kind), MIN(a.kind::text)
    INTO v_existing_kind_count, v_existing_kind
    FROM album_items ai
    JOIN media_assets a ON a.id = ai.asset_id
   WHERE ai.album_id = NEW.album_id
     AND ai.id IS DISTINCT FROM NEW.id;

  IF v_existing_kind_count > 1 THEN
    RAISE EXCEPTION
      'This album already contains both photos and videos. Remove one media type before adding more.';
  END IF;

  IF v_existing_kind_count = 1 AND v_existing_kind <> v_new_kind THEN
    RAISE EXCEPTION
      'A client album can contain photos or videos, not both. Create a separate album for this media type.';
  END IF;

  RETURN NEW;
END;
$guard$;

DROP TRIGGER IF EXISTS trg_album_item_media_kind_guard ON album_items;
CREATE TRIGGER trg_album_item_media_kind_guard
  BEFORE INSERT OR UPDATE OF album_id, asset_id ON album_items
  FOR EACH ROW EXECUTE FUNCTION guard_album_item_media_kind();

CREATE OR REPLACE FUNCTION album_publish_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $guard$
DECLARE
  v_kind_count INT;
BEGIN
  IF NEW.status = 'live' AND (NEW.pin_hash IS NULL OR COALESCE(NEW.passcode_version, 0) < 2) THEN
    RAISE EXCEPTION 'refusing to publish album %: a client passcode is required', NEW.id;
  END IF;

  IF NEW.status = 'live' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'live') THEN
    SELECT COUNT(DISTINCT a.kind)
      INTO v_kind_count
      FROM album_items ai
      JOIN media_assets a ON a.id = ai.asset_id
     WHERE ai.album_id = NEW.id;

    IF v_kind_count > 1 THEN
      RAISE EXCEPTION
        'refusing to publish album %: create separate photo and video albums',
        NEW.id;
    END IF;

    IF EXISTS (
      SELECT 1
        FROM album_items ai
        LEFT JOIN media_assets a ON a.id = ai.asset_id
       WHERE ai.album_id = NEW.id
         AND ai.is_hidden = FALSE
         AND (a.id IS NULL OR a.status IS DISTINCT FROM 'ready')
    ) THEN
      RAISE EXCEPTION
        'refusing to publish album %: all visible media must finish processing; hide or remove failed items',
        NEW.id;
    END IF;

    IF NOT EXISTS (
      SELECT 1
        FROM album_items ai
        JOIN media_assets a ON a.id = ai.asset_id
       WHERE ai.album_id = NEW.id
         AND ai.is_hidden = FALSE
         AND a.status = 'ready'
    ) THEN
      RAISE EXCEPTION
        'refusing to publish album %: add at least one visible, processed photo or video',
        NEW.id;
    END IF;
  END IF;

  RETURN NEW;
END;
$guard$;

CREATE OR REPLACE VIEW album_view AS
SELECT
  al.id,
  al.title,
  al.client_name,
  al.event_date,
  al.status,
  al.token_hint,
  al.message,
  al.expires_at,
  al.public_consent,
  al.consent_at,
  al.view_count,
  al.last_viewed_at,
  al.created_at,
  al.created_by,
  al.booking_id,
  al.cover_asset_id,
  (al.pin_hash IS NOT NULL) AS pin_required,
  (SELECT COUNT(*) FROM album_items ai WHERE ai.album_id = al.id AND ai.is_hidden = FALSE)
    AS item_count,
  (SELECT COUNT(*) FROM album_items ai WHERE ai.album_id = al.id AND ai.is_hidden)
    AS hidden_count,
  COALESCE((
    SELECT jsonb_agg(DISTINCT jsonb_build_object('slug', s.slug, 'name', s.name))
      FROM booking_services bs
      JOIN services s ON s.id = bs.service_id
     WHERE bs.booking_id = al.booking_id
  ), '[]'::jsonb) AS services,
  (SELECT MIN(a.master_expires_at)
     FROM album_items ai
     JOIN media_assets a ON a.id = ai.asset_id
    WHERE ai.album_id = al.id AND a.master_deleted_at IS NULL)
    AS originals_until,
  al.passcode_type,
  al.passcode_version,
  al.consent_version,
  (SELECT CASE
      WHEN COUNT(DISTINCT a.kind) = 0 THEN NULL
      WHEN COUNT(DISTINCT a.kind) > 1 THEN 'mixed'
      ELSE MIN(a.kind::text)
    END
     FROM album_items ai
     JOIN media_assets a ON a.id = ai.asset_id
    WHERE ai.album_id = al.id) AS media_type
FROM albums al;

COMMIT;
