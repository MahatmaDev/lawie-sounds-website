-- ============================================================================
--  Migration: 2026-12-10  —  MULTI-DAY AND SEPARATE-DATE EVENTS
--  NOT YET APPLIED. Safe to re-run.
--
--  WHY: the enquiry form allowed exactly one date. Real bookings here often
--  don't fit that:
--
--    • a conference, crusade or festival that runs three days in a row;
--    • a Ruracio in March and the wedding in June, same family, same crew;
--    • a series: every Saturday of a church convention, a weekly show;
--    • a family that has a rough month in mind but no date yet.
--
--  Each of those clients had to pick ONE date and explain the rest in the
--  notes box, or give up. Staff then had to dig the real schedule out of free
--  text, and "days until the event" was wrong for every multi-day booking.
--
--  SHAPE
--    event_schedule  JSONB  the full plan as the client gave it:
--                           { mode: 'single'|'consecutive'|'separate'|'undecided',
--                             days: [{ date, start, end, label, venue }],
--                             approxMonth: 'YYYY-MM' | null,
--                             note: text | null }
--    event_end_date  DATE   the last day, so range queries and calendars work
--                           without parsing JSON.
--
--    event_date is unchanged and still means the FIRST day. Every existing
--    query, sort, SLA and "in N days" figure keeps working as it did.
--
--  The server treats both columns as droppable: until this runs, enquiries
--  still save, and the schedule is written into the client's notes instead.
-- ============================================================================

BEGIN;

ALTER TABLE bookings ADD COLUMN IF NOT EXISTS event_schedule JSONB;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS event_end_date DATE;

DO $$ BEGIN
  ALTER TABLE bookings ADD CONSTRAINT bookings_event_end_after_start
    CHECK (event_end_date IS NULL OR event_date IS NULL OR event_end_date >= event_date);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Existing rows are single-day: their last day is their first day.
UPDATE bookings SET event_end_date = event_date
 WHERE event_end_date IS NULL AND event_date IS NOT NULL;

-- "What is on between these dates" — availability checks and the calendar.
CREATE INDEX IF NOT EXISTS idx_bookings_event_span ON bookings (event_date, event_end_date);

-- How the client wants us to get back to them. Many older clients would far
-- rather take a phone call than read a WhatsApp thread, and until now the form
-- could not say so.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS contact_preference TEXT;
DO $$ BEGIN
  ALTER TABLE bookings ADD CONSTRAINT bookings_contact_preference_check
    CHECK (contact_preference IS NULL OR contact_preference IN ('whatsapp', 'call', 'email'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
