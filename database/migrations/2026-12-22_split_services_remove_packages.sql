-- ============================================================================
--  Migration: 2026-12-22  —  SERVICES: split the combined services, drop packages
--  Run in: Supabase Dashboard → SQL Editor → New query → Run
--  Safe to re-run (idempotent).
--
--  1. "DJ & MC Services" becomes two services, "DJ Services" and "MC Services".
--     "Power & Lighting" becomes "Lighting" and "Power Supply".
--     The existing rows are renamed (DJ, Lighting) so their ids, reviews and
--     incidents are unaffected; MC and Power are new rows. A booking that asked
--     for the combined service is linked to both halves, because the client
--     asked for both. Photos stay on the renamed row; move any MC or power
--     photos in the dashboard gallery.
--
--  2. Packages are removed from every service. No booking ever chose one
--     (booking_services.package_id and bookings.selected_package are empty), so
--     nothing in the sales record is lost. The service_packages table is left
--     in place, empty, because booking_services.package_id still references it.
--
--  3. service_performance no longer scores readiness on priced packages.
-- ============================================================================

BEGIN;

-- ── 1. Packages ─────────────────────────────────────────────────────────────
DELETE FROM service_packages;            -- price history goes with it (CASCADE)

-- ── 2. DJ & MC → DJ Services + MC Services ─────────────────────────────────
UPDATE services SET
  name = 'DJ Services', slug = 'dj-services', icon = 'fa-headphones', category = 'Audio',
  short_desc = 'A professional DJ who reads the room and keeps the dance floor full.',
  features = '[
    {"icon":"fa-headphones","title":"Professional DJ","desc":"High-energy sets, seamless transitions"},
    {"icon":"fa-database","title":"Music Library","desc":"Access to thousands of songs"},
    {"icon":"fa-list","title":"Song Requests","desc":"Send us your playlist before the event"},
    {"icon":"fa-volume-up","title":"Sound System","desc":"Professional speakers and mixer included"}
  ]'::jsonb,
  faqs = '[
    {"q":"How long does the DJ play?","a":"From a few hours to the full day. Tell us your programme and we will quote for it."},
    {"q":"Can we request specific songs?","a":"Yes! We send a playlist form before the event."},
    {"q":"Do you provide sound equipment?","a":"Yes. Every DJ booking comes with a professional sound system."},
    {"q":"Do you travel outside Nyeri?","a":"Yes! Travel costs apply for locations outside Nyeri."}
  ]'::jsonb
WHERE slug = 'dj-mc-services';

INSERT INTO services (name, slug, category, icon, short_desc, is_active, display_order, price_display, budget_note, features, faqs)
SELECT 'MC Services', 'mc-services', 'Audio', 'fa-microphone-alt',
  'A professional MC who keeps your programme on time and your guests engaged.',
  TRUE, 2, 'from', 'Smaller event? Tell us your budget and we will build something that fits.',
  '[
    {"icon":"fa-microphone-alt","title":"Professional MC","desc":"Professional emcee to keep the flow"},
    {"icon":"fa-clock","title":"Programme Flow","desc":"Speeches and activities kept on schedule"},
    {"icon":"fa-headset","title":"Wireless Mics","desc":"Crystal clear audio for speeches"}
  ]'::jsonb,
  '[
    {"q":"Can we book the MC without a DJ?","a":"Yes. Book the MC on their own or together with our DJ."},
    {"q":"Do you travel outside Nyeri?","a":"Yes! Travel costs apply for locations outside Nyeri."}
  ]'::jsonb
WHERE NOT EXISTS (SELECT 1 FROM services WHERE slug = 'mc-services');

-- ── 3. Power & Lighting → Lighting + Power Supply ──────────────────────────
UPDATE services SET
  name = 'Lighting', slug = 'lighting', icon = 'fa-lightbulb', category = 'Lighting',
  short_desc = 'Lighting that sets the mood, indoors or outdoors.',
  features = '[
    {"icon":"fa-lightbulb","title":"LED Par Cans","desc":"Colorful ambient lighting"},
    {"icon":"fa-sync-alt","title":"Moving Heads","desc":"Dynamic light shows"},
    {"icon":"fa-star","title":"Fairy & Draped Lighting","desc":"Warm string lights for tents and ceilings"}
  ]'::jsonb,
  faqs = '[
    {"q":"Can you do outdoor lighting?","a":"Absolutely! We specialize in outdoor events."},
    {"q":"Does the venue need power?","a":"If it has reliable power we use it. If not, add our Power Supply service."}
  ]'::jsonb
WHERE slug = 'power-lighting';

