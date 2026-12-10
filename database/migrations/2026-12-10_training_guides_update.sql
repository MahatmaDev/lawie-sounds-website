-- ============================================================================
--  Migration: 2026-12-10  —  TRAINING GUIDES: December changes
--  Safe to re-run (every write is an upsert keyed on slug).
--  Apply AFTER 2026-12-10_incidents_and_losses.sql.
--
--  What changed on the screens since the September rewrite, and which guide
--  now says so:
--
--  • Enquiries. Clients can book one day, several days in a row, separate
--    dates, or say the date is not fixed yet; the panel lists every day. They
--    choose how to be contacted (WhatsApp, phone call or email), and budget
--    is optional with "quote first" as an answer. The panel has a Report an
--    incident button.
--  • Incidents (new). Equipment damaged, lost, stolen or broken down: who
--    reports it, who costs it, and how it reaches Analytics.
--  • Analytics. The Equipment losses section, and "Net after costs" now
--    takes losses off as well as payroll.
--  • Money and Team. Payroll entries link to the job they were for, which is
--    what makes the real profit of a job answerable.
--
--  Same style rules as 2026-09-06: one action per step, the words the screen
--  uses, no figures that will go out of date. Steps for the owner only are
--  titled "Owner:" in guides both accounts read, so the manager knows the step
--  exists without being sent to look for a field they do not have.
-- ============================================================================

BEGIN;

INSERT INTO training_guides (slug, title, intro, icon, audience, display_order, is_published, steps, last_reviewed_on, updated_by)
VALUES

-- ── 10. Enquiries ───────────────────────────────────────────────────────────
('enquiries',
 'Enquiries — replying, and recording what was agreed',
 'Every enquiry from the website lands here, and the same details arrive on the office WhatsApp. The promise on the site is a reply within 2 hours, and this tab is the only place that clock is kept.',
 'fa-inbox', 'both', 10, TRUE,
 '[
   {"n":1,"title":"Work the top of the list first","body":"Anything past the 2-hour promise is flagged red. The list sorts by what is most overdue, not by what arrived last."},
   {"n":2,"title":"Reply the way the client asked","body":"The panel shows Prefers: WhatsApp message, Phone call or Email. A client who chose a phone call usually chose it on purpose; a WhatsApp reply to them is the slowest way to reach them. The Call and WhatsApp buttons dial the number they actually gave."},
   {"n":3,"title":"Check every date before you quote","body":"A client can book one day, several days in a row, separate dates (a Ruracio and then the wedding), or say the date is not fixed yet. The panel lists each day with its times and venue, and the table shows +1 more day when there is more than one. Quote for all of them, and note any day at a different venue."},
   {"n":4,"title":"Treat \"wants to see a quote first\" as a real answer","body":"Budget is optional on the form. A client who chose to see a quote first has not said no to anything: send the prices, starting with the smallest package that does the job properly."},
   {"n":5,"title":"Move the status as things progress","body":"Pending, confirmed, completed or cancelled. The first move off pending is what records your response time; leaving it on pending records a miss even after you have called."},
   {"n":6,"title":"Add an enquiry that came in by phone or WhatsApp","body":"Use Quick Add and set the date the client first got in touch, not today. The response clock runs from when they contacted you."},
   {"n":7,"title":"Owner: record the agreed price, then each payment","body":"In the Money section. Every revenue figure in the system is built from the agreed price, and each payment needs its amount, method and M-Pesa code. The same code cannot be entered twice."},
   {"n":8,"title":"Report anything that broke at the event","body":"Use Report an incident in the panel, so the event is filled in for you. It is listed under Incidents at this event from then on. See the Incidents guide."}
 ]'::jsonb, CURRENT_DATE, 'system'),

-- ── 15. Incidents (new) ─────────────────────────────────────────────────────
('incidents',
 'Incidents — equipment damaged, lost, stolen or broken down',
 'When equipment is damaged, lost, stolen or breaks down, it is recorded here, so the business can see what each job really cost and which services lose the most. The manager reports what happened; the owner adds the costs.',
 'fa-screwdriver-wrench', 'both', 15, TRUE,
 '[
   {"n":1,"title":"Report it the same day, from the event","body":"Open the enquiry and press Report an incident, so the event is already filled in. For something that happened in the store, in transport or between jobs, use Report an incident on the Incidents tab and choose Not at an event."},
   {"n":2,"title":"Say what happened, not whose fault it was","body":"Choose what happened (Damaged, Lost, Stolen or Broke down), the type of equipment, which item, and the cause. Nothing in the system ranks or blames individual staff. An honest Not known is far more useful than an incident nobody reports."},
   {"n":3,"title":"Check the service","body":"The form suggests the service whose equipment it was. A camera broken at a DJ-and-photography job counts against Photography only, not against every service on the booking, so change the suggestion if it is wrong."},
   {"n":4,"title":"Manager: correct your report until the owner costs it","body":"You can fix the details of an incident you reported while it shows Reported, not costed. Once the owner has added a cost it is their record; tell them if something needs changing."},
   {"n":5,"title":"Owner: enter the estimate when the repair quote arrives","body":"It moves to Estimate in and counts in Analytics straight away, marked as an estimate. The manager never sees costs, or who was on duty."},
   {"n":6,"title":"Owner: close it with the real bill","body":"Enter the actual cost and choose Repaired and closed, or Written off if it cannot be fixed (use what it costs to replace). Record any money paid back under Recovered, and who paid it: insurance, the client, the venue. Net loss is the cost minus what was recovered."},
   {"n":7,"title":"Nothing is deleted","body":"A mistake is voided with a reason instead. History shows every change, who made it and when, so a loss figure cannot change without a trace."}
 ]'::jsonb, CURRENT_DATE, 'system'),

