-- ============================================================
-- 2026-12-16 — Cover the seven foreign keys the Supabase performance
-- advisor reported as unindexed (lint 0001_unindexed_foreign_keys).
--
-- Without these, deleting a parent row (a media asset, a package, an
-- offer, a booking, an album, a gallery item) scans the whole child table
-- to enforce the FK, and joins along these keys cannot use an index.
-- Safe to re-run.
-- ============================================================

CREATE INDEX IF NOT EXISTS idx_album_items_asset_id          ON public.album_items (asset_id);
CREATE INDEX IF NOT EXISTS idx_albums_cover_asset_id         ON public.albums (cover_asset_id);
CREATE INDEX IF NOT EXISTS idx_booking_services_package_id   ON public.booking_services (package_id);
CREATE INDEX IF NOT EXISTS idx_marketing_banners_offer_id    ON public.marketing_banners (offer_id);
CREATE INDEX IF NOT EXISTS idx_reviews_booking_id            ON public.reviews (booking_id);
CREATE INDEX IF NOT EXISTS idx_showcases_album_id            ON public.showcases (album_id);
CREATE INDEX IF NOT EXISTS idx_showcases_cover_gallery_id    ON public.showcases (cover_gallery_id);
