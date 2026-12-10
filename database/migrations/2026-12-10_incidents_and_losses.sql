-- ============================================================================
--  Migration: 2026-12-10  —  INCIDENTS & LOSSES
--  Safe to re-run.
--
--  WHY: the analytics engine knew two kinds of money, what clients agreed to
--  pay and payroll. A photography job worth KES 45,000 that broke a KES 30,000
--  lens earned about 15,000, but the dashboard called it 45,000, and the
--  service kept being priced as though it were the best earner.
--
--  DESIGN (argued in full before building):
--
--  • "Incidents", not "damages": damage, loss, theft and breakdown cost money
--    the same way.
--  • The cost is rarely known on the day. A repair quote says 30,000, the bill
--    says 27,000, insurance or the client may pay some back. So three figures
--    and a status, not one box:
--        estimated_cost  → actual_cost  → recovered_amount (+ from whom)
--        reported → assessed → resolved | written_off        (or void)
--    Loss = actual cost, or the estimate until the bill arrives.
--    Net loss = loss − recovered. Figures on open incidents are reported as
--    provisional by loss_summary().
--  • Cause, not blame. `cause` says what kind of thing went wrong. `on_duty`
--    optionally records who was there; the server shows it to the owner only
--    and nothing aggregates by person. A system that names technicians gets
--    damage hidden, not reported.
--  • The manager is on site, the owner usually is not. Managers report
--    incidents (what, when, which event); only the owner enters money. The
--    server enforces that, matching the existing "managers see no shillings".
--  • A broken camera on a photography + DJ job is a photography loss. Each
--    incident names the service whose gear it was, instead of the loss being
--    spread over every service on the booking.
--  • Not every loss happens at an event (a speaker dropped in the store), so
--    booking_id is optional. Unlinked losses are reported, not dropped.
--  • Nothing is deleted. An incident is voided with a reason, and every change
--    to it is written to incident_events by trigger, so a loss figure cannot
--    be quietly edited.
--
--  Also: payroll.booking_id. Payroll named its event in free text, so crew
--  cost could not be matched to the job it was spent on. With the link,
--  profit per event = agreed amount − linked payroll − net losses.
-- ============================================================================

BEGIN;