INSERT INTO services (name, slug, category, icon, short_desc, is_active, display_order, price_display, budget_note, features, faqs)
SELECT 'Power Supply', 'power-supply', 'Power', 'fa-bolt',
  'Reliable generator power so the music, lights and screens stay on all day.',
  TRUE, 5, 'from', 'Smaller event? Tell us your budget and we will build something that fits.',
  '[
    {"icon":"fa-bolt","title":"Generator Backup","desc":"No power interruptions"},
    {"icon":"fa-shield-alt","title":"Certified Electrician","desc":"Safe professional setup"},
    {"icon":"fa-plug","title":"Power Distribution","desc":"Safe cabling to every part of the venue"}
  ]'::jsonb,
  '[
    {"q":"Do you provide generators?","a":"Yes, backup generators are included for all events."}
  ]'::jsonb
WHERE NOT EXISTS (SELECT 1 FROM services WHERE slug = 'power-supply');

-- ── 4. Display order ───────────────────────────────────────────────────────
UPDATE services s SET display_order = o.n
FROM (VALUES ('dj-services',1),('mc-services',2),('led-screens',3),('lighting',4),('power-supply',5),
             ('pyrotechnics',6),('photography',7),('live-streaming',8),('360-booth',9),
             ('drone-services',10),('public-address',11)) AS o(slug, n)
WHERE s.slug = o.slug;

-- ── 5. Photos follow the renamed slugs ─────────────────────────────────────
UPDATE gallery SET service_slug = 'dj-services' WHERE service_slug = 'dj-mc-services';
UPDATE gallery SET service_slug = 'lighting'    WHERE service_slug = 'power-lighting';

-- ── 6. Enquiries that asked for a combined service get both halves ─────────
INSERT INTO booking_services (booking_id, service_id)
SELECT bs.booking_id, (SELECT id FROM services WHERE slug = 'mc-services')
  FROM booking_services bs JOIN services s ON s.id = bs.service_id AND s.slug = 'dj-services'
  JOIN bookings b ON b.id = bs.booking_id AND 'DJ & MC Services' = ANY (b.services)
 WHERE NOT EXISTS (SELECT 1 FROM booking_services x
                    WHERE x.booking_id = bs.booking_id
                      AND x.service_id = (SELECT id FROM services WHERE slug = 'mc-services'));

INSERT INTO booking_services (booking_id, service_id)
SELECT bs.booking_id, (SELECT id FROM services WHERE slug = 'power-supply')
  FROM booking_services bs JOIN services s ON s.id = bs.service_id AND s.slug = 'lighting'
  JOIN bookings b ON b.id = bs.booking_id AND 'Power & Lighting' = ANY (b.services)
 WHERE NOT EXISTS (SELECT 1 FROM booking_services x
                    WHERE x.booking_id = bs.booking_id
                      AND x.service_id = (SELECT id FROM services WHERE slug = 'power-supply'));

UPDATE bookings SET services =
  array_replace(array_replace(services, 'DJ & MC Services', 'DJ Services'), 'Power & Lighting', 'Lighting')
  || CASE WHEN 'DJ & MC Services' = ANY (services) THEN ARRAY['MC Services'] ELSE '{}' END
  || CASE WHEN 'Power & Lighting' = ANY (services) THEN ARRAY['Power Supply'] ELSE '{}' END
WHERE services && ARRAY['DJ & MC Services', 'Power & Lighting'];

