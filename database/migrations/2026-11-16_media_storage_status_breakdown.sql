BEGIN;

CREATE OR REPLACE FUNCTION media_storage_summary()
RETURNS JSONB
LANGUAGE sql
STABLE
AS $summary$
  SELECT jsonb_build_object(
    'assets',            (SELECT COUNT(*) FROM media_assets),
    'ready',             (SELECT COUNT(*) FROM media_assets WHERE status = 'ready'),
    'failed',            (SELECT COUNT(*) FROM media_assets WHERE status = 'failed'),
    'uploading',         (SELECT COUNT(*) FROM media_assets WHERE status = 'uploading'),
    'queued',            (SELECT COUNT(*) FROM media_assets WHERE status = 'queued'),
    'processing',        (SELECT COUNT(*) FROM media_assets WHERE status = 'processing'),
    'pending',           (SELECT COUNT(*) FROM media_assets WHERE status IN ('uploading','queued','processing')),
    'masterBytesLive',   (SELECT COALESCE(SUM(master_bytes), 0) FROM media_assets WHERE master_deleted_at IS NULL),
    'masterBytesPurged', (SELECT COALESCE(SUM(master_bytes), 0) FROM media_assets WHERE master_deleted_at IS NOT NULL),
    'renditionBytes',    (SELECT COALESCE(SUM(bytes), 0) FROM media_renditions),
    'expiringIn90Days',  (SELECT COUNT(*) FROM media_assets
                           WHERE master_deleted_at IS NULL
                             AND master_expires_at IS NOT NULL
                             AND master_expires_at <= NOW() + INTERVAL '90 days'),
    'jobsQueued',        (SELECT COUNT(*) FROM media_jobs WHERE status = 'queued'),
    'jobsClaimed',       (SELECT COUNT(*) FROM media_jobs WHERE status = 'claimed'),
    'jobsFailed',        (SELECT COUNT(*) FROM media_jobs WHERE status = 'failed'),
    'compressionRatio',  CASE
      WHEN (SELECT COALESCE(SUM(bytes), 0) FROM media_renditions) = 0 THEN NULL
      ELSE ROUND(
        (SELECT COALESCE(SUM(master_bytes), 0) FROM media_assets)::NUMERIC
        / NULLIF((SELECT SUM(bytes) FROM media_renditions), 0), 2)
    END
  );
$summary$;

COMMIT;
