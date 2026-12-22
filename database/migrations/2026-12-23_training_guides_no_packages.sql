-- ============================================================================
--  Migration: 2026-12-23  —  TRAINING GUIDES: services no longer have packages
--  Run in: Supabase Dashboard → SQL Editor → New query → Run
--  Safe to re-run.
--
--  Packages were removed from every service on 2026-12-22. The Services guide
--  still told the manager to give each service two or three packages, and the
--  Enquiries guide to quote "starting with the smallest package".
-- ============================================================================

UPDATE training_guides SET
  title = 'Services — descriptions, features and photos',
  intro = 'What the business sells. Each service has its own page on the website, reached from the Services button on the front page, and the booking form lists the same services. The owner and the manager can both add, edit and delete services.',
  steps = jsonb_set(steps, '{3}', jsonb_build_object(
    'n', 4,
    'title', 'Prices are not shown on the website',
    'body', 'Service pages have no packages or prices. Clients ask for a quote, and you send the prices in your reply. Keep your own up-to-date price list for quoting.'
  )),
  last_reviewed_on = DATE '2026-12-23',
  updated_by = 'developer'
WHERE slug = 'services';

UPDATE training_guides SET
  steps = jsonb_set(steps, '{3,body}', to_jsonb('Budget is optional on the form. A client who chose to see a quote first has not said no to anything: send the prices, starting with the smallest setup that does the job properly.'::text)),
  last_reviewed_on = DATE '2026-12-23',
  updated_by = 'developer'
WHERE slug = 'enquiries';