-- ── 7. Readiness without packages ──────────────────────────────────────────
-- The 35 points that priced packages carried are spread over what a service
-- page now consists of: its words, its photos and its questions.
CREATE OR REPLACE FUNCTION public.service_performance(p_from date, p_to date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_days      INT;
  v_prev_from DATE;
  v_prev_to   DATE;
  result      JSONB;
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to THEN
    RAISE EXCEPTION 'Invalid date range: % to %', p_from, p_to;
  END IF;

  v_days      := (p_to - p_from) + 1;
  v_prev_to   := p_from - 1;
  v_prev_from := v_prev_to - (v_days - 1);

  WITH
  attributed AS (
    SELECT bs.service_id,
           b.id     AS booking_id,
           b.status,
           coalesce(b.enquired_at, b.created_at)::date AS arrived,
           coalesce(
             bs.quoted_price,
             CASE WHEN b.agreed_amount IS NOT NULL
                  THEN b.agreed_amount / NULLIF((SELECT count(*) FROM booking_services x WHERE x.booking_id = b.id), 0)
             END
           ) AS value,
           (bs.quoted_price IS NOT NULL) AS value_is_exact
      FROM booking_services bs
      JOIN bookings b ON b.id = bs.booking_id
  ),
  cur  AS (SELECT * FROM attributed WHERE arrived BETWEEN p_from AND p_to),
  prev AS (SELECT * FROM attributed WHERE arrived BETWEEN v_prev_from AND v_prev_to),
  collected AS (
    SELECT bs.service_id,
           sum(p.amount / NULLIF((SELECT count(*) FROM booking_services x WHERE x.booking_id = bs.booking_id), 0)) AS amt
      FROM booking_payments p
      JOIN booking_services bs ON bs.booking_id = p.booking_id
     WHERE p.paid_on BETWEEN p_from AND p_to
     GROUP BY bs.service_id
  ),
  per_service AS (
    SELECT s.id, s.slug, s.name, s.is_active, s.display_order, s.category, s.icon,
           (SELECT count(*) FROM cur  c  WHERE c.service_id  = s.id) AS enquiries,
           (SELECT count(*) FROM prev pr WHERE pr.service_id = s.id) AS enquiries_prev,
           (SELECT count(*) FROM cur  c  WHERE c.service_id  = s.id AND c.status  <> 'pending') AS decided,
           (SELECT count(*) FROM prev pr WHERE pr.service_id = s.id AND pr.status <> 'pending') AS decided_prev,
           (SELECT count(*) FROM cur  c  WHERE c.service_id  = s.id AND c.status  IN ('confirmed','completed')) AS won,
           (SELECT count(*) FROM prev pr WHERE pr.service_id = s.id AND pr.status IN ('confirmed','completed')) AS won_prev,
           (SELECT count(*) FROM cur  c  WHERE c.service_id  = s.id AND c.status  = 'pending') AS still_open,
           (SELECT coalesce(sum(c.value),0)  FROM cur  c  WHERE c.service_id  = s.id AND c.status  IN ('confirmed','completed')) AS booked,
           (SELECT coalesce(sum(pr.value),0) FROM prev pr WHERE pr.service_id = s.id AND pr.status IN ('confirmed','completed')) AS booked_prev,
           (SELECT coalesce(amt,0) FROM collected cl WHERE cl.service_id = s.id) AS collected,
           (SELECT bool_or(c.value_is_exact) FROM cur c WHERE c.service_id = s.id AND c.value IS NOT NULL) AS any_exact,
           h.has_short_desc, h.has_long_desc, h.has_image,
           h.photo_count, h.feature_count, h.faq_count
      FROM services s
      JOIN service_content_health h ON h.id = s.id
  )
  SELECT jsonb_build_object(
    'period', jsonb_build_object('from', p_from, 'to', p_to, 'days', v_days,
                                 'previousFrom', v_prev_from, 'previousTo', v_prev_to,
                                 'basis', 'enquired_at'),
    'totals', jsonb_build_object(
      'services',        (SELECT count(*) FROM services),
      'activeServices',  (SELECT count(*) FROM services WHERE is_active),
      'enquiries',       (SELECT count(DISTINCT booking_id) FROM cur),
      'enquiriesPrev',   (SELECT count(DISTINCT booking_id) FROM prev),
      'booked',          (SELECT coalesce(sum(value),0) FROM cur  WHERE status IN ('confirmed','completed')),
      'bookedPrev',      (SELECT coalesce(sum(value),0) FROM prev WHERE status IN ('confirmed','completed')),
      'exactlyAttributed', (SELECT count(*) FROM cur WHERE value_is_exact),
      'evenlySplit',       (SELECT count(*) FROM cur WHERE NOT value_is_exact AND value IS NOT NULL)
    ),
    'services', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
        'id', id, 'slug', slug, 'name', name, 'isActive', is_active,
        'displayOrder', display_order, 'category', category, 'icon', icon,
        'enquiries', enquiries, 'enquiriesPrev', enquiries_prev,
        'decided', decided, 'stillOpen', still_open,
        'won', won, 'wonPrev', won_prev,
        'winRate',     CASE WHEN decided      > 0 THEN round(won::numeric      / decided      * 100) END,
        'winRatePrev', CASE WHEN decided_prev > 0 THEN round(won_prev::numeric / decided_prev * 100) END,
        'interval', wilson_interval(won, decided),
        'booked', round(booked, 2), 'bookedPrev', round(booked_prev, 2),
        'collected', round(collected, 2),
        'valueIsExact', coalesce(any_exact, false),
        'content', jsonb_build_object(
          'shortDesc', has_short_desc, 'longDesc', has_long_desc, 'image', has_image,
          'photos', photo_count, 'features', feature_count, 'faqs', faq_count,
          'readiness', round((
              (CASE WHEN has_short_desc        THEN 20 ELSE 0 END) +
              (CASE WHEN has_long_desc         THEN 25 ELSE 0 END) +
              (CASE WHEN photo_count   >= 3    THEN 30 WHEN photo_count > 0 THEN 15 ELSE 0 END) +
              (CASE WHEN has_image             THEN 10 ELSE 0 END) +
              (CASE WHEN feature_count > 0     THEN 10 ELSE 0 END) +
              (CASE WHEN faq_count     > 0     THEN  5 ELSE 0 END)
          ))
        )
      ) ORDER BY booked DESC, enquiries DESC, display_order), '[]'::jsonb)
      FROM per_service
    )
  ) INTO result;

  RETURN result;
END;
$function$;

COMMIT;
