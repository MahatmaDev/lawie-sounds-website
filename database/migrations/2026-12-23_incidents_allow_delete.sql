-- ============================================================================
--  Migration: 2026-12-23  —  INCIDENTS: allow permanent delete
--  Run in: Supabase Dashboard → SQL Editor → New query → Run
--  Safe to re-run.
--
--  Incidents get full create / read / update / delete in the dashboard.
--  The 2026-12-10 migration refused every delete with a trigger; that trigger
--  goes. Who may delete is decided by the API: the owner any incident, the
--  manager only one the owner has not costed yet (status 'reported').
--  incident_events rows go with their incident (ON DELETE CASCADE).
--  Voiding with a reason is still available for keeping a record of a mistake.
-- ============================================================================

DROP TRIGGER IF EXISTS trg_incidents_no_delete ON incidents;
DROP FUNCTION IF EXISTS forbid_incident_delete();

-- The Incidents training guide said nothing is ever deleted, and that the
-- manager could only correct a report until the owner costed it.
UPDATE training_guides SET
  intro = 'When equipment is damaged, lost, stolen or breaks down, it is recorded here, so the business can see what each job really cost and which services lose the most. The manager reports and edits what happened; the owner adds the costs.',
  steps = jsonb_set(
    jsonb_set(steps, '{3}', jsonb_build_object(
      'n', 4,
      'title', 'Manager: edit any incident''s details',
      'body', 'Open an incident and press Edit to change what happened, the date, the item, the cause, the event or the service, at any stage. Costs, the status and voiding stay with the owner. A voided incident can only be viewed.'
    )),
    '{6}', jsonb_build_object(
      'n', 7,
      'title', 'Deleting, and voiding instead',
      'body', 'The bin button deletes an incident and its history for good. The manager can delete one the owner has not costed yet; the owner can delete any. To take a mistake out of the figures but keep a record of it, the owner voids it with a reason instead.'
    )),
  last_reviewed_on = DATE '2026-12-23',
  updated_by = 'developer'
WHERE slug = 'incidents';