-- ── 90. Analytics ───────────────────────────────────────────────────────────
('analytics',
 'Analytics — reading the numbers honestly',
 'Every figure here is worked out in one place, so the same word means the same thing on every screen. What you see depends on your account: the manager''s view carries enquiries, conversion, reply times and how often equipment breaks; the owner''s adds the money, including what the losses cost.',
 'fa-chart-line', 'both', 90, TRUE,
 '[
   {"n":1,"title":"Pick the period first","body":"Every number on the screen answers to it. Comparing a 7-day figure with a 90-day one is the most common mistake made here."},
   {"n":2,"title":"Read the range, not just the rate","body":"A win rate is shown with the range it could really be. \"60%, could be 30–85%\" after five enquiries means you do not yet know your win rate, and the system says so rather than pretending."},
   {"n":3,"title":"Treat small samples as hints","body":"Ten enquiries is where a trend starts to mean something. Below that, a good week and a lucky week look identical."},
   {"n":4,"title":"Use reply time as the one you can act on today","body":"It is the only number in the tab entirely within your control, and it moves the win rate more reliably than discounting does."},
   {"n":5,"title":"Read Equipment losses beside the money","body":"Owner: net loss, what was recovered, how much is still an estimate, and the loss ratio by service, cause and equipment, with the costliest events. Net after costs takes losses off as well as payroll. Manager: how often each service has an incident per 10 jobs, and why. Losses count on the day they happened."},
   {"n":6,"title":"Export before a meeting","body":"The CSV holds exactly what is on screen for the period selected, so nobody has to retype figures into a document."}
 ]'::jsonb, CURRENT_DATE, 'system'),

-- ── 100. Money (owner only) ─────────────────────────────────────────────────
('money',
 'Money — agreed prices, payments, costs and what is owed',
 'For the owner''s account only. The manager''s screens never show revenue, balances, losses or margins.',
 'fa-coins', 'admin', 100, TRUE,
 '[
   {"n":1,"title":"An enquiry becomes money when you enter the agreed price","body":"Until that field is filled, a confirmed booking counts as work won and as zero revenue, and its loss ratio cannot be worked out. Most gaps between the diary and the figures start here."},
   {"n":2,"title":"Record every payment against its booking","body":"Amount, method and M-Pesa code. Outstanding balance is agreed price minus what is recorded; nothing else feeds it."},
   {"n":3,"title":"Check outstanding before quoting a discount","body":"Money already earned and not yet collected is cheaper to chase than new work is to discount."},
   {"n":4,"title":"Link crew pay to the job","body":"In Payroll, choose the job under Which job was this for?. A payment linked to its booking is what lets the system set crew cost against what that job earned."},
   {"n":5,"title":"Cost every incident","body":"A job that broke a lens did not earn what its invoice says. Enter the estimate when the repair quote arrives and the real bill when it is paid. Open incidents show as estimates until then."},
   {"n":6,"title":"Nothing here is deleted quietly","body":"Payments, agreed prices and incident costs carry who entered them and when, so a correction is visible as a correction."}
 ]'::jsonb, CURRENT_DATE, 'system'),

-- ── 110. Team (owner only) ──────────────────────────────────────────────────
('team',
 'Team — staff records and payroll',
 'For the owner''s account only. These tabs are not on the manager''s screen, and the server refuses them to that account even if the address is typed in directly.',
 'fa-users', 'admin', 110, TRUE,
 '[
   {"n":1,"title":"Add each person once","body":"Payroll entries attach to the person, so a duplicate record splits one person''s history into two."},
   {"n":2,"title":"Record a payroll entry per event, and choose the job","body":"Pick it under Which job was this for?; the event name and date fill in from the booking. That is what makes the cost of a job answerable later, rather than a monthly total nobody can break down."},
   {"n":3,"title":"Rate the work while it is fresh","body":"Ratings roll up to the person, and are how you decide who to send to the next big job."},
   {"n":4,"title":"Mark paid only when the money has left","body":"Pending versus paid is what the outstanding figure reads."},
   {"n":5,"title":"Set someone inactive rather than deleting them","body":"Deleting removes their history along with them, including the events they worked."}
 ]'::jsonb, CURRENT_DATE, 'system')

ON CONFLICT (slug) DO UPDATE SET
  title            = EXCLUDED.title,
  intro            = EXCLUDED.intro,
  icon             = EXCLUDED.icon,
  audience         = EXCLUDED.audience,
  display_order    = EXCLUDED.display_order,
  is_published     = EXCLUDED.is_published,
  steps            = EXCLUDED.steps,
  last_reviewed_on = EXCLUDED.last_reviewed_on,
  updated_by       = EXCLUDED.updated_by,
  updated_at       = NOW();

COMMIT;