-- ── Incidents ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS incidents (
  id               UUID          DEFAULT gen_random_uuid() PRIMARY KEY,
  reference        TEXT          UNIQUE,
  booking_id       UUID          REFERENCES bookings(id) ON DELETE SET NULL,
  service_id       UUID          REFERENCES services(id) ON DELETE SET NULL,
  occurred_on      DATE          NOT NULL,
  kind             TEXT          NOT NULL
                   CHECK (kind IN ('damage', 'loss', 'theft', 'breakdown')),
  cause            TEXT          NOT NULL DEFAULT 'unknown'
                   CHECK (cause IN ('crew', 'client', 'venue', 'power_weather', 'transport', 'unknown')),
  item_category    TEXT          NOT NULL
                   CHECK (item_category IN ('camera', 'lens', 'audio', 'lighting', 'led_screen',
                                            'drone', 'power', 'cable', 'booth', 'other')),
  item             TEXT          NOT NULL CHECK (length(trim(item)) BETWEEN 2 AND 120),
  description      TEXT          CHECK (description IS NULL OR length(description) <= 2000),
  on_duty          TEXT          CHECK (on_duty IS NULL OR length(on_duty) <= 200),
  estimated_cost   NUMERIC(12,2) CHECK (estimated_cost   IS NULL OR estimated_cost   BETWEEN 0 AND 100000000),
  actual_cost      NUMERIC(12,2) CHECK (actual_cost      IS NULL OR actual_cost      BETWEEN 0 AND 100000000),
  recovered_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (recovered_amount BETWEEN 0 AND 100000000),
  recovered_from   TEXT          CHECK (recovered_from IS NULL OR recovered_from IN ('insurance', 'client', 'venue', 'staff', 'other')),
  status           TEXT          NOT NULL DEFAULT 'reported'
                   CHECK (status IN ('reported', 'assessed', 'resolved', 'written_off', 'void')),
  void_reason      TEXT,
  reported_by      TEXT,
  assessed_by      TEXT,
  updated_by       TEXT,
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ   NOT NULL DEFAULT now(),

  -- A void needs a reason, or "void" becomes a delete with extra steps.
  CONSTRAINT incidents_void_needs_reason
    CHECK (status <> 'void' OR nullif(trim(void_reason), '') IS NOT NULL),
  -- Closed means the real bill is in.
  CONSTRAINT incidents_closed_needs_actual
    CHECK (status NOT IN ('resolved', 'written_off') OR actual_cost IS NOT NULL),
  -- Assessed means somebody has put a number on it.
  CONSTRAINT incidents_assessed_needs_figure
    CHECK (status <> 'assessed' OR coalesce(actual_cost, estimated_cost) IS NOT NULL),
  -- Money back is never more than the money lost.
  CONSTRAINT incidents_recovery_within_cost
    CHECK (recovered_amount = 0 OR recovered_amount <= coalesce(actual_cost, estimated_cost, 0)),
  CONSTRAINT incidents_recovery_has_source
    CHECK (recovered_amount = 0 OR recovered_from IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_incidents_occurred ON incidents (occurred_on) WHERE status <> 'void';
CREATE INDEX IF NOT EXISTS idx_incidents_booking  ON incidents (booking_id);
CREATE INDEX IF NOT EXISTS idx_incidents_service  ON incidents (service_id);

-- INC-2612-3F9A1C, the same shape as booking references.
CREATE OR REPLACE FUNCTION assign_incident_reference()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.reference IS NULL OR trim(NEW.reference) = '' THEN
    NEW.reference := 'INC-' || to_char(now(), 'YYMM') || '-' ||
                     upper(substring(replace(NEW.id::text, '-', ''), 1, 6));
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE TRIGGER trg_incident_reference BEFORE INSERT ON incidents
  FOR EACH ROW EXECUTE FUNCTION assign_incident_reference();

CREATE OR REPLACE TRIGGER trg_incidents_updated_at BEFORE UPDATE ON incidents
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ── Change log ──────────────────────────────────────────────────────────────
-- Written by trigger, not by the server, so no code path can change an
-- incident without leaving a record.
CREATE TABLE IF NOT EXISTS incident_events (
  id          UUID        DEFAULT gen_random_uuid() PRIMARY KEY,
  incident_id UUID        NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  action      TEXT        NOT NULL CHECK (action IN ('created', 'updated', 'voided')),
  actor       TEXT,
  changes     JSONB       NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_incident_events_incident ON incident_events (incident_id, created_at);

CREATE OR REPLACE FUNCTION record_incident_event()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  diff JSONB := '{}'::jsonb;
  k    TEXT;
  o    JSONB;
  n    JSONB;
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO incident_events (incident_id, action, actor, changes)
    VALUES (NEW.id, 'created', coalesce(NEW.updated_by, NEW.reported_by),
            jsonb_build_object('status', NEW.status, 'estimated_cost', NEW.estimated_cost,
                               'actual_cost', NEW.actual_cost, 'recovered_amount', NEW.recovered_amount));
    RETURN NULL;
  END IF;

  o := to_jsonb(OLD) - 'updated_at' - 'updated_by';
  n := to_jsonb(NEW) - 'updated_at' - 'updated_by';
  FOR k IN SELECT jsonb_object_keys(n) LOOP
    IF (o -> k) IS DISTINCT FROM (n -> k) THEN
      diff := diff || jsonb_build_object(k, jsonb_build_object('from', o -> k, 'to', n -> k));
    END IF;
  END LOOP;

  IF diff <> '{}'::jsonb THEN
    INSERT INTO incident_events (incident_id, action, actor, changes)
    VALUES (NEW.id,
            CASE WHEN NEW.status = 'void' AND OLD.status <> 'void' THEN 'voided' ELSE 'updated' END,
            NEW.updated_by, diff);
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE TRIGGER trg_incident_events AFTER INSERT OR UPDATE ON incidents
  FOR EACH ROW EXECUTE FUNCTION record_incident_event();

-- Incidents are never deleted. A void with a reason takes the row out of
-- every figure while keeping the record.
CREATE OR REPLACE FUNCTION forbid_incident_delete()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'Incidents cannot be deleted. Void it with a reason instead.';
END $$;

CREATE OR REPLACE TRIGGER trg_incidents_no_delete BEFORE DELETE ON incidents
  FOR EACH ROW EXECUTE FUNCTION forbid_incident_delete();

-- ── Payroll ↔ booking ───────────────────────────────────────────────────────
ALTER TABLE payroll ADD COLUMN IF NOT EXISTS booking_id UUID REFERENCES bookings(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_payroll_booking ON payroll (booking_id);

-- ── Access: server only ─────────────────────────────────────────────────────
ALTER TABLE incidents       ENABLE ROW LEVEL SECURITY;
ALTER TABLE incident_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON incidents, incident_events FROM anon, authenticated;
GRANT  ALL ON incidents, incident_events TO service_role;

REVOKE EXECUTE ON FUNCTION assign_incident_reference(), record_incident_event(), forbid_incident_delete()
  FROM PUBLIC, anon, authenticated;

-- ── Analytics: loss_summary() ───────────────────────────────────────────────
-- A separate function rather than more lines in analytics_summary(): losses
-- have their own date basis (the day it happened) and their own audience
-- split, and the established revenue figures stay untouched.
--
-- Revenue per service for the loss ratio: a booking's agreed amount split
-- evenly across the services on it. That is an approximation and the
-- dashboard labels it so; quoted prices per service are rarely recorded.
CREATE OR REPLACE FUNCTION loss_summary(p_from DATE, p_to DATE)
RETURNS JSONB LANGUAGE plpgsql STABLE SET search_path = public, pg_temp AS $$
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
  inc AS (
    SELECT i.*,
           coalesce(i.actual_cost, i.estimated_cost, 0)                                AS cost,
           greatest(coalesce(i.actual_cost, i.estimated_cost, 0) - i.recovered_amount, 0) AS net,
           (i.status IN ('reported', 'assessed'))                                      AS provisional
      FROM incidents i
     WHERE i.status <> 'void' AND i.occurred_on BETWEEN p_from AND p_to
  ),
  inc_prev AS (
    SELECT greatest(coalesce(actual_cost, estimated_cost, 0) - recovered_amount, 0) AS net
      FROM incidents
     WHERE status <> 'void' AND occurred_on BETWEEN v_prev_from AND v_prev_to
  ),
  -- Jobs and revenue in the same window, by event date: a loss happens at the
  -- event, so it is set against the work done in the period, not enquiries.
  jobs AS (
    SELECT b.id, b.agreed_amount,
           greatest((SELECT count(*) FROM booking_services bs WHERE bs.booking_id = b.id), 1) AS n_services
      FROM bookings b
     WHERE b.status IN ('confirmed', 'completed')
       AND b.event_date BETWEEN p_from AND p_to
  ),
  svc_jobs AS (
    SELECT bs.service_id,
           count(DISTINCT j.id)                       AS jobs,
           coalesce(sum(j.agreed_amount / j.n_services), 0) AS revenue,
           count(DISTINCT j.id) FILTER (WHERE j.agreed_amount IS NOT NULL) AS priced_jobs
      FROM jobs j JOIN booking_services bs ON bs.booking_id = j.id
     GROUP BY bs.service_id
  ),
  svc_loss AS (
    SELECT service_id, count(*) AS cnt, sum(net) AS net FROM inc GROUP BY service_id
  ),
  by_service AS (
    SELECT coalesce(s.id::text, 'none')            AS id,
           coalesce(s.name, 'Not linked to a service') AS name,
           coalesce(l.cnt, 0)                        AS cnt,
           coalesce(l.net, 0)                        AS net,
           coalesce(j.jobs, 0)                       AS jobs,
           coalesce(j.revenue, 0)                    AS revenue,
           coalesce(j.priced_jobs, 0)                AS priced_jobs
      FROM svc_loss l
      FULL JOIN svc_jobs j ON j.service_id = l.service_id
      LEFT JOIN services s ON s.id = coalesce(l.service_id, j.service_id)
     WHERE coalesce(l.cnt, 0) > 0
  ),
  top_events AS (
    SELECT b.id, b.booking_reference, b.name, b.event_type, b.event_date, b.agreed_amount,
           count(*) AS cnt, sum(i.net) AS net
      FROM inc i JOIN bookings b ON b.id = i.booking_id
     GROUP BY b.id
     ORDER BY sum(i.net) DESC, count(*) DESC
     LIMIT 5
  ),
  daily AS (
    SELECT occurred_on AS day, sum(net) AS net, count(*) AS cnt FROM inc GROUP BY occurred_on
  )
  SELECT jsonb_build_object(
    'period', jsonb_build_object('from', p_from, 'to', p_to, 'basis', 'occurred_on',
                                 'previousFrom', v_prev_from, 'previousTo', v_prev_to),
    'count',        (SELECT count(*) FROM inc),
    'countPrev',    (SELECT count(*) FROM inc_prev),
    'gross',        (SELECT coalesce(sum(cost), 0) FROM inc),
    'recovered',    (SELECT coalesce(sum(recovered_amount), 0) FROM inc),
    'net',          (SELECT coalesce(sum(net), 0) FROM inc),
    'netPrev',      (SELECT coalesce(sum(net), 0) FROM inc_prev),
    'provisional',  (SELECT coalesce(sum(net), 0) FROM inc WHERE provisional),
    'openCount',    (SELECT count(*) FROM inc WHERE provisional),
    'unpriced',     (SELECT count(*) FROM inc WHERE actual_cost IS NULL AND estimated_cost IS NULL),
    'unlinkedCount',(SELECT count(*) FROM inc WHERE booking_id IS NULL),
    'unlinkedNet',  (SELECT coalesce(sum(net), 0) FROM inc WHERE booking_id IS NULL),
    'jobs',         (SELECT count(*) FROM jobs),
    'revenue',      (SELECT coalesce(sum(agreed_amount), 0) FROM jobs),
    'pricedJobs',   (SELECT count(*) FROM jobs WHERE agreed_amount IS NOT NULL),
    'byCause', (SELECT coalesce(jsonb_agg(jsonb_build_object('cause', cause, 'count', c, 'net', n)
                        ORDER BY n DESC, c DESC), '[]'::jsonb)
                  FROM (SELECT cause, count(*) c, sum(net) n FROM inc GROUP BY cause) x),
    'byItem',  (SELECT coalesce(jsonb_agg(jsonb_build_object('category', item_category, 'count', c, 'net', n)
                        ORDER BY n DESC, c DESC), '[]'::jsonb)
                  FROM (SELECT item_category, count(*) c, sum(net) n FROM inc GROUP BY item_category) x),
    'byKind',  (SELECT coalesce(jsonb_agg(jsonb_build_object('kind', kind, 'count', c, 'net', n)
                        ORDER BY n DESC, c DESC), '[]'::jsonb)
                  FROM (SELECT kind, count(*) c, sum(net) n FROM inc GROUP BY kind) x),
    'byService', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                    'id', id, 'name', name, 'count', cnt, 'net', net,
                    'jobs', jobs, 'revenue', round(revenue, 2), 'pricedJobs', priced_jobs,
                    'per10Jobs', CASE WHEN jobs > 0 THEN round(cnt * 10.0 / jobs, 1) END,
                    'lossRatio', CASE WHEN revenue > 0 THEN round(net / revenue, 4) END
                  ) ORDER BY net DESC, cnt DESC), '[]'::jsonb) FROM by_service),
    'topEvents', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                    'bookingId', id, 'reference', booking_reference, 'client', name,
                    'eventType', event_type, 'eventDate', event_date,
                    'agreedAmount', agreed_amount, 'count', cnt, 'net', net
                  ) ORDER BY net DESC), '[]'::jsonb) FROM top_events),
    'series', (SELECT coalesce(jsonb_agg(jsonb_build_object('day', day, 'net', net, 'count', cnt)
                 ORDER BY day), '[]'::jsonb) FROM daily)
  ) INTO result;

  RETURN result;
END $$;

REVOKE EXECUTE ON FUNCTION loss_summary(DATE, DATE) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION loss_summary(DATE, DATE) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
