const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const { createClient } = require('@supabase/supabase-js');

// The media pipeline (plan phase P3). Both modules are dependency-free and
// inert until R2 is configured, so requiring them cannot affect a deploy that
// has not switched storage on yet.
const media = require('./media/store');
const { VARIANT_FOR } = require('./media/renditions');

require('dotenv').config();

// The signing key for every admin session. The fallback is a literal in a public
// repository: with it, anyone can mint a token claiming role "admin" and the
// server will honour it — no password involved, so the login limiter never sees
// the attempt. It stays for local development, where there is nothing to protect,
// and is refused outright in production.
const JWT_SECRET = process.env.JWT_SECRET || 'lawie-sounds-dev-secret-CHANGE-IN-PRODUCTION';
if (!process.env.JWT_SECRET && process.env.NODE_ENV === 'production') {
  throw new Error(
    'JWT_SECRET is not set. Refusing to start with the development signing key — ' +
    'anyone could forge an admin session. Set JWT_SECRET in the Vercel project settings.'
  );
}

const app = express();

// Security headers
app.use(helmet({ contentSecurityPolicy: false, crossOriginResourcePolicy: false }));

// HTTP request logging
app.use(morgan('combined'));

// CORS — allow production domain + localhost dev
const ALLOWED_ORIGINS = [
  process.env.FRONTEND_URL, // e.g. https://lawie-sounds-website.vercel.app
  'http://localhost:3000',
  'http://127.0.0.1:5500',
  'https://127.0.0.1:5500',
].filter(Boolean);

// Rejecting by passing an Error to the callback makes the request fall through
// to the generic error handler, which answers 500 "Internal server error". That
// is actively misleading: a disallowed origin is a configuration problem, not a
// server fault, and the opaque 500 gives whoever deployed to a new domain
// without setting FRONTEND_URL nothing to go on. Refuse the CORS headers and
// let the route run — the browser still blocks the response, and a same-origin
// or server-to-server caller is unaffected.
app.use(cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true);                     // same-origin / server-to-server
    if (ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    console.warn(`[CORS] refused origin ${origin}. Add it to FRONTEND_URL if this is expected.`);
    cb(null, false);
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));
app.options(/.*/, cors()); // handle preflight for all routes (Express 5 regex syntax)

app.use(express.json({ limit: '20mb' })); // support base64 image uploads

// Rate limiting — 100 req/15min general, 10 req/15min on login
const generalLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 300, standardHeaders: true, legacyHeaders: false });
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: { error: 'Too many login attempts. Try again in 15 minutes.' }, standardHeaders: true, legacyHeaders: false });
// Public enquiry submission — the form is now the only delivery channel, so it
// needs its own spam ceiling that is generous for humans (a client may resubmit
// after a correction) but stops scripted floods.
const bookingLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 8, message: { error: 'Too many booking requests from this device. Please call us on +254 703 925 826.' }, standardHeaders: true, legacyHeaders: false });
app.use('/api/', generalLimiter);
app.use('/api/admin/auth/login', loginLimiter);

// Supabase client (service role — bypasses RLS, admin-level access)
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// ==================== AUTH MIDDLEWARE ====================
function adminAuth(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth?.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const decoded = jwt.verify(auth.split(' ')[1], JWT_SECRET);
    req.admin = decoded;
    next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') return res.status(401).json({ error: 'Session expired' });
    return res.status(401).json({ error: 'Invalid token' });
  }
}

// Owner-only guard. Since Dec 2026 the manager has full create/edit/delete
// on services, prices, staff, payroll and permanent deletes; what stays the
// owner's alone is money on bookings (amounts, payments), price history,
// service performance, marketing guidance and incident costs. Enforced here,
// not just hidden in the dashboard, so a manager token cannot reach it.
function adminOnly(req, res, next) {
  if (req.admin?.role !== 'admin') {
    return res.status(403).json({ error: 'Forbidden — administrator access required' });
  }
  next();
}

function mediaManager(req, res, next) {
  if (!['admin', 'manager'].includes(req.admin?.role)) {
    return res.status(403).json({ error: 'Forbidden — administrator or manager access required' });
  }
  next();
}

// The owner and the manager. Used for everything the manager may now do in
// full: staff, payroll, permanent deletes, site settings and training guides.
const ownerOrManager = mediaManager;

const ALBUM_CONSENT_VERSION = 'public-use-v1';

// ==================== MAPPING (DB snake_case → API camelCase) ====================
const map = {
  event: (r) => r && ({ id: r.id, title: r.title, date: r.date, venue: r.venue, price: r.price, totalSeats: r.total_seats, seatsLeft: r.seats_left, description: r.description, image: r.image, status: r.status, isActive: r.is_active, bookingCount: r.booking_count, createdAt: r.created_at }),
  service: (r) => r && ({ id: r.id, name: r.name, slug: r.slug, category: r.category, icon: r.icon, shortDesc: r.short_desc, longDesc: r.long_desc, mainImage: r.image, isActive: r.is_active, displayOrder: r.display_order, priceDisplay: r.price_display || 'from', budgetNote: r.budget_note, packages: r.packages || [], features: r.features || [], faqs: r.faqs || [], createdAt: r.created_at }),
  // One delivered event. `highlights` is attached by attachShowcaseCovers()
  // for listings; the detail route sends the full `media` array instead.
  showcase: (r) => r && ({ id: r.id, slug: r.slug, title: r.title, eventType: r.event_type, eventDate: r.event_date, venue: r.venue, town: r.town, summary: r.summary, clientDisplay: r.client_display, guestCount: r.guest_count, status: r.status, isFeatured: r.is_featured, displayOrder: r.display_order, viewCount: r.view_count, services: r.services || [], highlightCount: Number(r.highlight_count ?? 0), mediaCount: Number(r.media_count ?? 0), boothCount: Number(r.booth_count ?? 0), coverUrl: r.cover_url || null, coverAssetId: r.cover_asset_id || null, coverGalleryId: r.cover_gallery_id || null, bookingId: r.booking_id, albumId: r.album_id, highlights: r.highlights || undefined, createdAt: r.created_at }),
  // Reads from album_view, which does not select token_hash or pin_hash — so
  // this mapper has no way to leak either even if a field were added carelessly.
  // Callers pass either an album_view row or a raw albums row (the latter comes
  // back from insert/update). pin_required exists only on the view, so it is
  // derived when absent — and pin_hash itself is never copied out either way.
  album: (r) => r && ({ id: r.id, title: r.title, clientName: r.client_name, eventDate: r.event_date, status: r.status, tokenHint: r.token_hint, message: r.message, expiresAt: r.expires_at, pinRequired: r.pin_required !== undefined ? r.pin_required : r.pin_hash != null, passcodeType: r.passcode_type || null, passcodeUpdateRequired: Number(r.passcode_version ?? 1) < 2, publicConsent: r.public_consent === true && r.consent_version === ALBUM_CONSENT_VERSION, consentAt: r.consent_at, consentVersion: r.consent_version || null, viewCount: r.view_count ?? 0, lastViewedAt: r.last_viewed_at, itemCount: r.item_count ?? 0, hiddenCount: r.hidden_count ?? 0, mediaType: r.media_type || null, services: r.services || [], originalsUntil: r.originals_until ?? null, bookingId: r.booking_id, coverAssetId: r.cover_asset_id, createdAt: r.created_at, createdBy: r.created_by }),
  // renditions is attached by attachAssets() before mapping, not read from the
  // gallery table. A row with renditions should be rendered from them; imageUrl
  // stays as the fallback for every row written before the media pipeline.
  gallery: (r) => r && ({ id: r.id, title: r.title, category: r.category, type: r.type, mediaRole: r.media_role || (r.type === 'video' ? 'video' : 'photo'), showcaseId: r.showcase_id || null, isHighlight: r.is_highlight === true, imageUrl: r.image_url, serviceSlug: r.service_slug, isFeatured: r.is_featured, displayOrder: r.display_order, altText: r.alt_text, caption: r.caption, width: r.width, height: r.height, isPublished: r.is_published, storagePath: r.storage_path, mimeType: r.mime_type, fileSize: r.file_size, thumbUrl: r.thumb_url, eventDate: r.event_date, assetId: r.asset_id || null, renditions: r.renditions || null, createdAt: r.created_at }),
  galleryCategory: (r) => r && ({ slug: r.slug, label: r.label, emoji: r.emoji, displayOrder: r.display_order }),
  payment: (r) => r && ({ id: r.id, bookingId: r.booking_id, amount: Number(r.amount), paidOn: r.paid_on, method: r.method, reference: r.reference, note: r.note, recordedBy: r.recorded_by, createdAt: r.created_at }),
  // ADMIN view. Includes the real name so the manager can recognise a client.
  // withdrawal_token is deliberately absent — it is a bearer secret belonging to
  // the reviewer, and nothing in the dashboard needs it.
  review: (r) => r && ({ id: r.id, clientName: r.client_name, displayName: r.display_name, showFullName: r.show_full_name, rating: r.rating, comment: r.comment, eventType: r.event_type, eventDate: r.event_date, serviceId: r.service_id, clientImage: r.client_image, status: r.status, isApproved: r.is_approved, isFeatured: r.is_featured, isVerified: r.is_verified, bookingId: r.booking_id, adminReply: r.admin_reply, consentPublish: r.consent_publish, consentVersion: r.consent_version, consentedAt: r.consented_at, moderatedAt: r.moderated_at, moderatedBy: r.moderated_by, rejectionReason: r.rejection_reason, withdrawnAt: r.withdrawn_at, createdAt: r.created_at }),

  // PUBLIC view. A deliberately narrow allow-list rather than a deny-list: a
  // column added later is invisible to the public API until someone chooses to
  // expose it, instead of leaking by default. Note what is NOT here —
  // client_name, booking_id, submitter_hash, user_agent, withdrawal_token.
  publicReview: (r) => r && ({ id: r.id, name: r.display_name, rating: r.rating, comment: r.comment, eventType: r.event_type, eventDate: r.event_date, serviceId: r.service_id, isFeatured: r.is_featured, isVerified: r.is_verified, adminReply: r.admin_reply, createdAt: r.created_at }),
  // ADMIN view — includes the performance counters.
  banner: (r) => r && ({ id: r.id, type: r.type, name: r.name, message: r.message, ctaText: r.cta_text, ctaLink: r.cta_link, isActive: r.is_active, startDate: r.start_date, endDate: r.end_date, priority: r.priority, style: r.style, offerId: r.offer_id, views: r.views ?? 0, clicks: r.clicks ?? 0, ctr: r.ctr === null || r.ctr === undefined ? 0 : Number(r.ctr), createdAt: r.created_at }),

  // PUBLIC view. views/clicks/ctr are our own performance data and were being
  // shipped to every visitor through /api/banners. Allow-list, so a column
  // added later is not exposed by default.
  publicBanner: (r) => r && ({ id: r.id, type: r.type, message: r.message, ctaText: r.cta_text, ctaLink: r.cta_link, style: r.style, priority: r.priority, endDate: r.end_date, createdAt: r.created_at }),

  // Packages are real rows now, not JSONB array entries addressed by index.
  // `id` is the point: editing and deleting no longer depend on array position,
  // which is what made concurrent edits hit the wrong package.
  workItem: (r) => r && ({ id: r.id, reference: r.reference, title: r.title, summary: r.summary, category: r.category, deliveredOn: r.delivered_on, fee: r.fee === null || r.fee === undefined ? null : Number(r.fee), hours: r.hours === null || r.hours === undefined ? null : Number(r.hours), evidence: r.evidence, status: r.status, createdBy: r.created_by, acceptedBy: r.accepted_by, acceptedAt: r.accepted_at, rejectedReason: r.rejected_reason, invoiceRef: r.invoice_ref, invoicedAt: r.invoiced_at, paidAt: r.paid_at, notes: r.notes, locked: r.locked, createdAt: r.created_at }),

  trainingGuide: (r) => r && ({ id: r.id, slug: r.slug, title: r.title, intro: r.intro, icon: r.icon, audience: r.audience, steps: r.steps || [], displayOrder: r.display_order, isPublished: r.is_published, lastReviewedOn: r.last_reviewed_on, updatedBy: r.updated_by }),

  servicePackage: (r) => r && ({ id: r.id, serviceId: r.service_id, name: r.name, price: r.price === null || r.price === undefined ? null : Number(r.price), duration: r.duration, features: r.features || [], displayOrder: r.display_order, isActive: r.is_active, isPopular: r.is_popular, createdAt: r.created_at }),

  offer: (r) => r && ({ id: r.id, code: r.code, label: r.label, description: r.description, discountType: r.discount_type, discountValue: Number(r.discount_value), minAmount: r.min_amount === null ? null : Number(r.min_amount), appliesTo: r.applies_to || [], startsOn: r.starts_on, endsOn: r.ends_on, maxRedemptions: r.max_redemptions, timesRedeemed: r.times_redeemed, isActive: r.is_active, notes: r.notes, createdBy: r.created_by, createdAt: r.created_at }),
  booking: (r) => r && ({ id: r.id, bookingReference: r.booking_reference, name: r.name, email: r.email, phone: r.phone, eventDate: r.event_date, eventType: r.event_type, eventId: r.event_id, guestCount: r.guest_count, budget: r.budget, venue: r.venue, services: r.services, selectedPackage: r.selected_package, ticketQuantity: r.ticket_quantity, totalAmount: r.total_amount, status: r.status, notes: r.notes, specialRequests: r.event_details, source: r.source, channel: r.channel, respondedAt: r.responded_at, handledBy: r.handled_by, agreedAmount: r.agreed_amount === null || r.agreed_amount === undefined ? null : Number(r.agreed_amount), agreedAt: r.agreed_at, agreedBy: r.agreed_by,
    // The three timestamps. They are not interchangeable and the dashboard is
    // careful to say which is which: enquiredAt is when the client got in
    // touch, enteredAt is when one of us typed it in, createdAt is the row.
    // For a web enquiry all three are the same instant; for one entered from a
    // WhatsApp message in March they are not, and every arrival-rate figure
    // depends on not confusing them.
    enquiredAt: r.enquired_at || r.created_at, enteredAt: r.entered_at || r.created_at, entryMode: r.entry_mode || 'self-serve', entryChannel: r.entry_channel,
    // Multi-day plan. eventDate stays the FIRST day so every existing sort and
    // "in N days" figure is unchanged; eventEndDate is the last.
    eventSchedule: r.event_schedule || null, eventEndDate: r.event_end_date || r.event_date || null,
    contactPreference: r.contact_preference || null,
    createdAt: r.created_at }),
  employee: (r) => r && ({ id: r.id, name: r.name, role: r.role, phone: r.phone, email: r.email, hireDate: r.hire_date, status: r.status, totalEvents: r.total_events, avgRating: r.avg_rating, createdAt: r.created_at }),
  payroll: (r) => r && ({ id: r.id, employeeId: r.employee_id, employeeName: r.employee_name, eventName: r.event_name, eventDate: r.event_date, amount: r.amount, status: r.status, paymentDate: r.payment_date, rating: r.rating, bookingId: r.booking_id || null, createdAt: r.created_at }),
  poster: (r) => r && ({ id: r.id, title: r.title, imageUrl: r.image_url, caption: r.caption, isActive: r.is_active, startDate: r.start_date, endDate: r.end_date, displayOrder: r.display_order, mediaType: r.media_type || 'image', storagePath: r.storage_path, thumbUrl: r.thumb_url, thumbPath: r.thumb_path, mimeType: r.mime_type, fileSize: r.file_size, width: r.width, height: r.height, createdAt: r.created_at }),
  // The homepage needs enough to render the poster and nothing else. storage_path
  // is internal plumbing — it names an object in our bucket, and publishing it
  // invites people to probe paths we never intended to expose.
  // createdAt/endDate are published deliberately: the homepage marks an
  // announcement as NEW and says when an offer closes. Both are facts about the
  // announcement itself, which is public by definition — unlike storage_path.
  publicPoster: (r) => r && ({ id: r.id, title: r.title, imageUrl: r.image_url, caption: r.caption, mediaType: r.media_type || 'image', thumbUrl: r.thumb_url, width: r.width, height: r.height, endDate: r.end_date, createdAt: r.created_at }),
  notification: (r) => r && ({ id: r.id, type: r.type, title: r.title, message: r.message, isRead: r.is_read, referenceId: r.reference_id, referenceTable: r.reference_table, createdAt: r.created_at }),
  setting: (r) => r && ({ id: r.id, key: r.key, value: r.value, description: r.description, updatedAt: r.updated_at }),
};

// ==================== DB CONVERTERS (API camelCase → DB snake_case) ====================
// `isUpdate` keeps accumulated counters out of UPDATE payloads. The dashboard
// edit form does not round-trip booking_count, so including it on update reset
// every event's booking count to 0 on each save.
// seats_left is bounded by total_seats at the point of writing, because every
// figure built on top of it assumes the two are consistent.
//
// They were not. Live rows had total_seats 100 against seats_left 120 and 200 —
// total_seats defaults to 100 in the schema, so any event created without that
// field acquired a capacity smaller than its own remaining seats. "Tickets sold"
// is derived as total - left, so the dashboard reported -130 tickets sold and
// KES -435,000 of revenue generated, and the sold-out and percentage-sold
// indicators were meaningless. The dashboard's own edit form then re-derived
// seats_left from that negative figure, so saving an unrelated field carried the
// drift forward instead of correcting it.
//
// Clamping here fixes it for every writer at once, and a save from the dashboard
// now repairs a drifted row rather than perpetuating it.
function clampSeats(totalSeats, seatsLeft) {
  const total = Number.isFinite(+totalSeats) ? Math.max(0, Math.trunc(+totalSeats)) : null;
  const rawLeft = seatsLeft === undefined || seatsLeft === null || seatsLeft === '' ? total : +seatsLeft;
  if (total === null) return { total, left: Number.isFinite(rawLeft) ? Math.max(0, Math.trunc(rawLeft)) : null };
  const left = Number.isFinite(rawLeft) ? Math.trunc(rawLeft) : total;
  // Never below zero (an oversold event reads as sold out, not as negative
  // stock) and never above capacity (which is what produced negative sales).
  return { total, left: Math.min(Math.max(left, 0), total) };
}

function toEventDB(b, isUpdate = false) {
  const { total, left } = clampSeats(b.totalSeats, b.seatsLeft);
  const row = { title: b.title, date: b.date, venue: b.venue, price: b.price || 0, total_seats: total, seats_left: left, description: b.description, image: b.image, status: b.status || 'published', is_active: b.isActive !== false };
  if (!isUpdate) row.booking_count = b.bookingCount || 0;
  return row;
}
// isUpdate builds a PATCH-shaped row: only the keys actually present in the
// body are written. The previous version always sent every column, so a PUT
// that did not carry `features` overwrote them with [] — which is how ten
// services ended up in production with no features and no FAQs while the
// public pages quietly served hardcoded copies of both.
function toServiceDB(b, isUpdate = false) {
  const row = {};
  const put = (col, val, present) => { if (!isUpdate || present) row[col] = val; };

  put('name', b.name, b.name !== undefined);
  put('slug', b.slug || String(b.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      b.slug !== undefined || b.name !== undefined);
  put('category', b.category, b.category !== undefined);
  put('icon', b.icon, b.icon !== undefined);
  put('short_desc', b.shortDesc, b.shortDesc !== undefined);
  put('long_desc', b.longDesc, b.longDesc !== undefined);
  put('image', b.mainImage || b.image, b.mainImage !== undefined || b.image !== undefined);
  put('is_active', b.isActive !== false, b.isActive !== undefined);
  put('display_order', b.displayOrder || 0, b.displayOrder !== undefined);
  put('features', b.features || [], b.features !== undefined);
  put('faqs', b.faqs || [], b.faqs !== undefined);

  // Packages live in service_packages now. Writing the JSONB column here would
  // resurrect the old copy every time a service was saved and give two
  // conflicting sources of truth for the same prices.
  if (b.priceDisplay !== undefined) {
    row.price_display = ['from', 'range', 'on_request'].includes(b.priceDisplay) ? b.priceDisplay : 'from';
  }
  if (b.budgetNote !== undefined) row.budget_note = b.budgetNote?.trim() || null;

  return row;
}
// Gallery rows are written from two places (create-after-upload, and the edit
// form), so the shape lives in one function. `isUpdate` omits keys the edit
// form does not round-trip, so saving a caption cannot blank the storage
// bookkeeping — the same class of bug that used to zero events.booking_count.
function toGalleryDB(b, isUpdate = false) {
  const row = {
    title:         String(b.title || '').trim(),
    category:      b.category || 'General',
    type:          b.type === 'video' ? 'video' : 'image',
    service_slug:  b.serviceSlug || null,
    is_featured:   b.isFeatured === true,
    display_order: Number.isFinite(+b.displayOrder) ? +b.displayOrder : 0,
    // alt_text falls back to the title: an imperfect description still beats an
    // empty alt attribute for anyone using a screen reader.
    alt_text:      (b.altText || b.title || '').trim() || null,
    caption:       b.caption?.trim() || null,
    event_date:    b.eventDate || null,
    thumb_url:     b.thumbUrl || null,
  };
  if (b.isPublished !== undefined) row.is_published = b.isPublished !== false;

  // Storage bookkeeping only moves when a file is actually attached — either on
  // create, or on an edit that replaces the image.
  if (b.imageUrl)    row.image_url    = b.imageUrl;
  if (b.storagePath) row.storage_path = b.storagePath;
  // Links the row to the media pipeline. Set only by the new upload path; the
  // 42 legacy rows pointing at /IMAGES/ and the 2 on Supabase Storage keep
  // asset_id NULL and keep rendering from image_url exactly as before.
  if (b.assetId)     row.asset_id     = b.assetId;
  if (b.mimeType)    row.mime_type    = b.mimeType;
  if (Number.isFinite(+b.fileSize)) row.file_size = +b.fileSize;
  if (Number.isFinite(+b.width))    row.width     = +b.width;
  if (Number.isFinite(+b.height))   row.height    = +b.height;

  if (!isUpdate && !row.is_published) row.is_published = false;
  return row;
}
// Same pattern as toEventDB: views/clicks/ctr are accumulated by the site, not
// supplied by the edit form. Sending them on UPDATE wiped a banner's entire
// performance history every time someone fixed a typo.
function toBannerDB(b, isUpdate = false) {
  const row = { type: b.type || 'banner', name: b.name, message: b.message, cta_text: b.ctaText, cta_link: b.ctaLink, is_active: b.isActive !== false, start_date: b.startDate || null, end_date: b.endDate || null, priority: b.priority || 0 };
  // views/clicks are seeded to 0 on create only, so an edit cannot wipe a
  // banner's accumulated performance history.
  //
  // ctr is NOT set here any more: as of the 2026-07-31 migration it is a
  // GENERATED ALWAYS column derived from views and clicks, and Postgres rejects
  // any attempt to write one ("cannot insert a non-DEFAULT value into column").
  // Leaving it in this payload broke every banner create.
  if (!isUpdate) { row.views = 0; row.clicks = 0; }
  return row;
}
function toEmployeeDB(b) {
  return { name: b.name, role: b.role, phone: b.phone, email: b.email, hire_date: b.hireDate, status: b.status || 'active', total_events: b.totalEvents || 0, avg_rating: b.avgRating || 0 };
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function toPayrollDB(b) {
  const row = { employee_id: b.employeeId, employee_name: b.employeeName, event_name: b.eventName, event_date: b.eventDate, amount: b.amount, status: b.status || 'pending', payment_date: b.status === 'paid' ? (b.paymentDate || new Date().toISOString().split('T')[0]) : null, rating: b.rating || 0 };
  // The job this crew payment was for (2026-12-10_incidents_and_losses.sql).
  // Free-text event names could never be matched to a booking, so crew cost
  // could not be set against the job that earned the money. Only written when
  // the dashboard sends it, so an older client cannot blank an existing link.
  if (b.bookingId !== undefined) row.booking_id = UUID_RE.test(b.bookingId || '') ? b.bookingId : null;
  return row;
}

// Update employee stats after payroll changes
async function syncEmployeeStats(employeeId) {
  if (!employeeId) return;
  const { data } = await supabase.from('payroll').select('rating').eq('employee_id', employeeId).gt('rating', 0);
  if (!data) return;
  const avg = data.length ? data.reduce((s, p) => s + p.rating, 0) / data.length : 0;
  await supabase.from('employees').update({ total_events: data.length, avg_rating: parseFloat(avg.toFixed(1)) }).eq('id', employeeId);
}

// Database failures answered as themselves rather than as "something went wrong
// at 500". A malformed id is the caller's mistake and deserves a 400; a missing
// row is a 404; a foreign key that will not let go is a 409. Sending 500 for all
// three told the dashboard the server was broken when it was not, and told a
// monitor to page someone over a typed URL.
//
// The raw Postgres text is kept only for the cases we recognise and have phrased
// for a person. Anything unmapped is genuinely unexpected, so it is logged in
// full and answered generically — internal column names and query fragments are
// not the client's business, and were previously echoed verbatim.
const PG_ERROR_MAP = {
  '22P02': { status: 400, message: 'That identifier is not valid.' },                    // invalid text representation
  '22003': { status: 400, message: 'That number is out of range.' },                     // numeric_value_out_of_range
  '22007': { status: 400, message: 'That date is not valid.' },                          // invalid_datetime_format
  '23502': { status: 400, message: 'A required field is missing.' },                     // not_null_violation
  '23503': { status: 409, message: 'Other records still reference this item, so it cannot be removed.' },
  '23505': { status: 409, message: 'That value is already in use.' },
  '23514': { status: 400, message: 'One of the values breaks a rule the database enforces.' },
  'PGRST116': { status: 404, message: 'Not found.' },                                    // no rows for .single()
};

function handleError(res, error, status = 500) {
  console.error(error);
  const mapped = PG_ERROR_MAP[error?.code];
  if (mapped && status === 500) {
    return res.status(mapped.status).json({ error: mapped.message });
  }
  // Callers that pass an explicit status have already phrased the message.
  if (status !== 500) {
    return res.status(status).json({ error: error?.message || 'An error occurred' });
  }
  return res.status(500).json({ error: 'Something went wrong on our side. Please try again.' });
}

// Postgres `services` is text[]. Accept an array, a comma-joined string, or
// null, and always hand Postgres a real array — a bare string is rejected as a
// malformed array literal.
function toTextArray(value) {
  if (value == null || value === '') return null;
  const arr = Array.isArray(value) ? value : String(value).split(',');
  const cleaned = arr.map(v => String(v).trim()).filter(Boolean);
  return cleaned.length ? cleaned : null;
}

// Metadata columns that are nice to have but must never cost us a write.
// If the database has not been migrated yet, dropping these is far better than
// failing — an enquiry is revenue, a missing `source` is not.
//
// `notes` is deliberately NOT in this list. It carries text a human typed, so
// dropping it would report success while discarding their work. That must fail
// loudly instead — see the notes route below.
const DROPPABLE_BOOKING_COLUMNS = ['channel', 'event_details', 'source', 'responded_at', 'handled_by',
  // Provenance columns from 2026-08-30_booking_provenance.sql. Droppable for
  // the same reason as the rest: until that migration is applied, a deploy
  // that writes them would reject every enquiry. Losing the provenance of a
  // booking is a bad day; losing the booking is a lost customer.
  'enquired_at', 'entered_at', 'entry_mode', 'entry_channel',
  // Multi-day schedule from 2026-12-10_multi_day_events.sql. If it is missing
  // the enquiry still saves and the POST handler writes the schedule into the
  // client's notes instead, so the dates are never lost.
  'event_schedule', 'event_end_date', 'contact_preference'];

// Run a bookings write, retrying without any droppable column the live schema
// is missing. This is the exact failure that silently swallowed every booking
// before 2026-07-27: server.js wrote a column that did not exist, PostgREST
// returned PGRST204, and the enquiry was lost. Now we degrade and log loudly.
async function resilientBookingWrite(run, payload) {
  let body = { ...payload };

  for (let attempt = 0; attempt <= DROPPABLE_BOOKING_COLUMNS.length; attempt++) {
    const { data, error } = await run(body);
    if (!error) return { data, error: null };

    // PGRST204 = column not found in PostgREST's schema cache.
    const missing = error.code === 'PGRST204' &&
      DROPPABLE_BOOKING_COLUMNS.find(c => (error.message || '').includes(`'${c}'`));

    if (!missing || !(missing in body)) return { data: null, error };

    console.error(
      `[SCHEMA DRIFT] bookings.${missing} is missing from the database. ` +
      `Retrying without it. Run database/migrations/2026-07-27_final_audit_cleanup.sql to fix.`
    );
    delete body[missing];
  }

  return { data: null, error: new Error('Booking write failed after dropping optional columns') };
}

const insertBooking = (row) =>
  resilientBookingWrite(b => supabase.from('bookings').insert(b).select().single(), row);

// maybeSingle so an update against an id that no longer exists comes back as
// `data: null` rather than a PostgREST coercion error. The callers already
// answer 404 on a null row; with .single() that branch was unreachable and the
// dashboard was shown "Internal server error" for an enquiry someone had
// already deleted in another tab.
const updateBooking = (id, patch) =>
  resilientBookingWrite(b => supabase.from('bookings').update(b).eq('id', id).select().maybeSingle(), patch);

// ==================== MARKETING ====================

// Anything that lands in an href. cta_link was assigned straight to
// element.href on the homepage with no validation, so a javascript: URL would
// have executed on click. Enforced here AND by a CHECK constraint, because the
// database is the one place every write path has to pass through.
const UNSAFE_URL_SCHEME = /^\s*(javascript|data|vbscript|file):/i;

function isSafeCtaLink(url) {
  if (!url) return true;                                  // empty falls back to /book
  if (UNSAFE_URL_SCHEME.test(url)) return false;
  // Allow site-relative paths, anchors, and explicit http(s)/tel/mailto.
  return /^(\/|#|https?:\/\/|tel:|mailto:)/i.test(url.trim());
}

// Impression and click reporting is public and unauthenticated, so it is the
// easiest thing on the site to inflate. A per-IP ceiling keeps a bored visitor
// (or a broken retry loop) from turning CTR into fiction. It cannot stop a
// determined attacker — but the number is for the marketer's own decisions, not
// for billing, so cheap mitigation is the right trade.
const bannerMetricLimiter = rateLimit({
  windowMs: 60 * 1000, max: 30,
  message: { error: 'Too many requests.' },
  standardHeaders: true, legacyHeaders: false,
});

// Code entry is a guessing surface: without a limit, someone could brute-force
// short codes to find an unpublished discount.
const offerCheckLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, max: 20,
  message: { error: 'Too many code attempts. Please try again shortly.' },
  standardHeaders: true, legacyHeaders: false,
});

function normaliseCode(code) {
  return String(code || '').trim().toUpperCase().slice(0, 40);
}

// Resolve a code to a usable offer, or to a reason it cannot be used.
//
// Every rejection says which rule failed, because "invalid code" for an expired
// promotion sends the client to the phone convinced the site is broken.
async function resolveOffer(rawCode, { amount, services } = {}) {
  const code = normaliseCode(rawCode);
  if (!code) return { ok: false, reason: 'Enter a promo code.' };

  const today = new Date().toISOString().split('T')[0];

  // Matched case-insensitively, same as the unique index, so "aug10" finds
  // "AUG10". ilike with no wildcards is an equality match.
  const { data: offer } = await supabase.from('offers')
    .select('*').ilike('code', code).maybeSingle();

  if (!offer)            return { ok: false, reason: 'That code is not recognised.' };
  if (!offer.is_active)  return { ok: false, reason: 'That offer is no longer running.' };
  if (offer.starts_on > today) {
    return { ok: false, reason: `That offer starts on ${offer.starts_on}.` };
  }
  if (offer.ends_on && offer.ends_on < today) {
    return { ok: false, reason: 'That offer has expired.' };
  }
  if (offer.max_redemptions !== null && offer.times_redeemed >= offer.max_redemptions) {
    return { ok: false, reason: 'That offer has been fully claimed.' };
  }
  if (offer.min_amount !== null && amount !== undefined && amount !== null && Number(amount) < Number(offer.min_amount)) {
    return { ok: false, reason: `That code applies to bookings from KES ${Number(offer.min_amount).toLocaleString('en-KE')}.` };
  }
  if (Array.isArray(offer.applies_to) && offer.applies_to.length && Array.isArray(services) && services.length) {
    const overlap = offer.applies_to.some(s => services.includes(s));
    if (!overlap) return { ok: false, reason: 'That code does not apply to the services selected.' };
  }
  return { ok: true, offer };
}

// What the discount is worth. Returned to the client so the form can show it,
// and snapshotted onto the redemption row so later edits to the offer cannot
// rewrite history.
function describeDiscount(offer, amount) {
  const value = Number(offer.discount_value);
  if (offer.discount_type === 'percent') {
    return {
      label: `${value}% off`,
      amountOff: amount ? Math.round((Number(amount) * value) / 100) : null,
    };
  }
  return { label: `KES ${value.toLocaleString('en-KE')} off`, amountOff: value };
}

// ==================== REVIEWS ====================
const crypto = require('crypto');

// The exact wording a reviewer agrees to, versioned. Stored per review so we
// can always answer "what was this person actually told?" — a consent record
// that does not capture the terms consented to is not much of a record.
// Bump the version whenever the wording changes; never edit a version in place.
const CONSENT_VERSION = '2026-07-29.v1';
const CONSENT_NOTICE = [
  'Your review, your star rating and your chosen display name will be shown publicly on the Lawie Sounds website.',
  'By default we show your first name and last initial (for example, "Sarah K."). You can choose to show your full name instead.',
  'We do not publish your phone number, email address or booking reference. They are never shown to anyone but Lawie Sounds staff.',
  'Your review is checked by a person before it appears. We may reply to it publicly.',
  'You can withdraw your review at any time using the private link we give you after you submit. Withdrawing removes it from the website immediately.',
].join(' ');

const REVIEW_PAGE_SIZE = 12;
const REVIEW_MAX_PAGE  = 50;
const REVIEW_MIN_COMMENT = 10;
const REVIEW_MAX_COMMENT = 1500;

// One device, three reviews an hour. Generous for a couple submitting separately
// from the same wifi; useless for a script.
//
// skipFailedRequests matters more than it looks: without it, a rejected
// validation attempt burns one of the three, so a client who mistypes their
// rating twice and forgets the consent box once is locked out for an hour
// having never successfully said anything. Only submissions that actually
// created a review should count. Bots hammering invalid payloads are still
// cheap to reject and still capped by the global 300/15min limiter.
const reviewLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: parseInt(process.env.REVIEW_RATE_LIMIT, 10) || 3,
  skipFailedRequests: true,
  message: { error: 'You have submitted several reviews recently. Please try again later, or call us on +254 703 925 826.' },
  standardHeaders: true, legacyHeaders: false,
});

// Abuse signal without an identifier. We keep a salted hash of the IP so we can
// see "this submitter again" — we cannot turn it back into an address, and it is
// useless to anyone who obtains the database without the salt.
function hashSubmitter(ip) {
  if (!ip) return null;
  const salt = process.env.REVIEW_HASH_SALT || process.env.JWT_SECRET || 'lawie-fallback-salt';
  return crypto.createHmac('sha256', salt).update(String(ip)).digest('hex').slice(0, 32);
}

// `channel` records which page drove an enquiry. It is deliberately an OPEN
// set — 'booking-form', 'service:<slug>+<slug>', 'album:<uuid>' — because
// constraining it would mean a migration every time a new surface starts
// earning enquiries, and the attribution would silently be lost in the
// meantime.
//
// Open is not the same as unvalidated. The value reaches the dashboard and
// groups rows in the analytics functions, and since P4 it can be set from a URL
// parameter, so it is bounded to a prefix:suffix shape of sane length. Anything
// else becomes the default: an enquiry attributed to nothing is a small loss,
// an enquiry that puts arbitrary text on the owner's screen is not.
const CHANNEL_SHAPE = /^[a-z][a-z0-9-]{0,20}(:[A-Za-z0-9_+:.-]{1,120})?$/;

function safeChannel(value) {
  const channel = String(value || '').trim();
  if (!channel) return 'booking-form';
  if (!CHANNEL_SHAPE.test(channel)) {
    console.warn(`[BOOKINGS] ignoring malformed channel ${JSON.stringify(channel.slice(0, 60))}`);
    return 'booking-form';
  }
  return channel;
}

// Data minimisation applied at the point of storage, not at the point of
// display: the reduced form is what gets written to display_name, so the public
// API cannot accidentally leak the full name later.
function toDisplayName(fullName, showFull) {
  const name  = String(fullName || '').trim().replace(/\s+/g, ' ');
  if (!name) return 'A client';
  if (showFull) return name.slice(0, 80);

  const parts = name.split(' ');
  if (parts.length === 1) return parts[0].slice(0, 40);
  const initial = parts[parts.length - 1][0];
  return `${parts[0].slice(0, 40)} ${initial.toUpperCase()}.`;
}

function newWithdrawalToken() {
  return crypto.randomBytes(24).toString('base64url');
}

// A review referencing a real booking earns a "Verified client" badge. The
// reference is matched then discarded from the response — we store the booking
// id, never echo it back, and never publish it.
async function matchBooking(reference) {
  if (!reference) return null;
  const ref = String(reference).trim().toUpperCase();
  if (!/^LS-\d{4}-[A-Z0-9]{6}$/.test(ref)) return null;
  const { data } = await supabase.from('bookings')
    .select('id').eq('booking_reference', ref).maybeSingle();
  return data?.id || null;
}

function reviewPageParams(query) {
  const limit  = Math.min(Math.max(parseInt(query.limit, 10) || REVIEW_PAGE_SIZE, 1), REVIEW_MAX_PAGE);
  const offset = Math.max(parseInt(query.offset, 10) || 0, 0);
  return { limit, offset };
}

// ==================== GALLERY ====================
const GALLERY_BUCKET = 'gallery';

// Mirrors the bucket's allowed_mime_types. Checked here too so a bad upload is
// rejected before we mint a token, with a message the manager can act on,
// rather than failing opaquely at the Storage API.
const GALLERY_MIME = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
  'image/gif':  'gif', 'image/avif': 'avif',
  'video/mp4':  'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
};
const GALLERY_MAX_BYTES = 50 * 1024 * 1024;   // matches bucket file_size_limit
const GALLERY_PAGE_SIZE = 24;
const GALLERY_MAX_PAGE  = 100;

// Clamp pagination. An uncapped ?limit is a free denial-of-service: the old
// endpoint had no limit at all and shipped every row to every visitor.
function pageParams(query, fallback = GALLERY_PAGE_SIZE) {
  const limit  = Math.min(Math.max(parseInt(query.limit, 10) || fallback, 1), GALLERY_MAX_PAGE);
  const offset = Math.max(parseInt(query.offset, 10) || 0, 0);
  return { limit, offset };
}

// Storage keys must be ASCII-safe. Titles are free text from a human, and the
// live data already contains spaces and ampersands ("Power & Lighting"), which
// would otherwise produce keys that need escaping at every use site.
function storageKey(title, mime, prefix = '') {
  const ext  = GALLERY_MIME[mime] || 'bin';
  const stem = String(title || 'item').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'item';
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}${new Date().getFullYear()}/${stem}-${Date.now().toString(36)}${rand}.${ext}`;
}

// Posters share the gallery bucket under their own prefix rather than getting a
// bucket of their own. The bucket already has the right MIME allow-list, the
// right 50 MB ceiling and a proven public-read policy; a second bucket would
// duplicate all three and add a new policy surface for no functional gain.
// Listings are driven by the posters table, never by enumerating the bucket, so
// the two sets never mix.
const POSTER_PREFIX = 'posters/';

// Validate a gallery write. Returns a field->message map the dashboard renders
// inline, so the manager sees which input is wrong instead of "Save Failed".
async function validateGallery(body, { requireImage }) {
  const errors = {};
  const title = String(body.title || '').trim();

  if (title.length < 2)   errors.title = 'Give this photo a title (at least 2 characters).';
  if (title.length > 160) errors.title = 'Title is too long (max 160 characters).';

  if (requireImage && !body.imageUrl) errors.imageUrl = 'Upload a file before saving.';

  if (body.type && !['image', 'video'].includes(body.type)) {
    errors.type = 'Type must be image or video.';
  }
  // A video with no poster makes the grid download video bytes just to paint a
  // thumbnail — the single biggest cost on a gallery page.
  if (body.type === 'video' && requireImage && !body.thumbUrl) {
    errors.thumbUrl = 'A video needs a poster image so the gallery grid stays fast.';
  }
  if (body.eventDate && !/^\d{4}-\d{2}-\d{2}$/.test(body.eventDate)) {
    errors.eventDate = 'Invalid date.';
  }
  if (body.caption && String(body.caption).length > 500) {
    errors.caption = 'Caption is limited to 500 characters.';
  }

  // Category is a foreign key now. Catch it here so the manager gets a readable
  // message instead of a raw Postgres FK violation.
  if (body.category) {
    const { data: cat } = await supabase
      .from('gallery_categories').select('slug').eq('slug', body.category).maybeSingle();
    if (!cat) errors.category = `Unknown category "${body.category}".`;
  }
  if (body.serviceSlug) {
    const { data: svc } = await supabase
      .from('services').select('slug').eq('slug', body.serviceSlug).maybeSingle();
    if (!svc) errors.serviceSlug = `Unknown service "${body.serviceSlug}".`;
  }
  return errors;
}

// Remove a Storage object, tolerating failure. Legacy rows point at repo-static
// files under /IMAGES/ and have no storage_path — those must never be touched.
async function removeGalleryObject(storagePath) {
  if (!storagePath) return;
  const { error } = await supabase.storage.from(GALLERY_BUCKET).remove([storagePath]);
  if (error) console.error(`[GALLERY] orphaned object ${storagePath}: ${error.message}`);
}

class MediaDeletionError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function permanentlyDeleteMediaAsset(assetId) {
  const { data: asset, error: assetError } = await supabase
    .from('media_assets')
    .select('id, kind, master_bucket, master_key')
    .eq('id', assetId)
    .maybeSingle();
  if (assetError) throw assetError;
  if (!asset) return false;

  const { data: renditions, error: renditionsError } = await supabase
    .from('media_renditions')
    .select('bucket, key')
    .eq('asset_id', assetId);
  if (renditionsError) throw renditionsError;

  const { data: started, error: startError } = await supabase.rpc('begin_media_asset_deletion', {
    p_asset: assetId,
  });
  if (startError?.code === '55P03') {
    throw new MediaDeletionError(startError.message, 409);
  }
  if (startError) throw startError;
  if (!started) return false;

  const { data: latestRenditions, error: latestRenditionsError } = await supabase
    .from('media_renditions')
    .select('bucket, key')
    .eq('asset_id', assetId);
  if (latestRenditionsError) throw latestRenditionsError;

  const objects = new Map();
  const addObject = (bucket, key) => {
    if (bucket && key) objects.set(`${bucket}\u0000${key}`, { bucket, key });
  };
  addObject(asset.master_bucket, asset.master_key);
  for (const rendition of [...(renditions || []), ...(latestRenditions || [])]) {
    addObject(rendition.bucket, rendition.key);
  }

  const derivativeBucket = media.config().derivatives;
  const expectedRenditions = asset.kind === 'video'
    ? [['poster', 'webp'], ['preview', 'mp4']]
    : [['thumb', 'webp'], ['card', 'webp'], ['web', 'webp']];
  for (const [variant, format] of expectedRenditions) {
    addObject(derivativeBucket, media.renditionKey(assetId, variant, format));
  }

  const results = await Promise.allSettled(
    [...objects.values()].map(({ bucket, key }) => media.deleteObjectPermanently(bucket, key))
  );
  const failures = results.filter(result => result.status === 'rejected');
  if (failures.length) {
    console.error(`[MEDIA] could not delete ${failures.length} S3 object(s) for ${assetId}:`,
      failures.map(result => result.reason?.message || String(result.reason)));
    throw new MediaDeletionError(
      'Some S3 objects or versions could not be deleted. Check the API storage permissions, then retry.',
      502
    );
  }

  const { error: finishError } = await supabase.rpc('finish_media_asset_deletion', {
    p_asset: assetId,
  });
  if (finishError) throw finishError;
  return true;
}

function respondToMediaDeletionError(res, error) {
  if (error instanceof MediaDeletionError) {
    return res.status(error.status).json({ error: error.message });
  }
  return handleError(res, error);
}

// WhatsApp admin alerts use Meta's Cloud API. Since alerts can arrive outside a
// 24-hour customer-service window, the configured template must be approved and
// each admin recipient must have opted in to receive these messages.
let warnedNoWhatsApp = false;

function whatsAppRecipients() {
  const phones = String(process.env.ADMIN_PHONE || '')
    .split(',').map(p => p.trim().replace(/[^\d+]/g, '')).filter(Boolean);
  return phones;
}

async function notifyAdmin(message) {
  const recipients = whatsAppRecipients();
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const templateName = process.env.WHATSAPP_TEMPLATE_NAME;
  const apiVersion = process.env.WHATSAPP_API_VERSION || 'v27.0';

  if (!recipients.length || !accessToken || !phoneNumberId || !templateName) {
    if (!warnedNoWhatsApp) {
      warnedNoWhatsApp = true;
      console.warn(
        '[WHATSAPP] Admin recipient or Meta Cloud API settings are missing, so enquiries are ' +
        'only visible inside the admin dashboard. Set both in the Vercel project ' +
        'settings so new enquiries reach WhatsApp the moment they arrive.'
      );
    }
    return;
  }
  if (!/^v\d+\.\d+$/.test(apiVersion)) {
    console.error('[WHATSAPP] WHATSAPP_API_VERSION must look like v27.0.');
    return;
  }

  // Must be awaited: Vercel can freeze the function after the response. A
  // failed recipient must not prevent other admins from receiving the alert.
  await Promise.allSettled(recipients.map(async (phone) => {
    try {
      const response = await fetch(
        `https://graph.facebook.com/${apiVersion}/${encodeURIComponent(phoneNumberId)}/messages`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            to: phone,
            type: 'template',
            template: {
              name: templateName,
              language: { code: process.env.WHATSAPP_TEMPLATE_LANGUAGE || 'en_US' },
              components: [{
                type: 'body',
                parameters: [{ type: 'text', text: String(message).slice(0, 900) }],
              }],
            },
          }),
          signal: AbortSignal.timeout(5000),
        }
      );
      if (!response.ok) throw new Error(`Meta API returned HTTP ${response.status}`);
    } catch (e) {
      console.error(`WhatsApp admin alert failed for ${phone} (non-fatal):`, e.message);
    }
  }));
}

// Create an in-app notification record (fire-and-forget)
async function createNotification(type, title, message, referenceId, referenceTable) {
  try {
    await supabase.from('notifications').insert({ type, title, message, reference_id: referenceId || null, reference_table: referenceTable || null });
  } catch (e) {}
}

// ==================== PUBLIC ROUTES ====================

// Let Vercel's CDN answer public reads instead of this function.
//
// Measured against production before adding this: a single homepage visit made
// five API calls, every one of them a cache MISS with max-age=0, so every
// visitor cost five serverless invocations and five Postgres round trips. At
// the traffic this site is being built for that is a quarter of a million
// database queries to serve the same handful of rows.
//
// s-maxage applies to the CDN only; the browser is told nothing, so a visitor
// who refreshes still gets a fresh check. stale-while-revalidate lets the edge
// serve the slightly-old copy instantly while it fetches a new one behind the
// scenes, so nobody ever waits for the database.
//
// The cost is that an admin change takes up to a minute to appear publicly.
// That is the right trade for services, gallery, reviews and banners, none of
// which change more than a few times a week. Anything personal, anything behind
// auth, and anything the admin needs to see immediately is never cached.
function publicCache(seconds = 60, swr = 300) {
  return (_req, res, next) => {
    res.set('Cache-Control', `public, s-maxage=${seconds}, stale-while-revalidate=${swr}`);
    // Without this the CDN would store one copy regardless of Origin, so an
    // Access-Control-Allow-Origin granted to one caller could be replayed to
    // every other. The site's own pages are same-origin and unaffected either
    // way, but a cache that mixes CORS answers is a bug waiting for the first
    // cross-origin consumer.
    res.vary('Origin');
    next();
  };
}

app.get('/health',     (_, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));
app.get('/api/health', (_, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));
// Tells the login page whether env vars are configured (never reveals values)
app.get('/api/admin/auth/config', (_, res) => res.json({
  adminConfigured:   !!(process.env.ADMIN_USERNAME && process.env.ADMIN_PASSWORD),
  managerConfigured: !!(process.env.MANAGER_USERNAME && process.env.MANAGER_PASSWORD),
}));

// Services (active only — full data so service-detail pages render correctly)
// 30s at the CDN rather than 60, with a shorter stale window: this is the
// pricing surface, and the gap between the owner changing a price and a
// visitor seeing it is the one delay on this site with money attached to it.
// Pages also re-check when the visitor returns to the tab (LS.onReturn).
app.get('/api/services', publicCache(30, 60), async (req, res) => {
  const { data, error } = await supabase.from('services').select('*').eq('is_active', true).order('display_order');
  if (error) return handleError(res, error);

  // One query for every service's packages rather than one per service — the
  // services list page needs the cheapest package to show "Starting from KES X",
  // and that price is the single most important thing missing from the site.
  const { data: pkgs } = await supabase.from('service_packages')
    .select('*').eq('is_active', true).order('display_order');

  const byService = (pkgs || []).reduce((acc, p) => {
    (acc[p.service_id] ||= []).push(p);
    return acc;
  }, {});

  res.json({
    success: true,
    // applyPriceDisplay decides what actually leaves the server. Under
    // 'on_request' the numbers are stripped from the payload rather than hidden
    // by the page.
    data: data.map(s => ({ ...map.service(s), ...applyPriceDisplay(s, byService[s.id] || []) })),
  });
});

// Single service by slug or UUID (for service-detail.html)
app.get('/api/services/:slug', publicCache(30, 60), async (req, res) => {
  const { slug } = req.params;
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(slug);
  const { data, error } = await supabase.from('services').select('*')
    .eq(isUuid ? 'id' : 'slug', slug).eq('is_active', true).single();
  if (error || !data) return res.status(404).json({ error: 'Service not found' });
  // Also fetch approved reviews for this service
  // display_name, not client_name: the service page is public, so it gets the
  // minimised identity like every other public surface.
  const { data: reviews } = await supabase.from('reviews')
    .select('id,display_name,rating,comment,event_type,event_date,is_verified,is_featured,admin_reply,created_at')
    .eq('status', 'published').eq('service_id', data.id)
    .order('is_featured', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false }).limit(6);
  // Fetch gallery images linked to this service (by service_slug field if set, else by slug match)
  // service_slug was NULL on every gallery row until the 2026-07-28 migration
  // backfilled it, so this block silently returned nothing on every request.
  const { data: gallery } = await supabase
    .from('gallery')
    .select('id,title,category,type,image_url,alt_text,width,height,thumb_url,asset_id')
    .eq('service_slug', data.slug)
    .eq('is_published', true)
    .order('display_order', { ascending: true })
    .order('created_at', { ascending: false })
    .limit(12);
  // The service page's gallery is the strongest proof this business has that it
  // can do the job, so it gets renditions too rather than falling back to the
  // full-size image_url the way it did before the media pipeline.
  await attachAssets(gallery || [], { publicMedia: true });
  // Packages come from service_packages now. Served under the same `packages`
  // key and the same shape the pages already read, so the public frontend needs
  // no change and the JSONB column can be retired without a flag day.
  const { data: pkgs } = await supabase.from('service_packages')
    .select('*').eq('service_id', data.id).eq('is_active', true)
    .order('display_order').order('price', { ascending: true, nullsFirst: false });

  res.json({
    success: true,
    data: {
      ...map.service(data),
      ...applyPriceDisplay(data, pkgs || []),
      reviews: (reviews || []).map(map.publicReview),
      gallery: (gallery || []).map(map.gallery),
    },
  });
});

// Events (upcoming active)
app.get('/api/events', publicCache(60), async (req, res) => {
  const { data, error } = await supabase.from('events').select('*').eq('is_active', true).order('date');
  if (error) return handleError(res, error);
  res.json({ success: true, data: data.map(map.event) });
});

// Category taxonomy with live counts. Single source of truth: the public page
// and the dashboard both read this, so their category lists can no longer drift
// apart the way they had (live data used Audio/Media/Visual, the dashboard
// offered Weddings/Ruracio/Parties — only one value overlapped).
app.get('/api/gallery/categories', publicCache(300), async (req, res) => {
  const { data: cats, error } = await supabase
    .from('gallery_categories').select('*').eq('is_active', true).order('display_order');
  if (error) return handleError(res, error);

  const { data: rows } = await supabase
    .from('gallery').select('category').eq('is_published', true);

  const counts = (rows || []).reduce((acc, r) => (acc[r.category] = (acc[r.category] || 0) + 1, acc), {});
  res.json({
    success: true,
    // Empty categories are noise on a filter bar — a pill that always yields
    // "nothing here" is a dead end the visitor has to discover by tapping it.
    data: cats.filter(c => counts[c.slug]).map(c => ({ ...map.galleryCategory(c), count: counts[c.slug] })),
    meta: { total: Object.values(counts).reduce((a, b) => a + b, 0) },
  });
});

// Gallery — ?featured=true, ?category=X, ?service=slug, ?limit=&offset=
//
// Paginated. The previous version was select('*') with no limit, so every
// visitor downloaded every row — including a 372 KB base64 blob stored in the
// image_url column. Media now lives in Supabase Storage and rows are small,
// but the cap stays: an uncapped list endpoint is a standing liability.
app.get('/api/gallery', publicCache(60), async (req, res) => {
  const { limit, offset } = pageParams(req.query);

  let q = supabase.from('gallery')
    .select('*', { count: 'exact' })
    .eq('is_published', true);          // drafts must never reach the public page

  if (req.query.featured === 'true')   q = q.eq('is_featured', true);
  if (req.query.category)              q = q.eq('category', req.query.category);
  if (req.query.service)               q = q.eq('service_slug', req.query.service);

  // Search must run server-side: filtering only the rows the browser happens to
  // have paged in would silently miss matches further down the list.
  //
  // Inside an or() group PostgREST expects `*` as the ilike wildcard, not `%` —
  // a `%` there is eaten as percent-encoding and the pattern degrades to
  // "match anything", which silently returned the entire table.
  // Commas and parens are stripped because they delimit the or() group itself.
  if (req.query.q) {
    const term = String(req.query.q).trim().slice(0, 80).replace(/[%*,().\\]/g, '');
    if (term) q = q.or(`title.ilike.*${term}*,caption.ilike.*${term}*,category.ilike.*${term}*`);
  }

  // Featured first, then the manager's manual order, then newest.
  q = q.order('is_featured',   { ascending: false, nullsFirst: false })
       .order('display_order', { ascending: true })
       .order('created_at',    { ascending: false })
       .range(offset, offset + limit - 1);

  const { data, error, count } = await q;
  if (error) return handleError(res, error);

  await attachAssets(data, { publicMedia: true });

  res.json({
    success: true,
    data: data.map(map.gallery),
    meta: { total: count ?? data.length, limit, offset, hasMore: offset + data.length < (count ?? 0) },
  });
});

// The consent notice, served rather than hardcoded in the page, so the wording
// the form shows and the version recorded against a review can never drift.
app.get('/api/reviews/consent', (req, res) => {
  res.json({ success: true, data: { version: CONSENT_VERSION, notice: CONSENT_NOTICE } });
});

// Aggregate rating summary. Computed here rather than in the browser so the
// page does not have to download every review just to average them.
app.get('/api/reviews/summary', publicCache(120), async (req, res) => {
  let q = supabase.from('reviews').select('rating', { count: 'exact' }).eq('status', 'published');
  if (req.query.service) q = q.eq('service_id', req.query.service);

  const { data, error, count } = await q;
  if (error) return handleError(res, error);

  const dist = [1, 2, 3, 4, 5].reduce((a, n) => (a[n] = 0, a), {});
  data.forEach(r => { dist[r.rating] = (dist[r.rating] || 0) + 1; });
  const total = count ?? data.length;
  const avg   = total ? data.reduce((s, r) => s + r.rating, 0) / total : null;

  res.json({
    success: true,
    data: { total, average: avg === null ? null : Math.round(avg * 10) / 10, distribution: dist },
  });
});

// Public review list — published only, paginated, minimal fields.
app.get('/api/reviews', publicCache(120), async (req, res) => {
  const { limit, offset } = reviewPageParams(req.query);

  let q = supabase.from('reviews').select('*', { count: 'exact' }).eq('status', 'published');
  if (req.query.service)             q = q.eq('service_id', req.query.service);
  if (req.query.rating)              q = q.eq('rating', parseInt(req.query.rating, 10) || 0);
  if (req.query.verified === 'true') q = q.eq('is_verified', true);

  q = q.order('is_featured', { ascending: false, nullsFirst: false })
       .order('created_at',  { ascending: false })
       .range(offset, offset + limit - 1);

  const { data, error, count } = await q;
  if (error) return handleError(res, error);

  res.json({
    success: true,
    // publicReview, not review: the full legal name never leaves this process.
    data: data.map(map.publicReview),
    meta: { total: count ?? data.length, limit, offset, hasMore: offset + data.length < (count ?? 0) },
  });
});


// Marketing banners (active, within date range)
app.get('/api/banners', publicCache(60), async (req, res) => {
  const today = new Date().toISOString().split('T')[0];
  const { data, error } = await supabase.from('marketing_banners').select('*').eq('is_active', true).order('priority', { ascending: false });
  if (error) return handleError(res, error);
  const active = data.filter(b => (!b.start_date || b.start_date <= today) && (!b.end_date || b.end_date >= today));
  // publicBanner, not banner: our own view/click counts are not the visitor's
  // business and were previously in this payload.
  res.json({ success: true, data: active.map(map.publicBanner) });
});

// Aggregate impression / click counters.
//
// No cookie, no IP, no visitor identity — just an increment on the banner row.
// That keeps the marketer's CTR real while staying consistent with the data
// minimisation applied to reviews, and means there is nothing here to leak.
//
// The increment runs as a single atomic UPDATE inside bump_banner_metric().
// Read-then-write in this handler would drop counts under concurrent traffic,
// which is exactly when the number matters.
// Two explicit routes rather than one `:metric(view|click)` pattern — Express 5
// runs path-to-regexp v8, which removed inline regex in path parameters and
// throws at registration time on that syntax.
async function bumpBannerMetric(req, res, metric) {
  const { id } = req.params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'Invalid banner id' });

  const { error } = await supabase.rpc('bump_banner_metric', { p_id: id, p_metric: metric });
  // Deliberately 204 even on failure: this is fire-and-forget telemetry called
  // during a page render. A visitor must never see an error from it, and the
  // page must never wait on it.
  if (error) console.error('[MARKETING] metric bump failed:', error.message);
  res.status(204).end();
}

app.post('/api/banners/:id/view',  bannerMetricLimiter, (req, res) => bumpBannerMetric(req, res, 'view'));
app.post('/api/banners/:id/click', bannerMetricLimiter, (req, res) => bumpBannerMetric(req, res, 'click'));

// Check a promo code before the client commits to filling in the whole form.
app.post('/api/offers/validate', offerCheckLimiter, async (req, res) => {
  const result = await resolveOffer(req.body.code, {
    amount:   req.body.amount,
    services: Array.isArray(req.body.services) ? req.body.services : undefined,
  });

  if (!result.ok) return res.status(404).json({ success: false, error: result.reason });

  const o = result.offer;
  const discount = describeDiscount(o, req.body.amount);
  // Only what the client needs to see it worked. Not the cap, not the redemption
  // count, not the internal label — those would leak how the promotion is doing.
  res.json({
    success: true,
    data: {
      code: o.code.trim().toUpperCase(),
      description: o.description || discount.label,
      discountLabel: discount.label,
      amountOff: discount.amountOff,
      endsOn: o.ends_on,
    },
  });
});

// Posters (active, within date range)
app.get('/api/posters', publicCache(60), async (req, res) => {
  const today = new Date().toISOString().split('T')[0];
  const { data, error } = await supabase.from('posters').select('*').eq('is_active', true).order('display_order');
  if (error) return handleError(res, error);
  const active = data.filter(p => (!p.start_date || p.start_date <= today) && (!p.end_date || p.end_date >= today));
  // This was the one public endpoint returning raw snake_case rows, so posters
  // had a different shape from every other resource on the API. It now also
  // uses the public projection rather than the admin one — see map.publicPoster.
  res.json({ success: true, data: active.map(map.publicPoster) });
});

// ==================== EVENT SCHEDULE (multi-day enquiries) ====================
//
// The form used to accept one date. A conference over three days, a Ruracio in
// March and the wedding in June, or a family with only "around April" in mind
// all had to squeeze into that one box. The client now describes the plan in
// one of four shapes and the server normalises it here:
//
//   single       one day
//   consecutive  several days in a row
//   separate     dates that are not next to each other
//   undecided    no date yet, optionally a rough month
//
// Returns { error } or { schedule, first, last, summary }. `first` feeds the
// existing event_date column, so nothing that reads it needs to change.
const SCHEDULE_MODES = new Set(['single', 'consecutive', 'separate', 'undecided']);
const MAX_SCHEDULE_DAYS = 30;

// Budget codes as the form stores them. "quote-first" is the client saying they
// would rather see prices before naming a number, which is a fine answer.
const BUDGET_TEXT = {
  'quote-first': 'wants to see a quote first',
  'under-10k': 'under KES 10,000', '10k-30k': 'KES 10,000 to 30,000', '30k-50k': 'KES 30,000 to 50,000',
  '50k-100k': 'KES 50,000 to 100,000', '100k-200k': 'KES 100,000 to 200,000', '200k+': 'KES 200,000 or more',
};
const GUEST_TEXT = {
  '0-50': 'up to 50', '51-100': '51 to 100', '101-250': '101 to 250', '251-500': '251 to 500',
  '500+': 'more than 500', 'Not sure': 'not sure yet',
};

// ---- Plain-text formatting for WhatsApp ------------------------------------
// The alert is read on a phone, between other chats. It is laid out the way a
// person would write it: short lines, one fact per line, dates and times the
// way people say them ("Sat 16 Jan 2027, 6pm to 10pm"), no emoji, no symbols.
// Fixed month and weekday names: ICU's en-GB short month for September is
// "Sept", which reads like a typo next to "Aug" and "Oct".
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function prettyDay(iso, { year = true } = {}) {
  const d = new Date(iso + 'T00:00:00Z');
  return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${year ? ' ' + d.getUTCFullYear() : ''}`;
}
function clockTime(t) {
  const [h, m] = t.split(':').map(Number);
  return `${h % 12 || 12}${m ? ':' + String(m).padStart(2, '0') : ''}${h < 12 ? 'am' : 'pm'}`;
}
function timeRange(start, end) {
  if (start && end) return `${clockTime(start)} to ${clockTime(end)}${end <= start ? ' (overnight)' : ''}`;
  if (start) return `from ${clockTime(start)}`;
  if (end) return `until ${clockTime(end)}`;
  return '';
}
// 2547XXXXXXXX → 0711 939 907, the way the number is written and dialled here.
function localPhone(p) {
  const d = String(p || '').replace(/\D/g, '');
  const local = /^254\d{9}$/.test(d) ? '0' + d.slice(3) : d;
  return /^0\d{9}$/.test(local) ? `${local.slice(0, 4)} ${local.slice(4, 7)} ${local.slice(7)}` : String(p || '');
}

// The schedule as lines of text. Each day of a multi-date event is its own
// short block; a day without its own venue shows the main one, so the venue is
// never missing and never printed twice.
function scheduleLines(schedule, mainVenue) {
  const venue = (v) => (v ? [`Venue: ${v}`] : []);
  if (!schedule) return [];
  const lines = [];
  const days = schedule.days || [];
  if (schedule.mode === 'undecided') {
    const [y, m] = (schedule.approxMonth || '').split('-').map(Number);
    lines.push(schedule.approxMonth ? `Date not fixed yet, probably ${MONTHS_LONG[m - 1]} ${y}` : 'Date not fixed yet');
    lines.push(...venue(mainVenue));
  } else if (schedule.mode === 'consecutive' && days.length > 1) {
    const a = days[0].date, b = days[days.length - 1].date;
    const sameYear = a.slice(0, 4) === b.slice(0, 4);
    lines.push(`${prettyDay(a, { year: !sameYear })} to ${prettyDay(b)} (${days.length} days)`);
    const t = timeRange(days[0].start, days[0].end);
    if (t) lines.push(`${t[0].toUpperCase()}${t.slice(1)} each day`);
    lines.push(...venue(mainVenue));
  } else {
    days.forEach((d, i) => {
      if (i) lines.push('');
      const t = timeRange(d.start, d.end);
      lines.push(prettyDay(d.date) + (t ? `, ${t}` : ''));
      if (d.label) lines.push(d.label);
      lines.push(...venue(d.venue || mainVenue));
    });
  }
  if (schedule.note) lines.push('', schedule.note);
  return lines;
}

function parseSchedule(raw, today) {
  if (!raw || typeof raw !== 'object') return { schedule: null };

  const mode = SCHEDULE_MODES.has(raw.mode) ? raw.mode : null;
  if (!mode) return { error: 'Please tell us whether this is one day, several days, or not decided yet.' };

  const clip = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '') || null;
  const time = (v) => (typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : null);

  const seen = new Set();
  const days = [];
  for (const d of Array.isArray(raw.days) ? raw.days.slice(0, MAX_SCHEDULE_DAYS + 1) : []) {
    const date = d && typeof d.date === 'string' ? d.date : '';
    if (!date) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(new Date(date + 'T00:00:00Z'))) return { error: 'One of the dates is not a real date.' };
    if (date < today) return { error: 'One of your dates is in the past. Please check it.' };
    if (seen.has(date)) continue;                   // a repeated day is a slip, not an error
    seen.add(date);
    days.push({ date, start: time(d.start), end: time(d.end), label: clip(d.label, 60), venue: clip(d.venue, 160) });
  }
  if (days.length > MAX_SCHEDULE_DAYS) return { error: `That is more than ${MAX_SCHEDULE_DAYS} days. Please call us and we will plan it with you.` };
  days.sort((a, b) => a.date.localeCompare(b.date));

  let approxMonth = null;
  if (mode === 'undecided') {
    if (typeof raw.approxMonth === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(raw.approxMonth)) {
      if (raw.approxMonth < today.slice(0, 7)) return { error: 'That month has already passed.' };
      approxMonth = raw.approxMonth;
    }
  } else if (!days.length) {
    return { error: 'Please choose at least one date.' };
  }

  const schedule = { mode, days: mode === 'undecided' ? [] : days, approxMonth, note: clip(raw.note, 300) };
  const first = schedule.days[0]?.date || null;
  const last  = schedule.days[schedule.days.length - 1]?.date || null;

  // Plain-text version for the fallback written into the notes when the
  // schedule column is missing. Venue-less: the venue has its own column.
  const summary = scheduleLines(schedule, null).join('\n');

  return { schedule, first, last, summary };
}

// Submit booking / enquiry (public)
//
// This is the ONLY channel that records an enquiry — the public form no longer
// falls back to WhatsApp for delivery, so this handler must never fail silently.
// It validates strictly, returns field-level errors the form can render inline,
// and survives schema drift rather than dropping the enquiry (see insertBooking).
app.post('/api/bookings', bookingLimiter, async (req, res) => {
  // Honeypot — real users never fill a hidden field. Bots do. Answer 201 with a
  // plausible-looking reference so the bot sees success and does not retry.
  if (req.body.company) {
    return res.status(201).json({ success: true, data: { bookingReference: 'LS-0000-000000', status: 'pending' } });
  }

  const errors = {};
  const name  = String(req.body.name  || '').trim();
  const phone = String(req.body.phone || '').trim();
  const email = String(req.body.email || '').trim();

  if (name.length < 2)   errors.name  = 'Please enter your full name.';
  if (name.length > 120) errors.name  = 'Name is too long.';

  // Kenyan mobile: 07XXXXXXXX / 01XXXXXXXX / +2547XXXXXXXX / 2541XXXXXXXX
  const phoneDigits = phone.replace(/[\s()-]/g, '');
  if (!/^(?:\+?254|0)[17]\d{8}$/.test(phoneDigits)) {
    errors.phone = 'Enter a valid Kenyan number, e.g. 0712 345 678.';
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    errors.email = 'That email address does not look right.';
  }

  // The multi-day plan, when the form sends one. Older clients still send a
  // single eventDate, which is validated exactly as before.
  const today = new Date().toISOString().split('T')[0];
  const sched = parseSchedule(req.body.schedule, today);
  if (sched.error) errors.schedule = sched.error;

  // An event date in the past is almost always a typo — catch it at the door.
  const eventDate = sched.schedule ? sched.first : (req.body.eventDate || null);
  if (eventDate && !sched.schedule) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) {
      errors.eventDate = 'Invalid date.';
    } else if (eventDate < today) {
      errors.eventDate = 'Event date cannot be in the past.';
    }
  }

  if (Object.keys(errors).length) {
    return res.status(400).json({ error: 'Please correct the highlighted fields.', fields: errors });
  }

  // Normalise phone to canonical 2547XXXXXXXX so the same client is not stored
  // three different ways depending on how they typed it.
  const normalisedPhone = phoneDigits.replace(/^\+/, '').replace(/^0/, '254');

  const ip = (req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
  const ua = req.headers['user-agent'] || '';

  const row = {
    name,
    phone:            normalisedPhone,
    email:            email || null,
    event_date:       eventDate,
    event_end_date:   sched.schedule ? sched.last : eventDate,
    event_schedule:   sched.schedule || null,
    contact_preference: ['whatsapp', 'call', 'email'].includes(req.body.contactPreference) ? req.body.contactPreference : null,
    event_type:       req.body.eventType       || null,
    event_id:         req.body.eventId         || null,
    guest_count:      req.body.guestCount      || null,
    budget:           req.body.budget          || null,
    venue:            req.body.venue           || null,
    // services is text[] in Postgres. The form used to send a comma-joined
    // string, which Postgres rejected as a malformed array literal.
    services:         toTextArray(req.body.services),
    selected_package: req.body.selectedPackage || null,
    ticket_quantity:  req.body.ticketQuantity  || 1,
    total_amount:     req.body.totalAmount     || null,
    // The client's own special requests. Distinct from `notes`, which is the
    // internal staff-only field edited from the dashboard.
    event_details:    req.body.specialRequests || req.body.eventDetails || null,
    source:           req.body.source          || null,   // "How did you hear about us?"
    // Which page drove the enquiry — 'booking-form' for a direct visit, or
    // 'service:<slug>+<slug>' when they arrived from a service page. This is
    // attribution the form has always sent and it is deliberately preserved
    // as-is; an earlier draft overwrote it with a fixed value and threw away
    // the only record of which page actually earns enquiries.
    //
    // Bounded, though. It is an open vocabulary, not free text: the value now
    // arrives from a URL parameter (a client album links here as
    // ?channel=album:<id>), it is displayed in the dashboard, and it groups
    // rows in the analytics layer. Anything outside the shape falls back to the
    // default rather than being stored — an unrecognised channel is worth less
    // than a wrong one is harmful.
    channel:          safeChannel(req.body.channel),
    // How the enquiry reached us at all, on a fixed vocabulary. A different
    // question from both `channel` above and `source` above it.
    entry_channel:    'web-form',
    status:           'pending',
    user_ip:          ip,
    user_agent:       ua,
    // All three timestamps coincide for a self-serve enquiry: the client got
    // in touch, the row was entered, and the row was created, all in this
    // request. They are still written explicitly rather than left to the
    // column default, because a staff-entered booking sets them apart and the
    // two paths must produce the same shape of row.
    enquired_at:      new Date().toISOString(),
    entered_at:       new Date().toISOString(),
    entry_mode:       'self-serve',
  };

  const { data, error } = await insertBooking(row);
  if (error) return handleError(res, error);

  // Schema drift: the schedule column was dropped on the way in. A multi-day or
  // undecided plan must not be cut down to its first date without anyone
  // noticing, so it goes into the client's notes, where staff will read it.
  const scheduleMatters = sched.schedule && (sched.schedule.mode !== 'single' || sched.schedule.note ||
    sched.schedule.days.some(d => d.start || d.end || d.label || d.venue));
  if (scheduleMatters && data && data.event_schedule === undefined) {
    const notes = `SCHEDULE\n${sched.summary}` + (row.event_details ? `\n\n${row.event_details}` : '');
    const { error: fbErr } = await updateBooking(data.id, { event_details: notes });
    if (fbErr) console.error('[SCHEDULE] could not write schedule fallback:', fbErr.message);
  }

  // Attribute the enquiry to real service rows.
  //
  // bookings.services stays as the text[] the form submits and the dashboard
  // displays, but it is no longer what analysis reads. It was: a live booking
  // said "Public Address System" while the service is "Public Address Systems",
  // so that enquiry was invisible to per-service reporting and the marketing
  // guidance wrongly called the service dormant. Keys, not strings, from here.
  //
  // Non-fatal by design: an enquiry is revenue, and losing one because a service
  // name did not resolve would be far worse than an unattributed row.
  if (Array.isArray(row.services) && row.services.length) {
    try {
      const { data: allSvcs } = await supabase.from('services').select('id, name');
      const norm = (s) => String(s || '').trim().toLowerCase().replace(/s$/, '');
      const links = [];
      for (const wanted of row.services) {
        const match = (allSvcs || []).find(s => norm(s.name) === norm(wanted));
        if (match && !links.some(l => l.service_id === match.id)) {
          links.push({ booking_id: data.id, service_id: match.id });
        } else if (!match) {
          console.warn(`[SERVICES] enquiry ${data.id} named "${wanted}", which matches no service.`);
        }
      }
      if (links.length) await supabase.from('booking_services').insert(links);
    } catch (e) {
      console.error('[SERVICES] attribution failed (non-fatal):', e.message);
    }
  }

  // Record the promo redemption, if any. Deliberately AFTER the booking insert
  // and deliberately non-fatal: an enquiry is revenue, and losing one because a
  // discount code could not be attributed would be a far worse outcome than an
  // unattributed campaign. The client is told whether it applied.
  let appliedOffer = null;
  if (req.body.promoCode) {
    const resolved = await resolveOffer(req.body.promoCode, { services: row.services || undefined });
    if (resolved.ok) {
      const o = resolved.offer;
      const { error: redErr } = await supabase.from('offer_redemptions').insert({
        offer_id: o.id, booking_id: data.id,
        code_used: normaliseCode(req.body.promoCode),
        discount_type: o.discount_type, discount_value: o.discount_value,
      });
      if (redErr) {
        console.error('[MARKETING] redemption not recorded:', redErr.message);
      } else {
        appliedOffer = { code: o.code.trim().toUpperCase(), ...describeDiscount(o, null) };
      }
    } else {
      // Surface it without failing: the enquiry is saved either way, and the
      // manager can honour a mistyped code by hand.
      appliedOffer = { rejected: true, reason: resolved.reason };
    }
  }

  const ref = data.booking_reference || data.id;
  const siteUrl = (process.env.FRONTEND_URL || 'https://lawiesounds.com').replace(/\/+$/, '');

  // wa.me wants a bare international number with no plus and no separators,
  // which is exactly the shape normalisedPhone already has.
  const clientReplyLink =
    `https://wa.me/${normalisedPhone}?text=` +
    encodeURIComponent(
      `Hi ${name.split(' ')[0] || 'there'}, this is Lawie Sounds. ` +
      `Thank you for your enquiry (ref ${ref}). We'd love to help with your ` +
      `${(row.event_type || 'event').replace(/^Other:\s*/, '').toLowerCase()}. When is a good time to talk?`
    );

  // The staff alert, laid out as a person would write it. See scheduleLines().
  const firstName = name.split(' ')[0] || 'the client';
  const eventName = (row.event_type || 'Event').replace(/^Other:\s*/, '');
  const dayCount = sched.schedule ? sched.schedule.days.length : 0;
  const whenLines = sched.schedule
    ? scheduleLines(sched.schedule, row.venue)
    : [row.event_date ? prettyDay(row.event_date) : 'Date not given', ...(row.venue ? [`Venue: ${row.venue}`] : [])];
  const prefers = {
    call: 'Prefers a phone call',
    whatsapp: 'Prefers WhatsApp',
    email: 'Prefers email',
  }[row.contact_preference];
  const alert = [
    'New enquiry from the website',
    `Ref ${ref}`,
    '',
    name,
    localPhone(normalisedPhone),
    ...(row.email ? [row.email] : []),
    ...(prefers ? [prefers] : []),
    '',
    `${eventName}${dayCount > 1 ? (sched.schedule.mode === 'consecutive' ? `, ${dayCount} days` : `, ${dayCount} dates`) : ''}`,
    ...whenLines,
    '',
    `Guests: ${GUEST_TEXT[row.guest_count] || row.guest_count || 'not given'}`,
    `Budget: ${BUDGET_TEXT[row.budget] || row.budget || 'not given'}`,
    `Services: ${(row.services || []).join(', ') || 'not sure yet, wants advice'}`,
    ...(row.selected_package ? [`Package: ${row.selected_package}`] : []),
    ...(req.body.promoCode ? [`Promo code: ${normaliseCode(req.body.promoCode)}${appliedOffer && !appliedOffer.rejected ? ' (applied)' : ' (not valid)'}`] : []),
    ...(row.event_details ? ['', 'Notes:', String(row.event_details).slice(0, 500)] : []),
    '',
    `Reply to ${firstName} on WhatsApp:`,
    clientReplyLink,
    '',
    'Open in the dashboard:',
    `${siteUrl}/admin/dashboard.html?tab=bookings`,
  ].join('\n');

  // await both: on Vercel serverless the function can freeze the moment the
  // response is sent, cancelling any in-flight promise that was not awaited.
  await Promise.allSettled([
    // The reply link is the point of this message. Reading an enquiry on
    // WhatsApp and then having to retype the client's number into a new chat is
    // where the 2-hour response promise gets lost — one tap opens the thread
    // with an opening line already written.
    notifyAdmin(alert),
    createNotification('booking', 'New Enquiry', `${name} (${normalisedPhone}) — ${row.event_type || 'Event'} on ${row.event_date || 'date TBD'}${sched.schedule && sched.schedule.days.length > 1 ? ` (+${sched.schedule.days.length - 1} more day${sched.schedule.days.length > 2 ? 's' : ''})` : ''}`, data.id, 'bookings'),
  ]);

  res.status(201).json({ success: true, data: { ...map.booking(data), offer: appliedOffer } });
});

// Submit a review (public). Always lands as 'pending' — a person reads it
// before anything appears on the site.
app.post('/api/reviews', reviewLimiter, async (req, res) => {
  // Honeypot. Real users never fill a hidden field; bots fill everything.
  // Answer 201 so the bot believes it succeeded and does not retry.
  if (req.body.website) {
    return res.status(201).json({ success: true, data: { status: 'pending' } });
  }

  const errors = {};
  const clientName = String(req.body.clientName || '').trim().replace(/\s+/g, ' ');
  const comment    = String(req.body.comment    || '').trim();
  const rating     = Number.parseInt(req.body.rating, 10);

  if (clientName.length < 2)   errors.clientName = 'Please tell us your name.';
  if (clientName.length > 120) errors.clientName = 'That name is too long.';

  // The old handler did parseInt(rating) with no check, so 'abc' became NaN and
  // went straight into the insert.
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    errors.rating = 'Choose a rating from 1 to 5 stars.';
  }
  if (comment.length && comment.length < REVIEW_MIN_COMMENT) {
    errors.comment = `Please write at least ${REVIEW_MIN_COMMENT} characters, or leave the comment empty.`;
  }
  if (comment.length > REVIEW_MAX_COMMENT) {
    errors.comment = `Please keep your review under ${REVIEW_MAX_COMMENT} characters.`;
  }
  if (req.body.eventDate && !/^\d{4}-\d{2}-\d{2}$/.test(req.body.eventDate)) {
    errors.eventDate = 'Invalid date.';
  }
  if (req.body.eventDate && req.body.eventDate > new Date().toISOString().split('T')[0]) {
    errors.eventDate = 'That date is in the future.';
  }

  // Consent is not a checkbox we log — it is the precondition for storing
  // someone's words under their name at all. Without it there is nothing to do.
  if (req.body.consentPublish !== true) {
    errors.consentPublish = 'We need your permission before we can publish your review.';
  }

  if (Object.keys(errors).length) {
    return res.status(400).json({ error: 'Please correct the highlighted fields.', fields: errors });
  }

  const showFullName = req.body.showFullName === true;
  const bookingId    = await matchBooking(req.body.bookingReference);
  const ip           = (req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
  const token        = newWithdrawalToken();

  const row = {
    client_name:      clientName,                                  // admin-only
    display_name:     toDisplayName(clientName, showFullName),     // public
    show_full_name:   showFullName,
    rating,
    comment:          comment || null,
    event_type:       req.body.eventType || null,
    event_date:       req.body.eventDate || null,
    service_id:       req.body.serviceId || null,
    booking_id:       bookingId,
    is_verified:      !!bookingId,
    status:           'pending',
    is_featured:      false,
    consent_publish:  true,
    consent_version:  CONSENT_VERSION,
    consented_at:     new Date().toISOString(),
    withdrawal_token: token,
    submitter_hash:   hashSubmitter(ip),
    user_agent:       (req.headers['user-agent'] || '').slice(0, 300),
  };

  const { data, error } = await supabase.from('reviews').insert(row).select().single();
  if (error) return handleError(res, error);

  const verifiedTag = bookingId ? ' ✅ VERIFIED CLIENT' : '';
  await Promise.allSettled([
    notifyAdmin(`⭐ NEW REVIEW — needs approval${verifiedTag}\n\nFrom: ${row.display_name}\nRating: ${'⭐'.repeat(rating)} (${rating}/5)\nEvent: ${row.event_type || 'N/A'}\n"${(comment || '(no comment)').slice(0, 140)}"\n\n👉 ${process.env.FRONTEND_URL || ''}/admin/dashboard.html?tab=reviews`),
    createNotification('review', 'New Review Submitted', `${row.display_name} left a ${rating}-star review — pending approval`, data.id, 'reviews'),
  ]);

  // The withdrawal link is returned exactly once, here. It is never stored in a
  // retrievable form for the manager and never sent by email, because we do not
  // collect an email address. If the reviewer loses it they can ask staff, who
  // can unpublish from the dashboard.
  res.status(201).json({
    success: true,
    data: {
      id: data.id,
      status: data.status,
      displayName: data.display_name,
      isVerified: data.is_verified,
      withdrawalPath: `/review-withdraw.html?token=${token}`,
    },
  });
});

// What is about to be withdrawn. Lets the confirmation page show the reviewer
// their own review before they act, rather than asking them to trust a link.
app.get('/api/reviews/withdraw/:token', async (req, res) => {
  const { data } = await supabase.from('reviews')
    .select('id, display_name, rating, comment, status, created_at, withdrawn_at')
    .eq('withdrawal_token', req.params.token).maybeSingle();

  if (!data) return res.status(404).json({ error: 'That withdrawal link is not valid. It may already have been used.' });

  res.json({
    success: true,
    data: {
      displayName: data.display_name, rating: data.rating, comment: data.comment,
      status: data.status, createdAt: data.created_at,
      alreadyWithdrawn: data.status === 'withdrawn',
    },
  });
});

// Withdraw. Takes effect immediately — no staff step, no waiting period.
app.post('/api/reviews/withdraw/:token', async (req, res) => {
  const { data: cur } = await supabase.from('reviews')
    .select('id, status').eq('withdrawal_token', req.params.token).maybeSingle();

  if (!cur) return res.status(404).json({ error: 'That withdrawal link is not valid.' });
  if (cur.status === 'withdrawn') return res.json({ success: true, data: { alreadyWithdrawn: true } });

  // consent_publish is cleared alongside the status change: the record should
  // reflect that permission was retracted, not merely that the row was hidden.
  const { error } = await supabase.from('reviews').update({
    status: 'withdrawn', consent_publish: false, withdrawn_at: new Date().toISOString(),
  }).eq('id', cur.id);

  if (error) return handleError(res, error);

  await createNotification('review', 'Review withdrawn',
    'A client used their private link to withdraw their review. It is no longer on the website.', cur.id, 'reviews');

  res.json({ success: true, data: { withdrawn: true } });
});

// ==================== ADMIN AUTH ====================
app.post('/api/admin/auth/login', (req, res) => {
  const { username, password } = req.body;
  // No default credentials. `ADMIN_PASSWORD || 'admin123'` meant that a deploy
  // which forgot the environment variable — a new Vercel project, a preview
  // branch, a restored backup — handed the entire dashboard to anyone who tried
  // admin/admin123, and every account in it is an owner account. An unconfigured
  // server must refuse to authenticate anybody rather than fall back to a
  // password published in this file.
  const adminUser   = process.env.ADMIN_USERNAME;
  const adminPass   = process.env.ADMIN_PASSWORD;
  const managerUser = process.env.MANAGER_USERNAME;
  const managerPass = process.env.MANAGER_PASSWORD;

  // A third identity, separate from the owner's.
  //
  // The work log only means something if the person who did the work is not the
  // person who signs it off. With only `admin` and `manager` logins, the
  // developer and the owner shared one account and "the owner accepted this"
  // could not be evidenced. DEVELOPER_USERNAME gives a real separation of
  // duties: the developer records deliverables, the owner accepts them.
  const devUser = process.env.DEVELOPER_USERNAME;
  const devPass = process.env.DEVELOPER_PASSWORD;

  // Constant-time comparison. `===` on a secret returns as soon as two bytes
  // differ, so the time it takes to answer leaks how much of the password was
  // right — enough, over many attempts, to recover it a character at a time.
  // The login limiter makes that slow, not impossible, and the fix is cheap.
  const matches = (given, expected) => {
    if (!expected || typeof given !== 'string') return false;
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    // timingSafeEqual throws on a length mismatch, which would itself be a
    // timing signal, so both sides are hashed to a fixed width first.
    const ha = crypto.createHash('sha256').update(a).digest();
    const hb = crypto.createHash('sha256').update(b).digest();
    return crypto.timingSafeEqual(ha, hb);
  };

  let role = null;
  if (adminUser && adminPass && matches(username, adminUser) && matches(password, adminPass)) role = 'admin';
  else if (managerUser && managerPass && matches(username, managerUser) && matches(password, managerPass)) role = 'manager';
  else if (devUser && devPass && matches(username, devUser) && matches(password, devPass)) role = 'developer';

  if (role) {
    // The people, not the job titles. "Administrator" is what a system calls
    // someone; Lawrence is what he is called. Environment variables so a name
    // can be corrected, or the manager replaced, without a code change and a
    // deploy — the defaults are the current team.
    const NAMES = {
      admin:     process.env.ADMIN_NAME     || 'Lawrence Gichaga',
      manager:   process.env.MANAGER_NAME   || 'Nyambura',
      developer: process.env.DEVELOPER_NAME || 'Developer',
    };
    const IDS   = { admin: 1, manager: 2, developer: 3 };
    const name    = NAMES[role];
    const payload = { id: IDS[role], username, name, role, loginTime: Date.now() };
    const token   = jwt.sign(payload, JWT_SECRET, { expiresIn: '7d' });
    res.json({ success: true, token, user: { id: payload.id, name, role } });
  } else {
    res.status(401).json({ error: 'Invalid credentials' });
  }
});

// ==================== ADMIN — EVENTS ====================
app.get('/api/admin/events', adminAuth, async (req, res) => {
  const { data, error } = await supabase.from('events').select('*').order('date');
  if (error) return handleError(res, error);
  res.json({ success: true, data: data.map(map.event) });
});
app.post('/api/admin/events', adminAuth, async (req, res) => {
  const { data, error } = await supabase.from('events').insert(toEventDB(req.body)).select().single();
  if (error) return handleError(res, error);
  res.status(201).json({ success: true, data: map.event(data) });
});
app.put('/api/admin/events/:id', adminAuth, async (req, res) => {
  // maybeSingle, not single: updating an id that is no longer there is a 404,
  // not a server fault. With .single() PostgREST raised "Cannot coerce the
  // result to a single JSON object" and the dashboard showed the manager
  // "Internal server error" for an event a second tab had already deleted.
  const { data, error } = await supabase.from('events').update(toEventDB(req.body, true)).eq('id', req.params.id).select().maybeSingle();
  if (error) return handleError(res, error);
  if (!data) return res.status(404).json({ error: 'Event not found' });
  res.json({ success: true, data: map.event(data) });
});
app.delete('/api/admin/events/:id', adminAuth, async (req, res) => {
  const { error } = await supabase.from('events').delete().eq('id', req.params.id);
  if (error) return handleError(res, error);
  res.json({ success: true });
});

// ==================== ADMIN — SERVICES ====================
// ==================== SERVICES — WHO MAY CHANGE WHAT =========================
//
// A service row carries two different kinds of decision, and they belong to
// two different people:
//
//   COPY      what the service is called on the page, how it is described, the
//             features listed, the questions answered. Marketing work.
//   COMMERCE  the price display mode, whether the service is on the website at
//             all, its packages and their prices, and deletion. Owner's call.
//
// Gating the whole route by role cannot express that, so the split is by FIELD
// and it lives here — one table, read by the update route and echoed to the
// dashboard through /api/admin/services/rights so the UI disables exactly what
// the server would refuse. A UI that hides a button the server still allows is
// theatre; a UI that offers one the server refuses is worse.
const SERVICE_COPY_FIELDS = ['shortDesc', 'longDesc', 'icon', 'mainImage', 'image', 'features', 'faqs', 'budgetNote'];
const SERVICE_COMMERCE_FIELDS = ['name', 'slug', 'category', 'isActive', 'displayOrder', 'priceDisplay'];

const SERVICE_RIGHTS = {
  admin:     { create: true,  delete: true,  packages: true, fields: '*' },
  manager:   { create: true,  delete: true,  packages: true, fields: '*' },
  developer: { create: false, delete: false, packages: false, fields: [] },
};
const rightsOf = (role) => SERVICE_RIGHTS[role] || SERVICE_RIGHTS.developer;

// Packages, prices and price history are commerce, so they answer to the same
// rule as the commerce fields rather than to a second, drifting one.
function requireServiceDelete(req, res, next) {
  if (!rightsOf(req.admin?.role).delete) {
    return res.status(403).json({ error: 'Removing a service from the website is the business owner\'s decision. You can ask them to hide it instead.' });
  }
  next();
}

function servicePackageWrite(req, res, next) {
  if (!rightsOf(req.admin?.role).packages) {
    return res.status(403).json({ error: 'Packages and prices are the business owner\'s to change.' });
  }
  next();
}

// A slug is a public URL. Changing one breaks every link a client was ever
// sent, so it is validated like an address rather than like a label.
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

async function validateService(body, { isUpdate = false, id = null } = {}) {
  const errors = {};
  const has = (k) => !isUpdate || body[k] !== undefined;

  const name = String(body.name ?? '').trim();
  if (has('name')) {
    if (name.length < 2)  errors.name = 'Give the service a name clients would recognise.';
    if (name.length > 80) errors.name = 'That name is too long for a service card.';
  }

  const slug = String(body.slug ?? '').trim();
  if (body.slug !== undefined && slug) {
    if (!SLUG_RE.test(slug)) errors.slug = 'Use lowercase letters, numbers and hyphens only — it becomes the page address.';
    if (slug.length > 60)    errors.slug = 'That address is too long.';
  }

  if (has('shortDesc')) {
    const s = String(body.shortDesc ?? '').trim();
    if (s.length > 240) errors.shortDesc = `Keep the summary under 240 characters — it has to fit a card (currently ${s.length}).`;
  }
  if (has('longDesc')) {
    const l = String(body.longDesc ?? '').trim();
    if (l.length > 6000) errors.longDesc = 'That description is longer than the page can present sensibly.';
  }
  if (body.icon !== undefined && body.icon && !/^fa-[a-z0-9-]+$/.test(String(body.icon).trim())) {
    errors.icon = 'Icons are Font Awesome names, like fa-headphones.';
  }
  if (body.priceDisplay !== undefined && !PRICE_DISPLAY_MODES.includes(body.priceDisplay)) {
    errors.priceDisplay = 'Choose how prices are shown: from, range, or on request.';
  }
  const img = body.mainImage ?? body.image;
  if (img !== undefined && img && !isSafeCtaLink(String(img))) {
    errors.mainImage = 'Use an uploaded image or a full https:// address.';
  }
  if (body.features !== undefined && !Array.isArray(body.features)) errors.features = 'Features must be a list.';
  if (body.faqs !== undefined && !Array.isArray(body.faqs))         errors.faqs = 'FAQs must be a list.';

  // Two services answering to the same address is not a validation nicety: the
  // public page resolves by slug and would serve whichever row came back first.
  const candidate = slug || (name ? name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') : '');
  if (candidate && !errors.slug && !errors.name) {
    let q = supabase.from('services').select('id, name').eq('slug', candidate);
    if (id) q = q.neq('id', id);
    const { data: clash } = await q.maybeSingle();
    if (clash) errors.slug = `"${clash.name}" already uses the address /s/${candidate}. Give this one a different name or address.`;
  }
  return errors;
}

app.get('/api/admin/services', adminAuth, async (req, res) => {
  const { data, error } = await supabase.from('services').select('*').order('display_order');
  if (error) return handleError(res, error);
  res.json({ success: true, data: data.map(map.service) });
});

// The dashboard asks what this account may do rather than deciding for itself
// from the role name. One definition, two consumers.
app.get('/api/admin/services/rights', adminAuth, (req, res) => {
  const r = rightsOf(req.admin?.role);
  res.json({
    success: true,
    data: {
      role: req.admin?.role || 'unknown',
      create: r.create, delete: r.delete, packages: r.packages,
      fields: r.fields === '*' ? [...SERVICE_COPY_FIELDS, ...SERVICE_COMMERCE_FIELDS] : r.fields,
      all: r.fields === '*',
    },
  });
});

app.post('/api/admin/services', adminAuth, async (req, res) => {
  if (!rightsOf(req.admin?.role).create) {
    return res.status(403).json({ error: 'Adding a service to the website is the business owner\'s decision.' });
  }
  const errors = await validateService(req.body);
  if (Object.keys(errors).length) {
    return res.status(400).json({ error: 'Please correct the highlighted fields.', fields: errors });
  }
  const { data, error } = await supabase.from('services').insert(toServiceDB(req.body)).select().single();
  if (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'A service already uses that address.', fields: { slug: 'Already in use.' } });
    return handleError(res, error);
  }
  res.status(201).json({ success: true, data: map.service(data) });
});

app.put('/api/admin/services/:id', adminAuth, async (req, res) => {
  const rights = rightsOf(req.admin?.role);
  const allowed = rights.fields === '*' ? null : new Set(rights.fields);

  if (allowed) {
    // Named, not silently dropped. A save that quietly discards half of what
    // was typed is indistinguishable from a save that worked.
    const refused = Object.keys(req.body).filter(k =>
      !allowed.has(k) && SERVICE_COMMERCE_FIELDS.includes(k));
    if (refused.length) {
      return res.status(403).json({
        error: refused.includes('isActive')
          ? 'Publishing or hiding a service is the business owner\'s decision. Your other changes were not saved either — remove that change and save again.'
          : `Your account can edit the wording of a service, not ${refused.join(', ')}.`,
        fields: Object.fromEntries(refused.map(f => [f, 'Your account cannot change this.'])),
      });
    }
    if (!allowed.size) {
      return res.status(403).json({ error: 'This account has read-only access to services.' });
    }
  }

  const errors = await validateService(req.body, { isUpdate: true, id: req.params.id });
  if (Object.keys(errors).length) {
    return res.status(400).json({ error: 'Please correct the highlighted fields.', fields: errors });
  }

  const body = allowed
    ? Object.fromEntries(Object.entries(req.body).filter(([k]) => allowed.has(k)))
    : req.body;

  const { data, error } = await supabase.from('services')
    .update(toServiceDB(body, true)).eq('id', req.params.id).select().maybeSingle();
  if (error) {
    if (error.code === '23505') return res.status(409).json({ error: 'A service already uses that address.', fields: { slug: 'Already in use.' } });
    return handleError(res, error);
  }
  if (!data) return res.status(404).json({ error: 'Service not found' });
  res.json({ success: true, data: map.service(data) });
});
app.delete('/api/admin/services/:id', adminAuth, requireServiceDelete, async (req, res) => {
  const { data: cur } = await supabase.from('services')
    .select('id, name').eq('id', req.params.id).maybeSingle();
  if (!cur) return res.status(404).json({ error: 'Service not found' });

  // booking_services.service_id is ON DELETE RESTRICT, so a service with history
  // cannot be deleted — deliberately. Deleting it would erase the record of the
  // revenue it earned. Catch it here to explain why rather than surfacing a raw
  // foreign-key violation, and point at the action that is actually wanted.
  const { count } = await supabase.from('booking_services')
    .select('id', { count: 'exact', head: true }).eq('service_id', req.params.id);

  if ((count || 0) > 0) {
    return res.status(409).json({
      error: `${count} booking${count === 1 ? '' : 's'} reference "${cur.name}". Deactivate it instead — deleting would erase the record of revenue it earned.`,
    });
  }

  const { error } = await supabase.from('services').delete().eq('id', req.params.id);
  if (error) return handleError(res, error);
  res.json({ success: true });
});

// ==================== ADMIN — GALLERY ====================

// Full list including unpublished drafts. Paginated with a generous default —
// the dashboard grid wants everything, but not without a ceiling.
app.get('/api/admin/gallery', adminAuth, async (req, res) => {
  const { limit, offset } = pageParams(req.query, GALLERY_MAX_PAGE);

  let q = supabase.from('gallery').select('*', { count: 'exact' });
  if (req.query.category)             q = q.eq('category', req.query.category);
  if (req.query.type)                 q = q.eq('type', req.query.type);
  if (req.query.published === 'true')  q = q.eq('is_published', true);
  if (req.query.published === 'false') q = q.eq('is_published', false);
  if (req.query.q) q = q.ilike('title', `%${req.query.q}%`);

  q = q.order('created_at', { ascending: false }).range(offset, offset + limit - 1);

  const { data, error, count } = await q;
  if (error) return handleError(res, error);
  await attachAssets(data);
  res.json({
    success: true,
    data: data.map(map.gallery),
    meta: { total: count ?? data.length, limit, offset, hasMore: offset + data.length < (count ?? 0) },
  });
});

// Taxonomy for the dashboard's dropdowns — same table the public page reads,
// but unfiltered by count so the manager can file a photo under an empty category.
app.get('/api/admin/gallery/categories', adminAuth, async (req, res) => {
  const { data, error } = await supabase
    .from('gallery_categories').select('*').eq('is_active', true).order('display_order');
  if (error) return handleError(res, error);
  res.json({ success: true, data: data.map(map.galleryCategory) });
});

// Mint a short-lived signed upload URL so the browser PUTs the file straight to
// Supabase Storage.
//
// This is the whole point of the rewrite. Vercel caps serverless request bodies
// at 4.5 MB, so the old flow — base64-encode the file and POST it as JSON —
// could not work for anything but small images, and stored the result in a
// Postgres text column regardless. Going direct to Storage removes both the
// size ceiling and the database bloat.
app.post('/api/admin/gallery/upload-url', adminAuth, async (req, res) => {
  const { fileName, mimeType, fileSize } = req.body;

  if (!GALLERY_MIME[mimeType]) {
    return res.status(400).json({
      error: `Unsupported file type${mimeType ? ` (${mimeType})` : ''}. Use JPG, PNG, WebP, GIF, MP4 or WebM.`,
    });
  }
  if (Number.isFinite(+fileSize) && +fileSize > GALLERY_MAX_BYTES) {
    return res.status(400).json({
      error: `File is ${(+fileSize / 1048576).toFixed(1)} MB — the limit is ${GALLERY_MAX_BYTES / 1048576} MB.`,
    });
  }

  const path = storageKey(fileName, mimeType);
  const { data, error } = await supabase.storage.from(GALLERY_BUCKET).createSignedUploadUrl(path);
  if (error) return handleError(res, error);

  const { data: pub } = supabase.storage.from(GALLERY_BUCKET).getPublicUrl(path);
  res.json({
    success: true,
    data: {
      path, token: data.token, signedUrl: data.signedUrl, publicUrl: pub.publicUrl,
      // The client MUST send this as a Cache-Control header on the PUT. A direct
      // upload does not inherit the bucket default, so without it every object
      // is served no-cache and each visitor re-downloads every photo. Storage
      // keys are content-addressed by timestamp, so a year is safe: replacing
      // an image writes a new key rather than mutating this one.
      cacheControl: 'max-age=31536000',
    },
  });
});

// Create a row for a file the browser has already pushed to Storage.
app.post('/api/admin/gallery', adminAuth, async (req, res) => {
  const errors = await validateGallery(req.body, { requireImage: true });
  if (Object.keys(errors).length) {
    return res.status(400).json({ error: 'Please correct the highlighted fields.', fields: errors });
  }

  // New items land at the end of their category unless told otherwise, so an
  // upload never silently displaces the order the manager arranged.
  if (req.body.displayOrder === undefined) {
    const { data: last } = await supabase.from('gallery')
      .select('display_order').eq('category', req.body.category || 'General')
      .order('display_order', { ascending: false }).limit(1).maybeSingle();
    req.body.displayOrder = (last?.display_order || 0) + 10;
  }

  const { data, error } = await supabase.from('gallery').insert(toGalleryDB(req.body)).select().single();
  if (error) {
    // The row failed but the object is already in the bucket — clean it up so
    // the bucket does not accumulate files nothing references.
    await removeGalleryObject(req.body.storagePath);
    return handleError(res, error);
  }
  res.status(201).json({ success: true, data: map.gallery(data) });
});

// Bulk reorder. Registered before /:id so "reorder" is not parsed as an id.
app.patch('/api/admin/gallery/reorder', adminAuth, async (req, res) => {
  const items = Array.isArray(req.body.items) ? req.body.items : null;
  if (!items?.length) return res.status(400).json({ error: 'items array is required' });
  if (items.length > GALLERY_MAX_PAGE) {
    return res.status(400).json({ error: `Reorder at most ${GALLERY_MAX_PAGE} items at a time.` });
  }

  const results = await Promise.allSettled(items.map(it =>
    supabase.from('gallery').update({ display_order: +it.displayOrder || 0 }).eq('id', it.id)
  ));
  const failed = results.filter(r => r.status === 'rejected' || r.value?.error).length;
  if (failed) return res.status(500).json({ error: `${failed} of ${items.length} items could not be reordered.` });
  res.json({ success: true, data: { reordered: items.length } });
});

// Bulk publish / unpublish / feature / delete from the dashboard's selection UI.
app.post('/api/admin/gallery/bulk', adminAuth, async (req, res) => {
  const { action, ids } = req.body;
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids array is required' });
  if (ids.length > GALLERY_MAX_PAGE) {
    return res.status(400).json({ error: `Act on at most ${GALLERY_MAX_PAGE} items at a time.` });
  }

  const patches = {
    publish:   { is_published: true },
    unpublish: { is_published: false },
    feature:   { is_featured: true },
    unfeature: { is_featured: false },
  };

  if (action === 'delete') {
    const { data: rows, error: readError } = await supabase.from('gallery')
      .select('id, storage_path, asset_id').in('id', ids);
    if (readError) return handleError(res, readError);

    const assetIds = [...new Set((rows || []).map(row => row.asset_id).filter(Boolean))];
    if (assetIds.length && !['admin', 'manager'].includes(req.admin?.role)) {
      return res.status(403).json({ error: 'Only the owner or the manager can permanently delete cloud media.' });
    }

    for (const assetId of assetIds) {
      try {
        await permanentlyDeleteMediaAsset(assetId);
      } catch (error) {
        return respondToMediaDeletionError(res, error);
      }
    }

    const legacyRows = (rows || []).filter(row => !row.asset_id);
    const { error } = legacyRows.length
      ? await supabase.from('gallery').delete().in('id', legacyRows.map(row => row.id))
      : { error: null };
    if (error) return handleError(res, error);
    await Promise.allSettled(legacyRows.map(row => removeGalleryObject(row.storage_path)));
    return res.json({ success: true, data: { affected: ids.length } });
  }

  if (!patches[action]) {
    return res.status(400).json({ error: `action must be one of: ${Object.keys(patches).join(', ')}, delete` });
  }
  if (action === 'publish') {
    const { data: linked, error: linkedError } = await supabase.from('gallery')
      .select('consent_album_id').in('id', ids).not('consent_album_id', 'is', null);
    if (linkedError) return handleError(res, linkedError);
    const albumIds = [...new Set((linked || []).map(row => row.consent_album_id).filter(Boolean))];
    if (albumIds.length) {
      const { data: albums, error: albumsError } = await supabase.from('albums')
        .select('id, public_consent, consent_version').in('id', albumIds);
      if (albumsError) return handleError(res, albumsError);
      const allowed = new Set((albums || [])
        .filter(album => album.public_consent === true && album.consent_version === ALBUM_CONSENT_VERSION)
        .map(album => album.id));
      if (albumIds.some(albumId => !allowed.has(albumId))) {
        return res.status(403).json({ error: 'At least one item has no current client consent and cannot be published.' });
      }
    }
  }
  const { data, error } = await supabase.from('gallery').update(patches[action]).in('id', ids).select();
  if (error) return handleError(res, error, /source album has no current client consent/.test(error.message || '') ? 403 : 500);
  res.json({ success: true, data: { affected: data.length, items: data.map(map.gallery) } });
});

app.put('/api/admin/gallery/:id', adminAuth, async (req, res) => {
  const { data: cur } = await supabase.from('gallery')
    .select('storage_path, image_url, consent_album_id').eq('id', req.params.id).maybeSingle();
  if (!cur) return res.status(404).json({ error: 'Gallery item not found' });
  if (req.body?.isPublished === true && cur.consent_album_id) {
    const { data: album } = await supabase.from('albums')
      .select('public_consent, consent_version').eq('id', cur.consent_album_id).maybeSingle();
    if (album?.public_consent !== true || album?.consent_version !== ALBUM_CONSENT_VERSION) {
      return res.status(403).json({ error: 'This client has withdrawn public-use consent for this media.' });
    }
  }

  // On edit the file is optional — the form may only be changing a caption.
  const errors = await validateGallery(req.body, { requireImage: false });
  if (Object.keys(errors).length) {
    return res.status(400).json({ error: 'Please correct the highlighted fields.', fields: errors });
  }

  const { data, error } = await supabase.from('gallery')
    .update(toGalleryDB(req.body, true)).eq('id', req.params.id).select().single();
  if (error) return handleError(res, error);

  // The image was replaced — drop the old object now that the row points elsewhere.
  if (req.body.storagePath && cur.storage_path && req.body.storagePath !== cur.storage_path) {
    await removeGalleryObject(cur.storage_path);
  }
  res.json({ success: true, data: map.gallery(data) });
});

app.patch('/api/admin/gallery/:id/feature', adminAuth, async (req, res) => {
  const { data: cur } = await supabase.from('gallery').select('is_featured').eq('id', req.params.id).maybeSingle();
  if (!cur) return res.status(404).json({ error: 'Gallery item not found' });
  const { data, error } = await supabase.from('gallery')
    .update({ is_featured: !cur.is_featured }).eq('id', req.params.id).select().single();
  if (error) return handleError(res, error);
  res.json({ success: true, data: map.gallery(data) });
});

app.patch('/api/admin/gallery/:id/publish', adminAuth, async (req, res) => {
  const { data: cur } = await supabase.from('gallery').select('is_published, consent_album_id').eq('id', req.params.id).maybeSingle();
  if (!cur) return res.status(404).json({ error: 'Gallery item not found' });
  if (!cur.is_published && cur.consent_album_id) {
    const { data: album } = await supabase.from('albums')
      .select('public_consent, consent_version').eq('id', cur.consent_album_id).maybeSingle();
    if (album?.public_consent !== true || album?.consent_version !== ALBUM_CONSENT_VERSION) {
      return res.status(403).json({ error: 'This client has withdrawn public-use consent for this media.' });
    }
  }
  const { data, error } = await supabase.from('gallery')
    .update({ is_published: !cur.is_published }).eq('id', req.params.id).select().single();
  if (error) return handleError(res, error, /source album has no current client consent/.test(error.message || '') ? 403 : 500);
  res.json({ success: true, data: map.gallery(data) });
});

app.delete('/api/admin/gallery/:id', adminAuth, async (req, res) => {
  const { data: cur, error: readError } = await supabase.from('gallery')
    .select('storage_path, asset_id').eq('id', req.params.id).maybeSingle();
  if (readError) return handleError(res, readError);
  if (!cur) return res.status(404).json({ error: 'Gallery item not found' });

  if (cur.asset_id) {
    if (!['admin', 'manager'].includes(req.admin?.role)) {
      return res.status(403).json({ error: 'Only the owner or the manager can permanently delete cloud media.' });
    }
    try {
      await permanentlyDeleteMediaAsset(cur.asset_id);
      return res.json({ success: true, data: { deleted: true, assetId: cur.asset_id } });
    } catch (error) {
      return respondToMediaDeletionError(res, error);
    }
  }

  const { error } = await supabase.from('gallery').delete().eq('id', req.params.id);
  if (error) return handleError(res, error);

  // Legacy rows point at repo-static /IMAGES/ files and carry no storage_path;
  // removeGalleryObject no-ops on those rather than trying to delete them.
  await removeGalleryObject(cur.storage_path);
  res.json({ success: true });
});

// ==================== MEDIA PIPELINE (plan phase P3) ====================
//
// The upload path is three calls and no file ever touches this server:
//
//   1. POST /api/admin/media/upload-url   we mint a presigned PUT and write an
//                                         asset row in status 'uploading'
//   2. the browser PUTs the bytes straight to R2
//   3. POST /api/admin/media/:id/complete we HEAD the object to confirm it
//                                         landed, then enqueue a derive job
//
// Step 2 bypassing this server is the point. Vercel caps a serverless request
// body at 4.5 MB; a 6 MB camera original cannot be proxied through here at all,
// and a 400 MB reel could not be proxied through anything.
//
// Step 3 exists because step 2 can fail silently — the tab closes, the phone
// loses signal — and an asset row pointing at bytes that never arrived would
// otherwise sit in the queue until a worker discovered it minutes later.

// Every media route resolves keys to URLs, and that needs the endpoint and the
// credentials. Without them requireConfig() throws from deep inside a response
// builder, which surfaces as a 500 with no explanation. One guard, phrased as
// the configuration problem it is.
function mediaConfigured(req, res, next) {
  if (media.isConfigured()) return next();
  res.status(503).json({
    error: 'Cloud storage is not configured yet. Set MEDIA_S3_ACCESS_KEY_ID and ' +
           'MEDIA_S3_SECRET_ACCESS_KEY, or keep using the existing gallery upload.',
  });
}

// Confirming what actually landed rather than trusting the browser's claim.
async function confirmMasterUpload(asset) {
  const stat = await media.head(asset.master_bucket, asset.master_key);
  if (!stat) return { ok: false, reason: 'The upload did not finish — no object at that key.' };
  if (stat.bytes === 0) return { ok: false, reason: 'The uploaded file is empty.' };
  return { ok: true, bytes: stat.bytes };
}

// Turn the view's renditions jsonb into URLs a browser can load. Keys are
// resolved to URLs here, at the edge of the system, rather than being stored as
// URLs — a stored URL bakes in today's CDN hostname, and moving domains would
// mean rewriting every row.
function renditionUrls(renditions, { publicMedia = false } = {}) {
  if (!renditions || typeof renditions !== 'object') return null;
  // Resolving a key to a URL needs the endpoint. Callers reached through
  // mediaConfigured cannot get here unconfigured, but the public album route
  // can — and a client's album answering 500 because storage is not set up is
  // far worse than one that renders without renditions.
  if (!media.isConfigured()) return null;
  const out = {};
  for (const [variant, r] of Object.entries(renditions)) {
    if (!r?.key) continue;
    out[variant] = {
      url: publicMedia ? media.publicUrl(r.key) : media.privateUrl(r.key),
      width: r.width, height: r.height, bytes: r.bytes, format: r.format,
    };
  }
  return Object.keys(out).length ? out : null;
}

// Rendition keys are deterministic, so the URL a gallery row will eventually
// point at is known before the worker has produced anything. That is what lets
// the dashboard write the row straight away instead of holding the manager on a
// spinner until an encode finishes — and why the archival variant is guaranteed
// to be produced for every asset, however small.
function expectedUrls(assetId, kind) {
  const video = kind === 'video';
  return {
    primary: media.publicUrl(media.renditionKey(assetId, video ? 'preview' : 'web', video ? 'mp4' : 'webp')),
    poster:  video ? media.publicUrl(media.renditionKey(assetId, 'poster', 'webp')) : null,
  };
}

// Attach renditions to any rows carrying an asset_id.
//
// Two queries rather than an embedded select: media_asset_view is a view, and
// PostgREST cannot traverse a foreign key into one. At a page size of 24 the
// second query is a single indexed IN lookup, which is cheaper than the N+1 an
// embedded resource would produce anyway.
async function attachAssets(rows, { publicMedia = false } = {}) {
  const ids = [...new Set(rows.map(r => r.asset_id).filter(Boolean))];
  if (!ids.length || !media.isConfigured()) return rows;

  const { data, error } = await supabase
    .from('media_asset_view')
    .select('id, kind, status, width, height, duration_ms, renditions')
    .in('id', ids);

  if (error) {
    // A gallery that renders without renditions is degraded; one that 500s is
    // broken. Legacy image_url is still on every row, so fall through.
    console.error('[MEDIA] could not attach renditions (serving legacy URLs):', error.message);
    return rows;
  }

  const byId = new Map((data || []).map(a => [a.id, a]));
  for (const row of rows) {
    const asset = row.asset_id && byId.get(row.asset_id);
    if (!asset || asset.status !== 'ready') continue;
    row.renditions = renditionUrls(asset.renditions, { publicMedia: publicMedia && row.is_published !== false });
    row.width  = row.width  || asset.width;
    row.height = row.height || asset.height;
  }
  return rows;
}

app.use('/api/admin/media', adminAuth, mediaManager);

app.post('/api/admin/media/upload-url', adminAuth, mediaConfigured, async (req, res) => {
  const { fileName, mimeType, fileSize, checksum } = req.body || {};
  const kind = media.kindForMime(mimeType);

  if (!kind || !media.MIME_EXT[mimeType]) {
    return res.status(400).json({
      error: `Unsupported file type${mimeType ? ` (${mimeType})` : ''}. ` +
             'Use JPG, PNG, WebP, HEIC, MP4, WebM or MOV.',
    });
  }
  if (Number.isFinite(+fileSize) && +fileSize > media.MAX_UPLOAD_BYTES) {
    return res.status(400).json({
      error: `File is ${(+fileSize / 1048576).toFixed(0)} MB — the limit is ` +
             `${Math.round(media.MAX_UPLOAD_BYTES / 1048576)} MB.`,
    });
  }

  // Dedupe on content, not on filename. The browser hashes the file before
  // uploading, so re-adding a photo after a failed save — or the same shot
  // arriving from two photographers — costs nothing and produces one asset.
  if (checksum && /^[a-f0-9]{64}$/i.test(checksum)) {
    const { data: existing } = await supabase
      .from('media_assets').select('id, status').eq('checksum_sha256', checksum.toLowerCase())
      .maybeSingle();
    if (existing) {
      if (existing.status === 'deleting') {
        return res.status(409).json({
          error: 'This media item is being permanently deleted. Try again after deletion finishes.',
        });
      }
      const { data: kindRow } = await supabase
        .from('media_assets').select('kind').eq('id', existing.id).maybeSingle();
      return res.json({
        success: true,
        data: {
          assetId: existing.id, status: existing.status, duplicate: true,
          urls: expectedUrls(existing.id, kindRow?.kind || kind),
        },
      });
    }
  }

  const cfg     = media.config();
  const assetId = media.newAssetId();
  const key     = media.masterKey(assetId, mimeType);

  const { error } = await supabase.from('media_assets').insert({
    id:                assetId,
    kind,
    status:            'uploading',
    master_bucket:     cfg.masters,
    master_key:        key,
    master_mime:       mimeType,
    master_bytes:      Number.isFinite(+fileSize) ? +fileSize : null,
    checksum_sha256:   checksum && /^[a-f0-9]{64}$/i.test(checksum) ? checksum.toLowerCase() : null,
    original_name:     String(fileName || '').slice(0, 200) || null,
    uploaded_by:       req.admin?.username || req.admin?.role || null,
    master_expires_at: media.masterExpiry()?.toISOString() || null,
  });
  if (error) return handleError(res, error);

  res.json({
    success: true,
    data: {
      assetId,
      key,
      uploadUrl:   media.uploadUrl(cfg.masters, key),
      contentType: mimeType,
      duplicate:   false,
      urls:        expectedUrls(assetId, kind),
    },
  });
});

app.post('/api/admin/media/:id/complete', adminAuth, mediaConfigured, async (req, res) => {
  const { data: asset, error } = await supabase
    .from('media_assets').select('*').eq('id', req.params.id).maybeSingle();
  if (error) return handleError(res, error);
  if (!asset) return res.status(404).json({ error: 'Unknown asset.' });
  if (asset.status === 'deleting') {
    return res.status(410).json({ error: 'This media item is being permanently deleted.' });
  }

  // Idempotent: a retried call on an asset already in the queue is a success,
  // not a duplicate job. The unique partial index would refuse the second job
  // anyway; answering cleanly saves the client from having to know that.
  if (asset.status !== 'uploading') {
    return res.json({ success: true, data: { assetId: asset.id, status: asset.status } });
  }

  let confirmed;
  try {
    confirmed = await confirmMasterUpload(asset);
  } catch (e) {
    return handleError(res, e, 502);
  }
  if (!confirmed.ok) return res.status(409).json({ error: confirmed.reason });

  const { data: queuedAsset, error: upErr } = await supabase.from('media_assets')
    .update({ status: 'queued', master_bytes: confirmed.bytes })
    .eq('id', asset.id)
    .eq('status', 'uploading')
    .select('id')
    .maybeSingle();
  if (upErr) return handleError(res, upErr);
  if (!queuedAsset) {
    const { data: latest, error: latestError } = await supabase
      .from('media_assets').select('status').eq('id', asset.id).maybeSingle();
    if (latestError) return handleError(res, latestError);
    if (!latest) return res.status(404).json({ error: 'Unknown asset.' });
    if (latest.status === 'deleting') {
      return res.status(410).json({ error: 'This media item is being permanently deleted.' });
    }
    return res.json({ success: true, data: { assetId: asset.id, status: latest.status } });
  }

  const { error: jobErr } = await supabase.from('media_jobs')
    .insert({ asset_id: asset.id, job_type: 'derive' });
  // 23505 is the live-job unique index doing its job: something already
  // enqueued this asset. That is the desired end state, so it is not an error.
  if (jobErr && jobErr.code !== '23505') return handleError(res, jobErr);

  res.json({
    success: true,
    data: {
      assetId: asset.id, status: 'queued', bytes: confirmed.bytes,
      urls: expectedUrls(asset.id, asset.kind),
    },
  });
});

// Polled by the dashboard while the worker runs. Returns the renditions as soon
// as they exist so the upload UI can swap its placeholder for the real thumb.
app.get('/api/admin/media/:id', adminAuth, mediaConfigured, async (req, res) => {
  const { data, error } = await supabase
    .from('media_asset_view').select('*').eq('id', req.params.id).maybeSingle();
  if (error) return handleError(res, error);
  if (!data) return res.status(404).json({ error: 'Unknown asset.' });

  res.json({
    success: true,
    data: {
      assetId: data.id,
      kind: data.kind,
      status: data.status,
      width: data.width,
      height: data.height,
      durationMs: data.duration_ms,
      masterBytes: data.master_bytes,
      masterPurged: data.master_purged,
      renditionBytes: data.rendition_bytes,
      renditions: renditionUrls(data.renditions),
      urls: expectedUrls(data.id, data.kind),
      previewVariant: VARIANT_FOR[data.kind === 'video' ? 'video' : 'grid'],
    },
  });
});

app.delete('/api/admin/media/:id', adminAuth, ownerOrManager, mediaConfigured, async (req, res) => {
  try {
    const deleted = await permanentlyDeleteMediaAsset(req.params.id);
    if (!deleted) return res.status(404).json({ error: 'Media item not found.' });
    res.json({ success: true, data: { assetId: req.params.id, deleted: true } });
  } catch (error) {
    return respondToMediaDeletionError(res, error);
  }
});

// The pool an album is built from: processed assets, newest first. Distinct
// from /api/admin/gallery, which lists what is on the public website — most of
// what an event produces is handed to the client and never published.
app.get('/api/admin/media', adminAuth, mediaConfigured, async (req, res) => {
  const { limit, offset } = pageParams(req.query, 60);

  let q = supabase.from('media_asset_view').select('*', { count: 'exact' });
  if (req.query.status !== 'all') {
    q = q.eq('status', req.query.status || 'ready');
  }
  if (req.query.kind)   q = q.eq('kind', req.query.kind);

  const { data, error, count } = await q
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);
  if (error) return handleError(res, error);

  res.json({
    success: true,
    data: (data || []).map(a => ({
      assetId: a.id, kind: a.kind, status: a.status,
      width: a.width, height: a.height, capturedAt: a.captured_at,
      masterBytes: a.master_bytes, renditionBytes: a.rendition_bytes,
      originalName: a.original_name, createdAt: a.created_at,
      renditions: renditionUrls(a.renditions),
    })),
    meta: { total: count ?? 0, limit, offset, hasMore: offset + (data?.length || 0) < (count ?? 0) },
  });
});

// What the archive costs and where it is heading. This is the screen that
// replaces "the Google Drive is full again".
app.get('/api/admin/media/storage/summary', adminAuth, async (req, res) => {
  const { data, error } = await supabase.rpc('media_storage_summary');
  if (error) return handleError(res, error);
  res.json({
    success: true,
    data: {
      ...data,
      configured: media.isConfigured(),
      retentionMonths: media.MASTER_RETENTION_MONTHS,
    },
  });
});

// Manual retention sweep. Enqueues purge jobs; it does not delete anything —
// the worker does that, under the media_master_guard trigger. Admin-only,
// because it is the one control in the system that leads to data being removed.
app.post('/api/admin/media/sweep', adminAuth, adminOnly, async (req, res) => {
  const { data, error } = await supabase.rpc('enqueue_expired_masters', { p_limit: 200 });
  if (error) return handleError(res, error);
  res.json({ success: true, data: { enqueued: data ?? 0 } });
});

// ==================== CLIENT ALBUMS (plan phase P4) ====================
//
// A client gets one album, once, reached by capability URL: /a/<token>. Holding
// the link is the authorisation — no accounts, because a login wall would lose
// most clients at the first form field and hand this business a password
// database to protect for nothing.
//
// Three things make it better than the Drive link it replaces: the token is
// stored hashed, it can be revoked, and it can expire.

const ALBUM_TOKEN_BYTES = 12;                 // 96 bits, base64url -> 16 chars
const ALBUM_SESSION_HOURS = 12;

// A SEPARATE signing secret, derived from JWT_SECRET.
//
// This is not decoration. adminAuth() verifies a token's signature and then
// trusts its claims; it does not check the audience. An album session signed
// with the SAME secret would therefore be accepted by every adminAuth route
// that does not also call adminOnly — a client's photo-album cookie would read
// the bookings table. Signing album sessions with a different key makes that
// impossible rather than merely unlikely.
const ALBUM_SECRET = crypto.createHmac('sha256', JWT_SECRET).update('lawie-album-scope-v1').digest('hex');

const hashAlbumToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

function newAlbumToken() {
  return crypto.randomBytes(ALBUM_TOKEN_BYTES).toString('base64url');
}

// scrypt slows offline guesses against either the short PIN or password hash.
function hashPin(pin) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(pin), salt, 32);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPin(pin, stored) {
  try {
    const [scheme, saltHex, hashHex] = String(stored).split('$');
    if (scheme !== 'scrypt') return false;
    const expected = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(String(pin), Buffer.from(saltHex, 'hex'), expected.length);
    // Constant-time: a length-dependent early return would leak the hash.
    return crypto.timingSafeEqual(expected, actual);
  } catch { return false; }
}

// The client's guests are not the subject of this record. What is worth knowing
// is how many different people opened the album, which a hash answers exactly
// as well as an address does.
function hashIp(req) {
  const ip = (req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
  if (!ip) return null;
  return crypto.createHmac('sha256', ALBUM_SECRET).update(ip).digest('hex').slice(0, 32);
}

const albumLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 120,
  message: { error: 'Too many requests. Please wait a moment.' },
  standardHeaders: true, legacyHeaders: false,
});
// Limit passcode guesses before the scrypt work is reached.
const albumPinLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 10,
  message: { error: 'Too many incorrect PINs. Please wait 15 minutes, or ask us to resend the link.' },
  standardHeaders: true, legacyHeaders: false,
});

// Resolve a capability token to a live album. Returns null for unknown, revoked
// and expired alike — an album that once existed must not be distinguishable
// from one that never did.
async function albumByToken(token) {
  if (!token || typeof token !== 'string' || token.length < 8 || token.length > 64) return null;

  const { data } = await supabase
    .from('albums').select('*').eq('token_hash', hashAlbumToken(token)).maybeSingle();

  if (!data) return null;
  if (!data.pin_hash) return null;
  if (Number(data.passcode_version ?? 1) < 2) return null;
  if (data.status !== 'live') return null;
  if (data.expires_at && Date.parse(data.expires_at) <= Date.now()) return null;
  return data;
}

function albumSession(album) {
  const credential = crypto.createHash('sha256').update(String(album.pin_hash)).digest('hex');
  return jwt.sign({ albumId: album.id, credential, scope: 'album' }, ALBUM_SECRET, { expiresIn: `${ALBUM_SESSION_HOURS}h` });
}

function validAlbumPasscode(value, type) {
  if (type === 'pin') return /^\d{6,8}$/.test(value);
  if (type === 'password') return value.length >= 12 && value.length <= 128;
  return false;
}

function parseAlbumExpiry(value) {
  if (value === undefined || value === null || value === '') return { valid: true, value: null };
  if (typeof value !== 'string') return { valid: false, value: null };

  const match = value.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?Z$/);
  if (!match) return { valid: false, value: null };
  const date = new Date(value);
  const milliseconds = Number((match[2] || '').padEnd(3, '0') || 0);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== match[1] ||
      date.getUTCMilliseconds() !== milliseconds) {
    return { valid: false, value: null };
  }
  return { valid: true, value: date.toISOString() };
}

function hasAlbumSession(req, album) {
  const key = req.headers['x-album-key'];
  if (!key) return false;
  try {
    const decoded = jwt.verify(String(key), ALBUM_SECRET);
    const credential = crypto.createHash('sha256').update(String(album.pin_hash)).digest('hex');
    return decoded.scope === 'album' && decoded.albumId === album.id && decoded.credential === credential;
  } catch { return false; }
}

// The items, shaped for the page. Hidden items and assets the worker has not
// finished are both omitted — a broken tile in a client's album is worse than a
// shorter album.
async function albumItems(albumId) {
  const { data: items, error } = await supabase
    .from('album_items')
    .select('id, asset_id, caption, display_order')
    .eq('album_id', albumId).eq('is_hidden', false)
    .order('display_order', { ascending: true })
    .order('created_at', { ascending: true });
  if (error) return { items: [], pendingCount: 0, failedCount: 0, error };
  if (!items?.length) return { items: [], pendingCount: 0, failedCount: 0, error: null };

  const { data: assets, error: assetsError } = await supabase
    .from('media_asset_view')
    .select('id, kind, status, width, height, duration_ms, captured_at, master_purged, renditions')
    .in('id', items.map(i => i.asset_id));
  if (assetsError) return { items: [], pendingCount: 0, failedCount: 0, error: assetsError };

  const byId = new Map((assets || []).map(a => [a.id, a]));
  const pendingCount = items.filter((item) => {
    const status = byId.get(item.asset_id)?.status;
    return status === 'uploading' || status === 'queued' || status === 'processing';
  }).length;
  const failedCount = items.filter((item) => {
    const status = byId.get(item.asset_id)?.status;
    return !status || status === 'failed';
  }).length;

  // flatMap rather than reduce-and-push: the accumulator version silently
  // returned undefined from the branch that appended, so the whole album came
  // back with no items key at all.
  const readyItems = items.flatMap((item) => {
    const asset = byId.get(item.asset_id);
    if (!asset || asset.status !== 'ready') return [];
    return [{
      id: item.id,
      assetId: asset.id,
      kind: asset.kind,
      caption: item.caption,
      width: asset.width,
      height: asset.height,
      durationMs: asset.duration_ms,
      capturedAt: asset.captured_at,
      // Whether the full-resolution original still exists. The album page says
      // so plainly rather than offering a download that 404s.
      originalAvailable: !asset.master_purged,
      renditions: renditionUrls(asset.renditions),
    }];
  });
  return { items: readyItems, pendingCount, failedCount, error: null };
}

// ── Public: the client's own album ─────────────────────────────────────────
app.get('/api/albums/:token', albumLimiter, async (req, res) => {
  const album = await albumByToken(req.params.token);
  // One message for unknown, revoked and expired. Telling the difference would
  // confirm that a guessed token was once real.
  if (!album) return res.status(404).json({ error: 'This album link is not available. Please ask us for a new one.' });

  res.set('Cache-Control', 'private, no-store');

  const { data: view } = await supabase.from('album_view').select('*').eq('id', album.id).maybeSingle();

  if (!hasAlbumSession(req, album)) {
    return res.json({
      success: true,
      data: {
        locked: true,
        title: view?.title,
        clientName: view?.client_name,
        expiresAt: album.expires_at,
        passcodeType: album.passcode_type || 'pin',
        eventDate: view?.event_date,
        itemCount: view?.item_count ?? 0,
      },
    });
  }

  // Counted once per page load, not per photograph.
  await supabase.rpc('record_album_view', {
    p_album: album.id,
    p_ip_hash: hashIp(req),
    p_ua: String(req.headers['user-agent'] || '').slice(0, 300),
  });

  const albumMedia = await albumItems(album.id);
  if (albumMedia.error) return handleError(res, albumMedia.error);

  res.set('Cache-Control', 'private, no-store');
  res.json({
    success: true,
    data: {
      locked: false,
      id: album.id,
      title: view?.title,
      clientName: view?.client_name,
      eventDate: view?.event_date,
      expiresAt: album.expires_at,
      message: view?.message,
      publicConsent: view?.public_consent === true && view?.consent_version === ALBUM_CONSENT_VERSION,
      mediaType: view?.media_type || null,
      originalsUntil: view?.originals_until,
      // The loop back to bookings: what was actually set up at this event.
      services: view?.services || [],
      items: albumMedia.items,
      pendingCount: albumMedia.pendingCount,
      failedCount: albumMedia.failedCount,
    },
  });
});

app.post('/api/albums/:token/unlock', albumPinLimiter, async (req, res) => {
  const album = await albumByToken(req.params.token);
  if (!album) return res.status(404).json({ error: 'This album link is not available.' });
  const passcode = String(req.body?.passcode ?? req.body?.pin ?? '');
  if (!verifyPin(passcode, album.pin_hash)) {
    return res.status(401).json({ error: 'That passcode does not match. Check the message we sent you.' });
  }
  res.json({ success: true, data: { key: albumSession(album) } });
});

// Consent is the CLIENT's to give, so it is granted here and nowhere else. The
// dashboard can read it; it cannot set it.
app.post('/api/albums/:token/consent', albumLimiter, async (req, res) => {
  const album = await albumByToken(req.params.token);
  if (!album) return res.status(404).json({ error: 'This album link is not available.' });
  if (!hasAlbumSession(req, album)) {
    return res.status(401).json({ error: 'Please enter the PIN first.' });
  }

  const granted = req.body?.consent === true;
  if (granted && req.body?.version !== ALBUM_CONSENT_VERSION) {
    return res.status(409).json({ error: 'The consent notice has changed. Refresh this page and review it again.' });
  }
  const { error } = await supabase.rpc('record_album_consent', {
    p_album: album.id,
    p_granted: granted,
    p_version: ALBUM_CONSENT_VERSION,
    p_ip_hash: hashIp(req),
    p_user_agent: String(req.headers['user-agent'] || '').slice(0, 300),
  });
  if (error) return handleError(res, error);

  res.json({ success: true, data: { publicConsent: granted } });
});

// A download link, minted on demand and short-lived. The bytes come straight
// from storage — proxying them through the API would mean paying for the same
// transfer twice and would cap a video at Vercel's response limit.
app.get('/api/albums/:token/download/:assetId', albumLimiter, async (req, res) => {
  if (!media.isConfigured()) return res.status(503).json({ error: 'Downloads are not available.' });

  const album = await albumByToken(req.params.token);
  if (!album) return res.status(404).json({ error: 'This album link is not available.' });
  if (!hasAlbumSession(req, album)) {
    return res.status(401).json({ error: 'Please enter the PIN first.' });
  }

  // The asset must belong to THIS album. Without this check the token would
  // grant access to every photograph in the archive by id.
  const { data: item } = await supabase.from('album_items')
    .select('asset_id').eq('album_id', album.id).eq('asset_id', req.params.assetId)
    .eq('is_hidden', false).maybeSingle();
  if (!item) return res.status(404).json({ error: 'That photo is not in this album.' });

  const { data: asset } = await supabase.from('media_assets')
    .select('id, kind, master_bucket, master_key, master_mime, master_deleted_at, original_name')
    .eq('id', req.params.assetId).maybeSingle();
  if (!asset) return res.status(404).json({ error: 'That photo is not in this album.' });

  const wantOriginal = req.query.size === 'original';

  if (wantOriginal) {
    // The honest answer when the retention window has closed, rather than a
    // link that 404s at storage.
    if (asset.master_deleted_at) {
      return res.status(410).json({
        error: 'The full-resolution original is no longer stored. The large web copy is still available.',
      });
    }
    const name = asset.original_name || `${asset.id}.${media.MIME_EXT[asset.master_mime] || 'jpg'}`;
    return res.json({ success: true, data: { url: media.attachmentUrl(asset.master_bucket, asset.master_key, name, 600) } });
  }

  const cfg = media.config();
  const variant = asset.kind === 'video' ? 'preview' : 'web';
  const format  = asset.kind === 'video' ? 'mp4' : 'webp';
  const key = media.renditionKey(asset.id, variant, format);
  res.json({
    success: true,
    data: { url: media.attachmentUrl(cfg.derivatives, key, `${album.title || 'photo'}-${asset.id.slice(0, 8)}.${format}`, 600) },
  });
});

// ── Admin ───────────────────────────────────────────────────────────────────
app.use('/api/admin/albums', adminAuth, mediaManager);

app.get('/api/admin/albums', adminAuth, async (req, res) => {
  const { data, error } = await supabase
    .from('album_view').select('*').order('created_at', { ascending: false }).limit(200);
  if (error) return handleError(res, error);
  res.json({ success: true, data: (data || []).map(map.album) });
});

app.get('/api/admin/albums/:id', adminAuth, async (req, res) => {
  const { data, error } = await supabase.from('album_view').select('*').eq('id', req.params.id).maybeSingle();
  if (error) return handleError(res, error);
  if (!data) return res.status(404).json({ error: 'Album not found' });

  // The dashboard needs hidden items too — that is how the owner puts one back.
  const { data: items } = await supabase.from('album_items')
    .select('id, asset_id, caption, display_order, is_hidden')
    .eq('album_id', req.params.id)
    .order('display_order').order('created_at');

  const ids = (items || []).map(i => i.asset_id);
  const { data: assets } = ids.length
    ? await supabase.from('media_asset_view').select('id, kind, status, width, height, renditions').in('id', ids)
    : { data: [] };
  const byId = new Map((assets || []).map(a => [a.id, a]));

  res.json({
    success: true,
    data: {
      ...map.album(data),
      items: (items || []).map(i => {
        const a = byId.get(i.asset_id);
        return {
          id: i.id, assetId: i.asset_id, caption: i.caption,
          displayOrder: i.display_order, isHidden: i.is_hidden,
          status: a?.status || 'missing', kind: a?.kind,
          renditions: a ? renditionUrls(a.renditions) : null,
        };
      }),
    },
  });
});

app.post('/api/admin/albums', adminAuth, async (req, res) => {
  const title = String(req.body?.title || '').trim();
  if (title.length < 2) return res.status(400).json({ fields: { title: 'Give the album a title.' } });

  const expiry = parseAlbumExpiry(req.body?.expiresAt);
  if (!expiry.valid) {
    return res.status(400).json({ fields: { expiresAt: 'Use a valid ISO 8601 UTC timestamp for the deadline.' } });
  }
  if (expiry.value && Date.parse(expiry.value) <= Date.now()) {
    return res.status(400).json({ fields: { expiresAt: 'Choose a deadline in the future, or leave it blank.' } });
  }

  const passcodeType = req.body?.passcodeType || 'pin';
  const passcode = String(req.body?.accessCode ?? req.body?.pin ?? '').trim();
  if (!validAlbumPasscode(passcode, passcodeType)) {
    return res.status(400).json({ fields: { accessCode: passcodeType === 'password'
      ? 'Use a password between 12 and 128 characters.'
      : 'Set a PIN of 6 to 8 digits.' } });
  }

  const token = newAlbumToken();
  const { data, error } = await supabase.from('albums').insert({
    token_hash:  hashAlbumToken(token),
    token_hint:  token.slice(0, 4),
    title,
    client_name: req.body?.clientName?.trim() || null,
    event_date:  req.body?.eventDate || null,
    booking_id:  req.body?.bookingId || null,
    message:     req.body?.message?.trim() || null,
    expires_at:  expiry.value,
    pin_hash:    hashPin(passcode),
    passcode_type: passcodeType,
    passcode_version: 2,
    created_by:  req.admin?.username || req.admin?.role || null,
  }).select().single();
  if (error) return handleError(res, error);

  res.status(201).json({
    success: true,
    data: {
      ...map.album(data),
      // Shown once. It is not recoverable from the row, by design — the same
      // reasoning that applies to a password.
      token,
      url: `${(process.env.FRONTEND_URL || 'https://lawiesounds.com').replace(/\/+$/, '')}/a/${token}`,
    },
  });
});

app.put('/api/admin/albums/:id', adminAuth, async (req, res) => {
  const patch = {};
  if (req.body.title !== undefined)      patch.title = String(req.body.title).trim();
  if (req.body.clientName !== undefined) patch.client_name = req.body.clientName?.trim() || null;
  if (req.body.eventDate !== undefined)  patch.event_date = req.body.eventDate || null;
  if (req.body.message !== undefined)    patch.message = req.body.message?.trim() || null;
  if (req.body.expiresAt !== undefined) {
    const expiry = parseAlbumExpiry(req.body.expiresAt);
    if (!expiry.valid) {
      return res.status(400).json({ fields: { expiresAt: 'Use a valid ISO 8601 UTC timestamp for the deadline.' } });
    }
    if (expiry.value && Date.parse(expiry.value) <= Date.now()) {
      const { data: current, error } = await supabase.from('albums')
        .select('expires_at').eq('id', req.params.id).maybeSingle();
      if (error) return handleError(res, error);
      if (!current) return res.status(404).json({ error: 'Album not found' });
      if (!current.expires_at || Date.parse(current.expires_at) !== Date.parse(expiry.value)) {
        return res.status(400).json({ fields: { expiresAt: 'Choose a deadline in the future, or leave it blank.' } });
      }
    }
    patch.expires_at = expiry.value;
  }
  if (req.body.bookingId !== undefined)  patch.booking_id = req.body.bookingId || null;
  if (req.body.coverAssetId !== undefined) patch.cover_asset_id = req.body.coverAssetId || null;

  if (req.body.status !== undefined) {
    if (!['draft', 'live', 'revoked'].includes(req.body.status)) {
      return res.status(400).json({ error: 'Status must be draft, live or revoked.' });
    }
    patch.status = req.body.status;
  }

  // Deliberately absent: public_consent. It belongs to the client, and the only
  // route that can set it is the one they use.
  if (req.body.accessCode !== undefined || req.body.pin !== undefined) {
    const passcodeType = req.body.passcodeType || 'pin';
    const passcode = String(req.body.accessCode ?? req.body.pin ?? '').trim();
    if (!validAlbumPasscode(passcode, passcodeType)) {
      return res.status(400).json({ fields: { accessCode: passcodeType === 'password'
        ? 'Use a password between 12 and 128 characters.'
        : 'Set a PIN of 6 to 8 digits. An album passcode cannot be removed.' } });
    }
    patch.pin_hash = hashPin(passcode);
    patch.passcode_type = passcodeType;
    patch.passcode_version = 2;
  }

  // A body naming no editable field is a no-op, not a failure. It happens for a
  // real reason: publicConsent is deliberately not editable here, so a client
  // sending only that would otherwise get "Album not found" — which is both
  // wrong and alarming.
  if (!Object.keys(patch).length) {
    const { data: unchanged } = await supabase.from('album_view').select('*').eq('id', req.params.id).maybeSingle();
    if (!unchanged) return res.status(404).json({ error: 'Album not found' });
    return res.json({ success: true, data: map.album(unchanged) });
  }

  const { data, error } = await supabase.from('albums').update(patch).eq('id', req.params.id).select().maybeSingle();
  // The publish guard speaks in plain language; pass it through rather than
  // flattening it to "Something went wrong".
  if (error) return handleError(res, error, /refusing to publish/.test(error.message || '') ? 409 : 500);
  if (!data) return res.status(404).json({ error: 'Album not found' });
  res.json({ success: true, data: map.album(data) });
});

// Rotate rather than delete: the link went to the wrong WhatsApp group, but the
// album itself is fine. The old URL stops working the moment this returns.
app.post('/api/admin/albums/:id/rotate', adminAuth, async (req, res) => {
  const token = newAlbumToken();
  const { data, error } = await supabase.from('albums')
    .update({ token_hash: hashAlbumToken(token), token_hint: token.slice(0, 4) })
    .eq('id', req.params.id).select().maybeSingle();
  if (error) return handleError(res, error);
  if (!data) return res.status(404).json({ error: 'Album not found' });

  res.json({
    success: true,
    data: {
      token,
      url: `${(process.env.FRONTEND_URL || 'https://lawiesounds.com').replace(/\/+$/, '')}/a/${token}`,
    },
  });
});

app.post('/api/admin/albums/:id/items', adminAuth, async (req, res) => {
  const assetIds = Array.isArray(req.body?.assetIds)
    ? [...new Set(req.body.assetIds.filter(id => typeof id === 'string' && id))]
    : [];
  if (!assetIds.length) return res.status(400).json({ error: 'Choose at least one media item.' });

  const { data: album, error: albumError } = await supabase
    .from('album_view').select('id, media_type').eq('id', req.params.id).maybeSingle();
  if (albumError) return handleError(res, albumError);
  if (!album) return res.status(404).json({ error: 'Album not found.' });

  const { data: assets, error: assetsError } = await supabase
    .from('media_assets').select('id, kind').in('id', assetIds);
  if (assetsError) return handleError(res, assetsError);
  if (!assets || assets.length !== assetIds.length) {
    return res.status(404).json({ error: 'One or more selected media items could not be found.' });
  }

  const selectedKinds = new Set(assets.map(asset => asset.kind));
  if (album.media_type === 'mixed') {
    return res.status(409).json({
      error: 'This older album contains both photos and videos. Remove one media type before adding more.',
    });
  }
  if (selectedKinds.size !== 1) {
    return res.status(409).json({
      error: 'A client album can contain photos or videos, not both. Create separate albums.',
    });
  }

  const selectedKind = assets[0].kind;
  if (album.media_type && album.media_type !== selectedKind) {
    return res.status(409).json({
      error: `This is a ${album.media_type === 'video' ? 'video' : 'photo'} album. Create a separate ${selectedKind === 'video' ? 'video' : 'photo'} album for these items.`,
    });
  }

  const { data: last } = await supabase.from('album_items')
    .select('display_order').eq('album_id', req.params.id)
    .order('display_order', { ascending: false }).limit(1).maybeSingle();
  let order = (last?.display_order ?? -1) + 1;

  const { data, error } = await supabase.from('album_items')
    .upsert(
      assetIds.map(assetId => ({ album_id: req.params.id, asset_id: assetId, display_order: order++ })),
      // Adding a photo already in the album is a no-op, not a failure — the
      // owner selecting a batch twice should not have to care.
      { onConflict: 'album_id,asset_id', ignoreDuplicates: true }
    ).select();
  if (error) {
    const status = /(both photos and videos|can contain photos or videos|only contain photos or videos)/i.test(error.message || '')
      ? 409
      : 500;
    return handleError(res, error, status);
  }
  res.status(201).json({ success: true, data: { added: data?.length || 0 } });
});

app.patch('/api/admin/albums/:id/items/:itemId', adminAuth, async (req, res) => {
  const patch = {};
  if (req.body.isHidden !== undefined)     patch.is_hidden = req.body.isHidden === true;
  if (req.body.caption !== undefined)      patch.caption = req.body.caption?.trim() || null;
  if (req.body.displayOrder !== undefined) patch.display_order = +req.body.displayOrder || 0;

  const { data, error } = await supabase.from('album_items')
    .update(patch).eq('id', req.params.itemId).eq('album_id', req.params.id).select().maybeSingle();
  if (error) return handleError(res, error);
  if (!data) return res.status(404).json({ error: 'Photo not found in this album' });
  res.json({ success: true, data: { id: data.id, isHidden: data.is_hidden, caption: data.caption } });
});

app.delete('/api/admin/albums/:id/items/:itemId', adminAuth, async (req, res) => {
  const { error } = await supabase.from('album_items')
    .delete().eq('id', req.params.itemId).eq('album_id', req.params.id);
  if (error) return handleError(res, error);
  res.json({ success: true });
});

app.delete('/api/admin/albums/:id', adminAuth, ownerOrManager, async (req, res) => {
  const { error } = await supabase.from('albums').delete().eq('id', req.params.id);
  if (error) return handleError(res, error);
  res.json({ success: true });
});

// Promote chosen album photographs into the PUBLIC gallery.
//
// Gated on the client's consent, checked here rather than trusted from the
// request: this is the one operation that takes a private wedding photograph
// and puts it on the front page, and the check belongs next to the effect.
app.post('/api/admin/albums/:id/publish-to-gallery', adminAuth, async (req, res) => {
  const { data: album } = await supabase.from('album_view').select('*').eq('id', req.params.id).maybeSingle();
  if (!album) return res.status(404).json({ error: 'Album not found' });

  if (!album.public_consent || album.consent_version !== ALBUM_CONSENT_VERSION) {
    return res.status(403).json({
      error: 'This client has not agreed to their photos being shown publicly. ' +
             'Ask them to tick the box on their album page first.',
    });
  }

  const assetIds = Array.isArray(req.body?.assetIds) ? req.body.assetIds.filter(Boolean) : [];
  if (!assetIds.length) return res.status(400).json({ error: 'Choose at least one photo.' });

  const { data: owned } = await supabase.from('album_items')
    .select('asset_id').eq('album_id', album.id).in('asset_id', assetIds);
  const allowed = new Set((owned || []).map(r => r.asset_id));

  const { data: assets } = await supabase.from('media_asset_view')
    .select('id, kind, width, height, status').in('id', [...allowed]);

  // The service the album's booking used, so a promoted photograph lands on the
  // right service page instead of in an untagged pile.
  const serviceSlug = req.body?.serviceSlug || album.services?.[0]?.slug || null;

  const rows = (assets || [])
    .filter(a => a.status === 'ready')
    .map(a => ({
      title: album.title,
      category: req.body?.category || 'General',
      type: a.kind === 'video' ? 'video' : 'image',
      image_url: media.publicUrl(media.renditionKey(a.id, a.kind === 'video' ? 'preview' : 'web', a.kind === 'video' ? 'mp4' : 'webp')),
      thumb_url: a.kind === 'video' ? media.publicUrl(media.renditionKey(a.id, 'poster', 'webp')) : null,
      asset_id: a.id,
      service_slug: serviceSlug,
      event_date: album.event_date,
      alt_text: album.title,
      width: a.width, height: a.height,
      consent_album_id: album.id,
      // Into the moderation queue, not straight onto the front page. Consent to
      // being shown is not the same as the owner having chosen the shot.
      is_published: false,
    }));

  if (!rows.length) return res.status(400).json({ error: 'None of those photos have finished processing yet.' });

  const { data, error } = await supabase.from('gallery').insert(rows).select('id');
  if (error) return handleError(res, error);
  res.status(201).json({ success: true, data: { added: data?.length || 0, needsPublishing: true } });
});

// ==================== SHOWCASES — the gallery's event spine ====================
//
// The gallery used to be a parts catalogue: 44 photographs filed under Media,
// Audio, Visual, Equipment. It could show a speaker; it could not show a
// wedding. A showcase is one delivered event, and it is what the booking, the
// client's album, the public highlights and the services supplied all hang off.
//
// ONE UPLOAD, TWO CURATIONS. The album carries everything for the client. The
// showcase carries the starred subset for the public. `gallery.is_highlight` is
// the only difference, which is what lets the owner do both in one pass instead
// of curating twice and therefore never.

function slugify(text, fallback = 'event') {
  const slug = String(text || '').toLowerCase().trim()
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')   // strip accents
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 70).replace(/-+$/, '');
  return slug || fallback;
}

// Slugs are permanent public URLs, so a collision has to be resolved rather
// than rejected — the owner naming two events "Corporate Gala" is normal.
async function uniqueShowcaseSlug(base) {
  const root = slugify(base);
  for (let n = 0; n < 40; n++) {
    const candidate = n === 0 ? root : `${root}-${n + 1}`;
    const { data } = await supabase.from('showcases').select('id').eq('slug', candidate).maybeSingle();
    if (!data) return candidate;
  }
  return `${root}-${Date.now().toString(36)}`;
}

// Attach the highlight media to a set of showcases in one query rather than one
// per card — the listing page shows a cover each, and N+1 there is the whole
// page's latency.
async function attachShowcaseCovers(rows, { publicMedia = false } = {}) {
  const ids = rows.map(r => r.id);
  if (!ids.length) return rows;

  const { data: media } = await supabase.from('gallery')
    .select('id, showcase_id, image_url, thumb_url, alt_text, width, height, asset_id, media_role, type, display_order')
    .in('showcase_id', ids).eq('is_highlight', true).eq('is_published', true)
    .order('display_order', { ascending: true });

  await attachAssets(media || [], { publicMedia: true });

  const byShowcase = new Map();
  for (const m of media || []) {
    if (!byShowcase.has(m.showcase_id)) byShowcase.set(m.showcase_id, []);
    byShowcase.get(m.showcase_id).push(map.gallery(m));
  }
  for (const row of rows) row.highlights = byShowcase.get(row.id) || [];
  return rows;
}

// ── Public ──────────────────────────────────────────────────────────────────

// Every number the public site displays, from one place. The homepage renders
// what this returns and computes nothing itself — the same rule the statistics
// layer enforces for rates, applied to counters.
app.get('/api/stats', publicCache(300), async (req, res) => {
  const { data, error } = await supabase.rpc('site_stats');
  if (error) return handleError(res, error);
  res.json({ success: true, data });
});

app.get('/api/showcases', publicCache(120), async (req, res) => {
  const { limit, offset } = pageParams(req.query, 12);

  let q = supabase.from('showcase_view').select('*', { count: 'exact' }).eq('status', 'published');
  if (req.query.type) q = q.eq('event_type', req.query.type);

  // Filtering by service goes through the join table, never by name matching.
  if (req.query.service) {
    const { data: svc } = await supabase.from('services').select('id').eq('slug', req.query.service).maybeSingle();
    if (!svc) return res.json({ success: true, data: [], meta: { total: 0, limit, offset, hasMore: false } });
    const { data: ids } = await supabase.from('showcase_services').select('showcase_id').eq('service_id', svc.id);
    const list = (ids || []).map(r => r.showcase_id);
    if (!list.length) return res.json({ success: true, data: [], meta: { total: 0, limit, offset, hasMore: false } });
    q = q.in('id', list);
  }

  const { data, error, count } = await q
    .order('is_featured', { ascending: false })
    .order('display_order', { ascending: true })
    .order('event_date', { ascending: false, nullsFirst: false })
    .range(offset, offset + limit - 1);
  if (error) return handleError(res, error);

  await attachShowcaseCovers(data || [], { publicMedia: true });
  res.json({
    success: true,
    data: (data || []).map(map.showcase),
    meta: { total: count ?? 0, limit, offset, hasMore: offset + (data?.length || 0) < (count ?? 0) },
  });
});

app.get('/api/showcases/:slug', publicCache(120), async (req, res) => {
  const { data, error } = await supabase.from('showcase_view')
    .select('*').eq('slug', req.params.slug).eq('status', 'published').maybeSingle();
  if (error) return handleError(res, error);
  if (!data) return res.status(404).json({ error: 'Event not found' });

  const { data: media } = await supabase.from('gallery')
    .select('*').eq('showcase_id', data.id).eq('is_highlight', true).eq('is_published', true)
    .order('display_order', { ascending: true }).order('created_at', { ascending: true });

  await attachAssets(media || [], { publicMedia: true });

  // Fire and forget: a view counter must never delay or fail the page.
  supabase.rpc('bump_showcase_view', { p_slug: req.params.slug })
    .then(({ error: e }) => { if (e) console.error('[SHOWCASE] view count failed (non-fatal):', e.message); });

  res.json({
    success: true,
    data: {
      ...map.showcase(data),
      // Split by role so the page can give a 360 booth clip its own player
      // rather than treating it as a landscape video that happens to be tall.
      media: (media || []).map(map.gallery),
      booth: (media || []).filter(m => m.media_role === 'booth-360').map(map.gallery),
    },
  });
});

// ── Admin ───────────────────────────────────────────────────────────────────
app.get('/api/admin/showcases', adminAuth, async (req, res) => {
  const { data, error } = await supabase.from('showcase_view')
    .select('*').order('event_date', { ascending: false, nullsFirst: false }).limit(200);
  if (error) return handleError(res, error);
  res.json({ success: true, data: (data || []).map(map.showcase) });
});

app.get('/api/admin/showcases/:id', adminAuth, async (req, res) => {
  const { data, error } = await supabase.from('showcase_view').select('*').eq('id', req.params.id).maybeSingle();
  if (error) return handleError(res, error);
  if (!data) return res.status(404).json({ error: 'Showcase not found' });

  // Everything filed under this event, starred or not — the curation screen
  // needs to show what is available as well as what is chosen.
  const { data: media } = await supabase.from('gallery')
    .select('*').eq('showcase_id', req.params.id)
    .order('is_highlight', { ascending: false }).order('display_order');
  // Admin view: private signed URLs, like the admin gallery list. This was
  // `{ publicMedia }` with no such variable in scope, which threw and took
  // the request (and a long-running server) down whenever an event was opened.
  await attachAssets(media || []);

  res.json({ success: true, data: { ...map.showcase(data), media: (media || []).map(map.gallery) } });
});

app.post('/api/admin/showcases', adminAuth, async (req, res) => {
  const title = String(req.body?.title || '').trim();
  if (title.length < 2) return res.status(400).json({ fields: { title: 'Give this event a title.' } });

  const { data, error } = await supabase.from('showcases').insert({
    slug:        await uniqueShowcaseSlug(req.body?.slug || title),
    title,
    event_type:  req.body?.eventType || null,
    event_date:  req.body?.eventDate || null,
    venue:       req.body?.venue?.trim() || null,
    town:        req.body?.town?.trim() || null,
    summary:     req.body?.summary?.trim() || null,
    client_display: req.body?.clientDisplay?.trim() || null,
    guest_count: Number.isFinite(+req.body?.guestCount) ? +req.body.guestCount : null,
    booking_id:  req.body?.bookingId || null,
    album_id:    req.body?.albumId || null,
    created_by:  req.admin?.username || req.admin?.role || null,
  }).select().single();
  if (error) return handleError(res, error);

  // The booking already knows what was supplied. Copying it beats re-typing it,
  // because re-typed data can disagree with the invoice.
  if (data.booking_id) await supabase.rpc('sync_showcase_services', { p_showcase: data.id });

  // Answer from the read model, not from the row just inserted. The raw table
  // has no services, no counts and no resolved cover — returning it told the
  // caller a freshly created showcase had zero services even when four had
  // just been inherited from its booking.
  const { data: view } = await supabase.from('showcase_view').select('*').eq('id', data.id).maybeSingle();
  res.status(201).json({ success: true, data: map.showcase(view || data) });
});

app.put('/api/admin/showcases/:id', adminAuth, async (req, res) => {
  const patch = {};
  const fields = {
    title: 'title', eventType: 'event_type', eventDate: 'event_date', venue: 'venue',
    town: 'town', summary: 'summary', clientDisplay: 'client_display',
    bookingId: 'booking_id', albumId: 'album_id', coverGalleryId: 'cover_gallery_id',
  };
  for (const [api, col] of Object.entries(fields)) {
    if (req.body[api] !== undefined) {
      patch[col] = typeof req.body[api] === 'string' ? (req.body[api].trim() || null) : (req.body[api] || null);
    }
  }
  if (req.body.guestCount !== undefined) patch.guest_count = Number.isFinite(+req.body.guestCount) ? +req.body.guestCount : null;
  if (req.body.isFeatured !== undefined) patch.is_featured = req.body.isFeatured === true;
  if (req.body.displayOrder !== undefined) patch.display_order = +req.body.displayOrder || 0;
  if (req.body.status !== undefined) {
    if (!['draft', 'published'].includes(req.body.status)) {
      return res.status(400).json({ error: 'Status must be draft or published.' });
    }
    patch.status = req.body.status;
  }

  if (!Object.keys(patch).length) {
    const { data: unchanged } = await supabase.from('showcase_view').select('*').eq('id', req.params.id).maybeSingle();
    if (!unchanged) return res.status(404).json({ error: 'Showcase not found' });
    return res.json({ success: true, data: map.showcase(unchanged) });
  }

  const { data, error } = await supabase.from('showcases').update(patch).eq('id', req.params.id).select().maybeSingle();
  // The publish guard speaks plainly; pass it through instead of flattening it.
  if (error) return handleError(res, error, /refusing to publish/.test(error.message || '') ? 409 : 500);
  if (!data) return res.status(404).json({ error: 'Showcase not found' });

  if (req.body.bookingId !== undefined && data.booking_id) {
    await supabase.rpc('sync_showcase_services', { p_showcase: data.id });
  }
  // Same reason as the create route: the derived fields live in the view.
  const { data: view } = await supabase.from('showcase_view').select('*').eq('id', data.id).maybeSingle();
  res.json({ success: true, data: map.showcase(view || data) });
});

app.delete('/api/admin/showcases/:id', adminAuth, ownerOrManager, async (req, res) => {
  // Photographs survive. gallery.showcase_id is ON DELETE SET NULL, so deleting
  // the event un-files its media rather than destroying it.
  const { error } = await supabase.from('showcases').delete().eq('id', req.params.id);
  if (error) return handleError(res, error);
  res.json({ success: true });
});

// THE CURATION CALL. One request files media under an event and stars the
// public subset, because the owner is doing one pass over one set of
// photographs and should not have to visit two screens to express it.
app.post('/api/admin/showcases/:id/curate', adminAuth, async (req, res) => {
  const assign    = Array.isArray(req.body?.assign)    ? req.body.assign.filter(Boolean)    : [];
  const highlight = Array.isArray(req.body?.highlight) ? req.body.highlight.filter(Boolean) : [];
  const unstar    = Array.isArray(req.body?.unstar)    ? req.body.unstar.filter(Boolean)    : [];

  const { data: showcase } = await supabase.from('showcases').select('id').eq('id', req.params.id).maybeSingle();
  if (!showcase) return res.status(404).json({ error: 'Showcase not found' });

  if (assign.length) {
    const { error } = await supabase.from('gallery').update({ showcase_id: showcase.id }).in('id', assign);
    if (error) return handleError(res, error);
  }
  // Starring is scoped to this showcase's own media, so a stray id in the body
  // cannot promote somebody else's photograph onto this event's page.
  if (highlight.length) {
    const { error } = await supabase.from('gallery')
      .update({ is_highlight: true }).in('id', highlight).eq('showcase_id', showcase.id);
    if (error) return handleError(res, error);
  }
  if (unstar.length) {
    const { error } = await supabase.from('gallery')
      .update({ is_highlight: false }).in('id', unstar).eq('showcase_id', showcase.id);
    if (error) return handleError(res, error);
  }

  const { data: fresh } = await supabase.from('showcase_view').select('*').eq('id', showcase.id).maybeSingle();
  res.json({ success: true, data: map.showcase(fresh) });
});

// Services supplied. Replaces the whole set — a checkbox list that only ever
// adds would make removing a mistake impossible from the UI.
app.put('/api/admin/showcases/:id/services', adminAuth, async (req, res) => {
  const slugs = Array.isArray(req.body?.serviceSlugs) ? req.body.serviceSlugs.filter(Boolean) : [];
  const { data: services } = await supabase.from('services').select('id, slug').in('slug', slugs);

  await supabase.from('showcase_services').delete().eq('showcase_id', req.params.id);
  if (services?.length) {
    const { error } = await supabase.from('showcase_services')
      .insert(services.map(s => ({ showcase_id: req.params.id, service_id: s.id })));
    if (error) return handleError(res, error);
  }
  res.json({ success: true, data: { services: services?.length || 0 } });
});

// The owner-supplied baselines behind the public counters. Kept admin-only and
// annotated, because the alternative is a number nobody can explain.
app.get('/api/admin/site-settings', adminAuth, async (req, res) => {
  const { data, error } = await supabase.from('site_settings').select('*').order('key');
  if (error) return handleError(res, error);
  res.json({
    success: true,
    data: (data || []).map(r => ({
      key: r.key, value: r.value_int, label: r.label, note: r.note,
      updatedAt: r.updated_at, updatedBy: r.updated_by,
    })),
  });
});

app.put('/api/admin/site-settings/:key', adminAuth, ownerOrManager, async (req, res) => {
  const value = Number(req.body?.value);
  if (!Number.isFinite(value) || value < 0) {
    return res.status(400).json({ error: 'That must be a whole number of zero or more.' });
  }
  const { data, error } = await supabase.from('site_settings')
    .update({ value_int: Math.round(value), updated_at: new Date().toISOString(), updated_by: req.admin?.username || null })
    .eq('key', req.params.key).select().maybeSingle();
  if (error) return handleError(res, error);
  if (!data) return res.status(404).json({ error: 'Unknown setting' });
  res.json({ success: true, data: { key: data.key, value: data.value_int } });
});

// ==================== ADMIN — REVIEWS ====================
const REVIEW_STATUSES = ['pending', 'published', 'rejected', 'withdrawn'];

app.get('/api/admin/reviews', adminAuth, async (req, res) => {
  const limit  = Math.min(Math.max(parseInt(req.query.limit, 10) || REVIEW_MAX_PAGE, 1), REVIEW_MAX_PAGE);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

  let q = supabase.from('reviews').select('*', { count: 'exact' });
  if (req.query.status && REVIEW_STATUSES.includes(req.query.status)) q = q.eq('status', req.query.status);
  if (req.query.verified === 'true') q = q.eq('is_verified', true);

  // Pending first — the moderation queue is the reason this screen exists.
  q = q.order('status', { ascending: true })
       .order('created_at', { ascending: false })
       .range(offset, offset + limit - 1);

  const { data, error, count } = await q;
  if (error) return handleError(res, error);
  res.json({
    success: true,
    data: data.map(map.review),
    meta: { total: count ?? data.length, limit, offset, hasMore: offset + data.length < (count ?? 0) },
  });
});

// Single moderation entry point. One endpoint with an explicit target status
// beats four verbs that can each drift — and it makes the audit trail uniform.
app.patch('/api/admin/reviews/:id/status', adminAuth, async (req, res) => {
  const { status, rejectionReason } = req.body;
  if (!REVIEW_STATUSES.includes(status)) {
    return res.status(400).json({ error: `Status must be one of: ${REVIEW_STATUSES.join(', ')}` });
  }

  const { data: cur } = await supabase.from('reviews')
    .select('id, consent_publish, status').eq('id', req.params.id).maybeSingle();
  if (!cur) return res.status(404).json({ error: 'Review not found' });

  // Defence in depth. The DB constraint would reject this anyway, but a clear
  // message here beats a raw check_violation reaching the dashboard.
  if (status === 'published' && !cur.consent_publish) {
    return res.status(409).json({
      error: cur.status === 'withdrawn'
        ? 'This client withdrew their review. It cannot be republished without their permission.'
        : 'This review has no recorded consent, so it cannot be published.',
    });
  }

  const patch = {
    status,
    moderated_at: new Date().toISOString(),
    moderated_by: req.admin?.username || req.admin?.role || null,
    rejection_reason: status === 'rejected' ? (rejectionReason || null) : null,
  };

  const { data, error } = await supabase.from('reviews')
    .update(patch).eq('id', req.params.id).select().single();
  if (error) return handleError(res, error);
  res.json({ success: true, data: map.review(data) });
});

// Kept for backwards compatibility with the existing dashboard button until the
// UI is redeployed; delegates to the status route's rules.
app.patch('/api/admin/reviews/:id/approve', adminAuth, async (req, res) => {
  const { data: cur } = await supabase.from('reviews')
    .select('consent_publish').eq('id', req.params.id).maybeSingle();
  if (!cur) return res.status(404).json({ error: 'Review not found' });
  if (!cur.consent_publish) return res.status(409).json({ error: 'This review has no recorded consent, so it cannot be published.' });

  const { data, error } = await supabase.from('reviews').update({
    status: 'published',
    moderated_at: new Date().toISOString(),
    moderated_by: req.admin?.username || req.admin?.role || null,
  }).eq('id', req.params.id).select().single();
  if (error) return handleError(res, error);
  res.json({ success: true, data: map.review(data) });
});

app.patch('/api/admin/reviews/:id/reply', adminAuth, async (req, res) => {
  const reply = req.body.reply === null ? null : String(req.body.reply ?? '').trim();
  if (reply !== null && !reply) return res.status(400).json({ error: 'Reply text is required' });
  if (reply && reply.length > 1000) return res.status(400).json({ error: 'Replies are limited to 1000 characters.' });

  const { data, error } = await supabase.from('reviews')
    .update({ admin_reply: reply }).eq('id', req.params.id).select().maybeSingle();
  if (error) return handleError(res, error);
  if (!data) return res.status(404).json({ error: 'Review not found' });
  res.json({ success: true, data: map.review(data) });
});

app.patch('/api/admin/reviews/:id/feature', adminAuth, async (req, res) => {
  const { data: cur } = await supabase.from('reviews')
    .select('is_featured, status').eq('id', req.params.id).maybeSingle();
  if (!cur) return res.status(404).json({ error: 'Review not found' });
  // Featuring something the public cannot see is a silent no-op that looks like
  // it worked — say so instead.
  if (!cur.is_featured && cur.status !== 'published') {
    return res.status(409).json({ error: 'Publish this review before featuring it.' });
  }
  const { data, error } = await supabase.from('reviews')
    .update({ is_featured: !cur.is_featured }).eq('id', req.params.id).select().single();
  if (error) return handleError(res, error);
  res.json({ success: true, data: map.review(data) });
});

app.post('/api/admin/reviews/bulk', adminAuth, async (req, res) => {
  const { action, ids } = req.body;
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids array is required' });
  if (ids.length > REVIEW_MAX_PAGE) return res.status(400).json({ error: `Act on at most ${REVIEW_MAX_PAGE} at a time.` });

  if (action === 'delete') {
    const { error } = await supabase.from('reviews').delete().in('id', ids);
    if (error) return handleError(res, error);
    return res.json({ success: true, data: { affected: ids.length } });
  }

  const target = { publish: 'published', reject: 'rejected', unpublish: 'pending' }[action];
  if (!target) return res.status(400).json({ error: 'action must be one of: publish, reject, unpublish, delete' });

  // Publishing in bulk must not become a way around consent. Filter to rows
  // that actually carry it and report the difference rather than failing whole.
  let eligible = ids;
  if (target === 'published') {
    const { data: rows } = await supabase.from('reviews')
      .select('id').in('id', ids).eq('consent_publish', true);
    eligible = (rows || []).map(r => r.id);
  }
  if (!eligible.length) {
    return res.status(409).json({ error: 'None of the selected reviews have recorded consent to publish.' });
  }

  const { data, error } = await supabase.from('reviews').update({
    status: target,
    moderated_at: new Date().toISOString(),
    moderated_by: req.admin?.username || req.admin?.role || null,
  }).in('id', eligible).select();
  if (error) return handleError(res, error);

  res.json({
    success: true,
    data: { affected: data.length, skipped: ids.length - eligible.length, items: data.map(map.review) },
  });
});
app.delete('/api/admin/reviews/:id', adminAuth, async (req, res) => {
  const { error } = await supabase.from('reviews').delete().eq('id', req.params.id);
  if (error) return handleError(res, error);
  res.json({ success: true });
});

// ==================== PRICE DISPLAY POLICY ====================
//
// How much pricing a visitor sees, decided per service.
//
// The concern behind this: a client with a small event sees a large package
// price and leaves. Deleting packages would have "fixed" that by returning the
// site to showing no price at all — which loses the customers who compare
// suppliers and choose whoever published one, a loss that leaves no trace.
//
// So packages stay as data and the display becomes policy. Crucially the
// suppression happens HERE, not in the page: a price hidden with CSS is still
// in the network response for anyone who opens developer tools, and "we do not
// publish prices" has to actually mean it.

const PRICE_DISPLAY_MODES = ['from', 'range', 'on_request'];

function applyPriceDisplay(service, packages) {
  const mode = PRICE_DISPLAY_MODES.includes(service.price_display) ? service.price_display : 'from';
  const active = (packages || []).filter(p => p.is_active !== false);
  const prices = active.map(p => p.price).filter(p => p !== null && p !== undefined).map(Number);

  if (mode === 'on_request') {
    return {
      priceDisplay: mode,
      // Package names and contents still ship — a client should be able to see
      // WHAT is offered even when the figure is quote-only. Only the numbers go.
      packages: active.map(p => ({ ...map.servicePackage(p), price: null })),
      priceSummary: { mode, fromPrice: null, topPrice: null, label: 'Price on request' },
    };
  }

  const from = prices.length ? Math.min(...prices) : null;
  const top  = prices.length ? Math.max(...prices) : null;

  return {
    priceDisplay: mode,
    packages: active.map(map.servicePackage),
    priceSummary: {
      mode,
      fromPrice: from,
      topPrice: mode === 'range' ? top : null,
      label: from === null
        ? 'Price on request'
        : mode === 'range' && top !== null && top !== from
          ? `KES ${from.toLocaleString('en-KE')} – ${top.toLocaleString('en-KE')}`
          : `From KES ${from.toLocaleString('en-KE')}`,
    },
  };
}

// ==================== ADMIN — SERVICE PACKAGES ====================
//
// Packages used to live in a JSONB array on the service and were addressed by
// array index, so editPackage(2) meant "whatever is third right now". Reordering
// or a concurrent edit hit the wrong one, and saving a package rewrote the whole
// service — last write wins, and the other person's package vanished silently.
//
// These are rows with stable ids. Editing one package touches one row.

function validatePackage(body, { isUpdate = false } = {}) {
  const errors = {};
  const name = String(body.name ?? '').trim();

  if (!isUpdate || body.name !== undefined) {
    if (name.length < 2)  errors.name = 'Give the package a name clients will understand.';
    if (name.length > 80) errors.name = 'That name is too long for a package card.';
  }
  // Blank price is legitimate — bespoke work is quoted, not listed. It is
  // distinct from a price of zero, which would read as free.
  if (body.price !== undefined && body.price !== null && body.price !== '') {
    const p = Number(body.price);
    if (!Number.isFinite(p) || p < 0)   errors.price = 'Enter a price in KES, or leave it blank for "contact us".';
    else if (p > 100000000)             errors.price = 'That price looks wrong — check for an extra digit.';
  }
  if (body.features !== undefined && !Array.isArray(body.features) && typeof body.features !== 'string') {
    errors.features = 'Features must be a list.';
  }
  return errors;
}

function toPackageDB(b) {
  const row = {};
  if (b.name !== undefined)     row.name = String(b.name).trim();
  if (b.duration !== undefined) row.duration = b.duration?.trim() || null;
  if (b.price !== undefined) {
    row.price = (b.price === null || b.price === '') ? null : Number(b.price);
  }
  if (b.features !== undefined) {
    const list = Array.isArray(b.features) ? b.features : String(b.features).split('\n');
    row.features = list.map(f => String(f).trim()).filter(Boolean).slice(0, 40);
  }
  if (b.displayOrder !== undefined) row.display_order = Number(b.displayOrder) || 0;
  if (b.isActive  !== undefined) row.is_active  = b.isActive !== false;
  if (b.isPopular !== undefined) row.is_popular = b.isPopular === true;
  return row;
}

// Who is making the change, carried as a column so it lands in the same
// statement as the price and the history trigger can read it. A session setting
// would not survive: PostgREST runs each request in its own transaction.
function actorOf(req) {
  return req.admin?.username || req.admin?.role || 'unknown';
}

app.get('/api/admin/services/:id/packages', adminAuth, async (req, res) => {
  const { data, error } = await supabase.from('service_packages')
    .select('*').eq('service_id', req.params.id).order('display_order');
  if (error) return handleError(res, error);
  res.json({ success: true, data: data.map(map.servicePackage) });
});

app.post('/api/admin/services/:id/packages', adminAuth, servicePackageWrite, async (req, res) => {
  const errors = validatePackage(req.body);
  if (Object.keys(errors).length) {
    return res.status(400).json({ error: 'Please correct the highlighted fields.', fields: errors });
  }
  const { data: svc } = await supabase.from('services').select('id').eq('id', req.params.id).maybeSingle();
  if (!svc) return res.status(404).json({ error: 'Service not found' });

  const row = toPackageDB(req.body);
  row.service_id = req.params.id;
  if (row.display_order === undefined) {
    const { data: last } = await supabase.from('service_packages')
      .select('display_order').eq('service_id', req.params.id)
      .order('display_order', { ascending: false }).limit(1).maybeSingle();
    row.display_order = (last?.display_order || 0) + 10;
  }

  // Only one package per service may be flagged popular; a partial unique index
  // enforces it, so clear the previous one rather than letting the insert fail.
  if (row.is_popular) {
    await supabase.from('service_packages').update({ is_popular: false }).eq('service_id', req.params.id);
  }

  row.updated_by = actorOf(req);
  const { data, error } = await supabase.from('service_packages').insert(row).select().single();
  if (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: 'This service already has a package with that name.', fields: { name: 'Already used.' } });
    }
    return handleError(res, error);
  }
  res.status(201).json({ success: true, data: map.servicePackage(data) });
});

app.put('/api/admin/packages/:pkgId', adminAuth, servicePackageWrite, async (req, res) => {
  const errors = validatePackage(req.body, { isUpdate: true });
  if (Object.keys(errors).length) {
    return res.status(400).json({ error: 'Please correct the highlighted fields.', fields: errors });
  }
  const { data: cur } = await supabase.from('service_packages')
    .select('id, service_id').eq('id', req.params.pkgId).maybeSingle();
  if (!cur) return res.status(404).json({ error: 'Package not found' });

  const row = toPackageDB(req.body);
  if (row.is_popular) {
    await supabase.from('service_packages').update({ is_popular: false })
      .eq('service_id', cur.service_id).neq('id', cur.id);
  }

  row.updated_by = actorOf(req);
  const { data, error } = await supabase.from('service_packages')
    .update(row).eq('id', req.params.pkgId).select().single();
  if (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: 'This service already has a package with that name.', fields: { name: 'Already used.' } });
    }
    return handleError(res, error);
  }
  res.json({ success: true, data: map.servicePackage(data) });
});

app.delete('/api/admin/packages/:pkgId', adminAuth, servicePackageWrite, async (req, res) => {
  const { data: cur } = await supabase.from('service_packages')
    .select('id').eq('id', req.params.pkgId).maybeSingle();
  if (!cur) return res.status(404).json({ error: 'Package not found' });

  // A package a client actually chose is part of the revenue record. Deactivate
  // keeps it out of the website while preserving what was sold.
  const { count } = await supabase.from('booking_services')
    .select('id', { count: 'exact', head: true }).eq('package_id', req.params.pkgId);

  if ((count || 0) > 0 && req.query.force !== 'true') {
    return res.status(409).json({
      error: `${count} booking${count === 1 ? '' : 's'} chose this package. Deactivate it instead so the sales record stays intact.`,
    });
  }
  const { error } = await supabase.from('service_packages').delete().eq('id', req.params.pkgId);
  if (error) return handleError(res, error);
  res.json({ success: true });
});

app.patch('/api/admin/services/:id/packages/reorder', adminAuth, servicePackageWrite, async (req, res) => {
  const items = Array.isArray(req.body.items) ? req.body.items : null;
  if (!items?.length) return res.status(400).json({ error: 'items array is required' });

  const results = await Promise.allSettled(items.map(it =>
    supabase.from('service_packages')
      .update({ display_order: Number(it.displayOrder) || 0 })
      .eq('id', it.id).eq('service_id', req.params.id)
  ));
  const failed = results.filter(r => r.status === 'rejected' || r.value?.error).length;
  if (failed) return res.status(500).json({ error: `${failed} of ${items.length} packages could not be reordered.` });
  res.json({ success: true, data: { reordered: items.length } });
});

// Price history. The reason the trigger exists: "we raised the price in March,
// did enquiries fall?" is otherwise a matter of memory.
app.get('/api/admin/packages/:pkgId/price-history', adminAuth, adminOnly, async (req, res) => {
  const { data, error } = await supabase.from('package_price_history')
    .select('*').eq('package_id', req.params.pkgId).order('changed_at', { ascending: false });
  if (error) return handleError(res, error);
  res.json({
    success: true,
    data: (data || []).map(r => ({
      id: r.id,
      oldPrice: r.old_price === null ? null : Number(r.old_price),
      newPrice: r.new_price === null ? null : Number(r.new_price),
      changedBy: r.changed_by, changedAt: r.changed_at,
    })),
  });
});

// Per-service revenue and demand. adminOnly for the same reason analytics is:
// these are margins and revenue, not operational data.
app.get('/api/admin/services/performance', adminAuth, adminOnly, async (req, res) => {
  const iso = d => d.toISOString().split('T')[0];
  const today = new Date();
  const defFrom = new Date(today); defFrom.setDate(defFrom.getDate() - 89);

  const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : iso(defFrom);
  const to   = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to   || '') ? req.query.to   : iso(today);
  if (from > to) return res.status(400).json({ error: 'The start date must be on or before the end date.' });

  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
  if (days > ANALYTICS_MAX_DAYS) {
    return res.status(400).json({ error: `Choose a range of ${ANALYTICS_MAX_DAYS} days or fewer.` });
  }

  const { data, error } = await supabase.rpc('service_performance', { p_from: from, p_to: to });
  if (error) return handleError(res, error);
  res.json({ success: true, data });
});

// ==================== ADMIN — OFFERS ====================
//
// Offers are the discount model the section was missing. A banner could always
// say "10% off" as free text, but nothing recorded that an offer existed, who
// used it, or what it cost — so no campaign could be evaluated and discount
// guidance had nothing to stand on.

async function validateOffer(body, { isUpdate = false } = {}) {
  const errors = {};
  const code  = normaliseCode(body.code);
  const label = String(body.label || '').trim();
  const type  = body.discountType === 'fixed' ? 'fixed' : 'percent';
  const value = Number(body.discountValue);

  if (!isUpdate || body.code !== undefined) {
    if (code.length < 3)  errors.code = 'Give the code at least 3 characters.';
    // Clients type these from a poster or a WhatsApp message. Punctuation and
    // spaces get mistyped and mis-transcribed, so restrict to what survives.
    else if (!/^[A-Z0-9]+$/.test(code)) errors.code = 'Use letters and numbers only — no spaces or punctuation.';
  }
  if (!isUpdate || body.label !== undefined) {
    if (label.length < 2) errors.label = 'Give this offer a name you will recognise later.';
  }
  if (!isUpdate || body.discountValue !== undefined) {
    if (!Number.isFinite(value) || value <= 0) errors.discountValue = 'Enter a discount greater than zero.';
    else if (type === 'percent' && value > 100) errors.discountValue = 'A percentage cannot exceed 100.';
    else if (type === 'percent' && value > 50)  errors.discountValue = `${value}% is a very large discount — enter 50 or less, or use a fixed amount if you really mean it.`;
  }
  if (body.startsOn && !/^\d{4}-\d{2}-\d{2}$/.test(body.startsOn)) errors.startsOn = 'Invalid date.';
  if (body.endsOn   && !/^\d{4}-\d{2}-\d{2}$/.test(body.endsOn))   errors.endsOn   = 'Invalid date.';
  if (body.startsOn && body.endsOn && body.endsOn < body.startsOn) {
    errors.endsOn = 'The end date must be on or after the start date.';
  }
  if (body.maxRedemptions !== undefined && body.maxRedemptions !== null && body.maxRedemptions !== '') {
    const cap = Number(body.maxRedemptions);
    if (!Number.isInteger(cap) || cap < 1) errors.maxRedemptions = 'A cap must be a whole number of 1 or more.';
  }
  return errors;
}

function toOfferDB(b, isUpdate = false) {
  const row = {};
  if (b.code  !== undefined) row.code  = normaliseCode(b.code);
  if (b.label !== undefined) row.label = String(b.label).trim();
  if (b.description !== undefined) row.description = b.description?.trim() || null;
  if (b.discountType  !== undefined) row.discount_type  = b.discountType === 'fixed' ? 'fixed' : 'percent';
  if (b.discountValue !== undefined) row.discount_value = Number(b.discountValue);
  if (b.minAmount !== undefined) row.min_amount = b.minAmount === '' || b.minAmount === null ? null : Number(b.minAmount);
  if (b.appliesTo !== undefined) row.applies_to = Array.isArray(b.appliesTo) && b.appliesTo.length ? b.appliesTo : null;
  if (b.startsOn !== undefined) row.starts_on = b.startsOn || new Date().toISOString().split('T')[0];
  if (b.endsOn   !== undefined) row.ends_on   = b.endsOn || null;
  if (b.maxRedemptions !== undefined) {
    row.max_redemptions = b.maxRedemptions === '' || b.maxRedemptions === null ? null : Number(b.maxRedemptions);
  }
  if (b.isActive !== undefined) row.is_active = b.isActive !== false;
  if (b.notes    !== undefined) row.notes = b.notes?.trim() || null;
  // times_redeemed is never written from a payload — the redemption trigger owns
  // it. Including it here would let an edit reset a campaign's history, the same
  // bug that used to zero events.booking_count.
  return row;
}

app.get('/api/admin/offers', adminAuth, async (req, res) => {
  const { data, error } = await supabase.from('offers').select('*').order('created_at', { ascending: false });
  if (error) return handleError(res, error);
  res.json({ success: true, data: data.map(map.offer) });
});

app.post('/api/admin/offers', adminAuth, async (req, res) => {
  const errors = await validateOffer(req.body);
  if (Object.keys(errors).length) {
    return res.status(400).json({ error: 'Please correct the highlighted fields.', fields: errors });
  }
  const row = toOfferDB(req.body);
  row.created_by = req.admin?.username || req.admin?.role || null;

  const { data, error } = await supabase.from('offers').insert(row).select().single();
  if (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: 'That code is already in use.', fields: { code: 'Already in use.' } });
    }
    return handleError(res, error);
  }
  res.status(201).json({ success: true, data: map.offer(data) });
});

app.put('/api/admin/offers/:id', adminAuth, async (req, res) => {
  const errors = await validateOffer(req.body, { isUpdate: true });
  if (Object.keys(errors).length) {
    return res.status(400).json({ error: 'Please correct the highlighted fields.', fields: errors });
  }
  const { data, error } = await supabase.from('offers')
    .update(toOfferDB(req.body, true)).eq('id', req.params.id).select().maybeSingle();
  if (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: 'That code is already in use.', fields: { code: 'Already in use.' } });
    }
    return handleError(res, error);
  }
  if (!data) return res.status(404).json({ error: 'Offer not found' });
  res.json({ success: true, data: map.offer(data) });
});

app.patch('/api/admin/offers/:id/toggle', adminAuth, async (req, res) => {
  const { data: cur } = await supabase.from('offers').select('is_active').eq('id', req.params.id).maybeSingle();
  if (!cur) return res.status(404).json({ error: 'Offer not found' });
  const { data, error } = await supabase.from('offers')
    .update({ is_active: !cur.is_active }).eq('id', req.params.id).select().single();
  if (error) return handleError(res, error);
  res.json({ success: true, data: map.offer(data) });
});

app.get('/api/admin/offers/:id/redemptions', adminAuth, async (req, res) => {
  const { data, error } = await supabase.from('offer_redemptions')
    .select('id, booking_id, code_used, discount_type, discount_value, redeemed_at, bookings(name, booking_reference, status, agreed_amount)')
    .eq('offer_id', req.params.id).order('redeemed_at', { ascending: false });
  if (error) return handleError(res, error);
  res.json({
    success: true,
    data: (data || []).map(r => ({
      id: r.id, bookingId: r.booking_id, codeUsed: r.code_used,
      discountType: r.discount_type, discountValue: Number(r.discount_value),
      redeemedAt: r.redeemed_at,
      client: r.bookings?.name || null,
      bookingReference: r.bookings?.booking_reference || null,
      bookingStatus: r.bookings?.status || null,
      agreedAmount: r.bookings?.agreed_amount === null || r.bookings?.agreed_amount === undefined
        ? null : Number(r.bookings.agreed_amount),
    })),
  });
});

app.delete('/api/admin/offers/:id', adminAuth, async (req, res) => {
  const { data: cur } = await supabase.from('offers')
    .select('times_redeemed').eq('id', req.params.id).maybeSingle();
  if (!cur) return res.status(404).json({ error: 'Offer not found' });

  // Deleting cascades the redemption rows, which erases the record of which
  // bookings came from this campaign. Deactivating keeps the history.
  if (cur.times_redeemed > 0 && req.query.force !== 'true') {
    return res.status(409).json({
      error: `This offer has ${cur.times_redeemed} redemption${cur.times_redeemed === 1 ? '' : 's'}. Deactivate it instead to keep the record of which bookings used it.`,
    });
  }
  const { error } = await supabase.from('offers').delete().eq('id', req.params.id);
  if (error) return handleError(res, error);
  res.json({ success: true });
});

// Discount guidance. adminOnly: the signals behind it are revenue, outstanding
// balances and margins — the same line already drawn around payroll and analytics.
app.get('/api/admin/marketing/guidance', adminAuth, adminOnly, async (req, res) => {
  const { data, error } = await supabase.rpc('marketing_guidance');
  if (error) return handleError(res, error);
  res.json({ success: true, data });
});

// ==================== ADMIN — MARKETING BANNERS ====================
app.get('/api/admin/banners', adminAuth, async (req, res) => {
  const { data, error } = await supabase.from('marketing_banners').select('*').order('created_at', { ascending: false });
  if (error) return handleError(res, error);
  res.json({ success: true, data: data.map(map.banner) });
});
// Banner create/update had no validation at all. The message is what every
// visitor reads, and cta_link goes straight into an href on the homepage.
function validateBanner(body, { isUpdate = false } = {}) {
  const errors = {};
  const message = String(body.message ?? '').trim();

  if (!isUpdate || body.message !== undefined) {
    if (message.length < 4)   errors.message = 'Write the message visitors will see.';
    // The bar is one line on a phone. Longer text truncates or wraps badly, so
    // this is a design constraint rather than an arbitrary limit.
    if (message.length > 160) errors.message = `Keep it under 160 characters for the banner bar (currently ${message.length}).`;
  }
  if (body.ctaLink !== undefined && !isSafeCtaLink(body.ctaLink)) {
    errors.ctaLink = 'Use a page on this site (like /book) or a full https:// address.';
  }
  if (body.startDate && !/^\d{4}-\d{2}-\d{2}$/.test(body.startDate)) errors.startDate = 'Invalid date.';
  if (body.endDate   && !/^\d{4}-\d{2}-\d{2}$/.test(body.endDate))   errors.endDate   = 'Invalid date.';
  if (body.startDate && body.endDate && body.endDate < body.startDate) {
    errors.endDate = 'The end date must be on or after the start date.';
  }
  return errors;
}

app.post('/api/admin/banners', adminAuth, async (req, res) => {
  const errors = validateBanner(req.body);
  if (Object.keys(errors).length) {
    return res.status(400).json({ error: 'Please correct the highlighted fields.', fields: errors });
  }
  const row = toBannerDB(req.body);
  if (req.body.offerId !== undefined) row.offer_id = req.body.offerId || null;
  if (req.body.style   !== undefined) row.style    = req.body.style || 'bar';

  const { data, error } = await supabase.from('marketing_banners').insert(row).select().single();
  if (error) return handleError(res, error);
  res.status(201).json({ success: true, data: map.banner(data) });
});

app.put('/api/admin/banners/:id', adminAuth, async (req, res) => {
  const errors = validateBanner(req.body, { isUpdate: true });
  if (Object.keys(errors).length) {
    return res.status(400).json({ error: 'Please correct the highlighted fields.', fields: errors });
  }
  const row = toBannerDB(req.body, true);
  if (req.body.offerId !== undefined) row.offer_id = req.body.offerId || null;
  if (req.body.style   !== undefined) row.style    = req.body.style || 'bar';

  const { data, error } = await supabase.from('marketing_banners')
    .update(row).eq('id', req.params.id).select().maybeSingle();
  if (error) return handleError(res, error);
  if (!data) return res.status(404).json({ error: 'Banner not found' });
  res.json({ success: true, data: map.banner(data) });
});

app.patch('/api/admin/banners/:id/toggle', adminAuth, async (req, res) => {
  const { data: cur } = await supabase.from('marketing_banners')
    .select('is_active').eq('id', req.params.id).maybeSingle();
  if (!cur) return res.status(404).json({ error: 'Banner not found' });
  const { data, error } = await supabase.from('marketing_banners')
    .update({ is_active: !cur.is_active }).eq('id', req.params.id).select().single();
  if (error) return handleError(res, error);
  res.json({ success: true, data: map.banner(data) });
});
app.delete('/api/admin/banners/:id', adminAuth, async (req, res) => {
  const { error } = await supabase.from('marketing_banners').delete().eq('id', req.params.id);
  if (error) return handleError(res, error);
  res.json({ success: true });
});

// ==================== ADMIN — POSTERS ====================
// A poster is a still or a video the homepage shows to visitors. Validation
// returns a field->message map so the dashboard can mark the offending input
// instead of showing "Save Failed" over a form the manager must then re-read.
function validatePoster(body, { isUpdate = false } = {}) {
  const errors = {};
  const title = String(body.title || '').trim();
  const url   = String(body.imageUrl || '').trim();
  const type  = body.mediaType === 'video' ? 'video' : 'image';

  if (!title) errors.title = 'Give the poster a title.';
  else if (title.length > 120) errors.title = 'Keep the title under 120 characters.';

  if (!url) {
    errors.imageUrl = type === 'video' ? 'Upload a video or paste a link.' : 'Upload an image or paste a link.';
  } else if (/^data:/i.test(url)) {
    // Belt and braces with the database CHECK. A data: URI here would be stored
    // in Postgres and re-sent to every homepage visitor in full.
    errors.imageUrl = 'Inline image data is not accepted. Upload the file instead.';
  } else if (!/^https?:\/\//i.test(url)) {
    errors.imageUrl = 'Must be a full link starting with https://';
  } else if (url.length > 2048) {
    errors.imageUrl = 'That link is too long.';
  }

  // A hosted video needs a still to show before it plays and when autoplay is
  // refused. Embeds (YouTube/Vimeo) carry their own, so they are exempt.
  if (type === 'video' && url && !/(youtube|youtu\.be|vimeo)/i.test(url) && !String(body.thumbUrl || '').trim()) {
    errors.imageUrl = 'This video has no preview frame. Re-upload it so one can be generated.';
  }

  if (String(body.caption || '').length > 100) errors.caption = 'Keep the caption under 100 characters.';

  const start = body.startDate || null, end = body.endDate || null;
  if (start && end && end < start) errors.endDate = 'The end date is before the start date.';

  const order = body.displayOrder;
  if (order !== undefined && order !== null && order !== '' && !Number.isFinite(+order)) {
    errors.displayOrder = 'Display order must be a number.';
  }

  return { errors, valid: Object.keys(errors).length === 0 };
}

function toPosterDB(b) {
  const type = b.mediaType === 'video' ? 'video' : 'image';
  return {
    title:        String(b.title || '').trim(),
    image_url:    String(b.imageUrl || '').trim(),
    caption:      b.caption ? String(b.caption).trim() : null,
    media_type:   type,
    storage_path: b.storagePath || null,
    thumb_url:    b.thumbUrl  || null,
    thumb_path:   b.thumbPath || null,
    mime_type:    b.mimeType || null,
    file_size:    Number.isFinite(+b.fileSize) ? +b.fileSize : null,
    width:        Number.isFinite(+b.width)  ? +b.width  : null,
    height:       Number.isFinite(+b.height) ? +b.height : null,
    is_active:    b.isActive !== false,
    start_date:   b.startDate || null,
    end_date:     b.endDate   || null,
    display_order: Number.isFinite(+b.displayOrder) ? +b.displayOrder : 0,
  };
}

// Same direct-to-Storage flow as the gallery: the browser PUTs the file to
// Supabase itself. Vercel caps a serverless request body at 4.5 MB, so routing
// a video through the API was never going to work — which is why the form only
// ever offered a URL box for video.
app.post('/api/admin/posters/upload-url', adminAuth, async (req, res) => {
  const { fileName, mimeType, fileSize } = req.body;

  if (!GALLERY_MIME[mimeType]) {
    return res.status(400).json({
      error: `Unsupported file type${mimeType ? ` (${mimeType})` : ''}. Use JPG, PNG, WebP, GIF, MP4 or WebM.`,
      fields: { imageUrl: 'That file type is not supported.' },
    });
  }
  if (Number.isFinite(+fileSize) && +fileSize > GALLERY_MAX_BYTES) {
    return res.status(400).json({
      error: `File is ${(+fileSize / 1048576).toFixed(1)} MB — the limit is ${GALLERY_MAX_BYTES / 1048576} MB.`,
      fields: { imageUrl: `That file is ${(+fileSize / 1048576).toFixed(1)} MB. The limit is ${GALLERY_MAX_BYTES / 1048576} MB.` },
    });
  }

  const path = storageKey(fileName, mimeType, POSTER_PREFIX);
  const { data, error } = await supabase.storage.from(GALLERY_BUCKET).createSignedUploadUrl(path);
  if (error) return handleError(res, error);

  const { data: pub } = supabase.storage.from(GALLERY_BUCKET).getPublicUrl(path);
  res.json({
    success: true,
    data: { path, token: data.token, signedUrl: data.signedUrl, publicUrl: pub.publicUrl, cacheControl: 'max-age=31536000' },
  });
});

app.get('/api/admin/posters', adminAuth, async (req, res) => {
  const { data, error } = await supabase.from('posters').select('*').order('display_order');
  if (error) return handleError(res, error);
  res.json({ success: true, data: data.map(map.poster) });
});

app.post('/api/admin/posters', adminAuth, async (req, res) => {
  const { errors, valid } = validatePoster(req.body);
  if (!valid) return res.status(400).json({ error: 'Please correct the highlighted fields.', fields: errors });

  const { data, error } = await supabase.from('posters').insert(toPosterDB(req.body)).select().single();
  if (error) {
    // The upload already landed in Storage. Nothing references it now, so drop
    // it rather than leaving an object nobody can see or delete.
    await removeGalleryObject(req.body.storagePath);
    return handleError(res, error);
  }
  res.status(201).json({ success: true, data: map.poster(data) });
});

app.put('/api/admin/posters/:id', adminAuth, async (req, res) => {
  const { errors, valid } = validatePoster(req.body, { isUpdate: true });
  if (!valid) return res.status(400).json({ error: 'Please correct the highlighted fields.', fields: errors });

  const { data: cur } = await supabase.from('posters').select('storage_path, thumb_path').eq('id', req.params.id).maybeSingle();

  const { data, error } = await supabase.from('posters')
    .update(toPosterDB(req.body)).eq('id', req.params.id).select().maybeSingle();
  if (error) return handleError(res, error);
  if (!data) return res.status(404).json({ error: 'Poster not found' });

  // Media was replaced: the old objects are now unreferenced. Removed after the
  // row is safely updated, so a failed write never destroys the live poster.
  if (cur?.storage_path && cur.storage_path !== data.storage_path) {
    await removeGalleryObject(cur.storage_path);
  }
  if (cur?.thumb_path && cur.thumb_path !== data.thumb_path) {
    await removeGalleryObject(cur.thumb_path);
  }
  res.json({ success: true, data: map.poster(data) });
});

app.patch('/api/admin/posters/:id/toggle', adminAuth, async (req, res) => {
  const { data: cur } = await supabase.from('posters').select('is_active').eq('id', req.params.id).maybeSingle();
  if (!cur) return res.status(404).json({ error: 'Poster not found' });
  const { data, error } = await supabase.from('posters').update({ is_active: !cur.is_active }).eq('id', req.params.id).select().single();
  if (error) return handleError(res, error);
  res.json({ success: true, data: map.poster(data) });
});

app.delete('/api/admin/posters/:id', adminAuth, async (req, res) => {
  const { data: cur } = await supabase.from('posters').select('storage_path, thumb_path').eq('id', req.params.id).maybeSingle();
  // Report a poster that is not there as not there. Reporting success for a
  // delete that deleted nothing hides the fact that the dashboard's list is
  // stale, so the manager keeps clicking a row that is already gone.
  if (!cur) return res.status(404).json({ error: 'Poster not found' });
  const { error } = await supabase.from('posters').delete().eq('id', req.params.id);
  if (error) return handleError(res, error);
  // Delete the row first: an object without a row is invisible clutter, but a
  // row pointing at a deleted object is a broken poster on the homepage.
  await removeGalleryObject(cur?.storage_path);
  await removeGalleryObject(cur?.thumb_path);
  res.json({ success: true });
});

// ==================== ADMIN — BOOKINGS ====================
app.get('/api/admin/bookings', adminAuth, async (req, res) => {
  // Ordered by enquired_at, not created_at. A booking entered today for an
  // enquiry that came in three months ago belongs three months back in the
  // list — sorting by row creation would float every backfilled job to the
  // top and make the pipeline unreadable the first week Quick Add is used.
  // COALESCE via the fallback ordering: rows written before the provenance
  // migration have a NULL enquired_at and fall back to created_at in the map.
  const { data, error } = await supabase.from('bookings').select('*')
    .order('enquired_at', { ascending: false, nullsFirst: false })
    .order('created_at',  { ascending: false });
  if (error) return handleError(res, error);
  res.json({ success: true, data: data.map(map.booking) });
});

// The arrival paths a booking can have. Kept in one place because the
// dashboard's Quick Add form, the CHECK constraint in
// 2026-08-30_booking_provenance.sql and any future import all have to agree —
// free text here would be fatal to the analytics within a month, since
// 'WhatsApp', 'whatsapp' and 'Whats app' are three channels to a GROUP BY and
// one channel to a person.
const ENTRY_CHANNELS = ['web-form', 'whatsapp', 'phone', 'walk-in', 'referral', 'repeat', 'instagram', 'other'];
const BOOKING_STATUSES = ['pending', 'confirmed', 'completed', 'cancelled'];

/**
 * QUICK ADD — the bookings the system never sees.
 *
 * Most of this business arrives by phone, by WhatsApp, and by somebody's
 * cousin. Until this endpoint existed none of it was recorded, so every figure
 * computed from the bookings table described the website rather than the
 * business — and pointed the marketing budget at the only channel that could
 * be measured.
 *
 * Four required fields, deliberately: name, phone, event date, channel.
 * Everything else is fillable later from the normal edit form. Coverage only
 * climbs if entering a booking is easier than not entering it, and every extra
 * required field is a reason to do it after the event, which means never.
 */
app.post('/api/admin/bookings', adminAuth, async (req, res) => {
  const errors = {};
  const name  = String(req.body.name  || '').trim();
  const phone = String(req.body.phone || '').trim();

  if (name.length < 2)   errors.name = 'Enter the client\'s name.';
  if (name.length > 120) errors.name = 'Name is too long.';

  const phoneDigits = phone.replace(/[\s()-]/g, '');
  if (!/^(?:\+?254|0)[17]\d{8}$/.test(phoneDigits)) {
    errors.phone = 'Enter a valid Kenyan number, e.g. 0712 345 678.';
  }
  const normalisedPhone = phoneDigits.replace(/^\+/, '').replace(/^0/, '254');

  // Backdating is allowed here, unlike the public form — the whole point is to
  // record events that already happened. What is not allowed is a date so far
  // out that it is obviously a typo in the year.
  const eventDate = req.body.eventDate || null;
  if (eventDate && !/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) errors.eventDate = 'Invalid date.';

  const entryChannel = String(req.body.entryChannel || '').trim();
  if (!ENTRY_CHANNELS.includes(entryChannel)) {
    errors.entryChannel = `How did they get in touch? One of: ${ENTRY_CHANNELS.join(', ')}.`;
  }

  const status = req.body.status || 'confirmed';
  if (!BOOKING_STATUSES.includes(status)) errors.status = 'Unknown status.';

  // enquired_at defaults to now, but a job being typed up from a WhatsApp
  // thread should carry the date of the message, not the date of the typing.
  const now = new Date();
  let enquiredAt = now;
  if (req.body.enquiredAt) {
    const parsed = new Date(req.body.enquiredAt);
    if (Number.isNaN(parsed.getTime())) errors.enquiredAt = 'Invalid date.';
    else if (parsed > new Date(now.getTime() + 60000)) errors.enquiredAt = 'They cannot have got in touch in the future.';
    else enquiredAt = parsed;
  }

  if (Object.keys(errors).length) {
    return res.status(400).json({ error: 'Please correct the highlighted fields.', fields: errors });
  }

  // Duplicate check on the phone number. Two people entering the same phoned
  // enquiry — or one person entering it twice because they were not sure it
  // saved — is the failure mode that quietly doubles the arrival rate. Warn
  // rather than refuse: a repeat client genuinely does book twice, so the
  // decision belongs to the person looking at both rows.
  if (!req.body.confirmDuplicate) {
    const since = new Date(Date.now() - 90 * 86400000).toISOString();
    const { data: dupes } = await supabase.from('bookings')
      .select('id, name, event_date, status, created_at')
      .eq('phone', normalisedPhone)
      .gte('created_at', since)
      .limit(3);
    if (dupes && dupes.length) {
      return res.status(409).json({
        error: 'There is already a recent enquiry from this number.',
        duplicates: dupes.map(map.booking),
        hint: 'Send confirmDuplicate: true to add it anyway.',
      });
    }
  }

  const row = {
    name,
    phone:            normalisedPhone,
    email:            String(req.body.email || '').trim() || null,
    event_date:       eventDate,
    event_type:       req.body.eventType || null,
    venue:            req.body.venue     || null,
    guest_count:      req.body.guestCount || null,
    budget:           req.body.budget     || null,
    services:         toTextArray(req.body.services),
    event_details:    req.body.specialRequests || null,
    notes:            req.body.notes || null,
    source:           req.body.source || null,
    // `channel` is "which page drove this" and there is no page — nobody
    // clicked anything, somebody phoned. Left null rather than invented.
    entry_channel:    entryChannel,
    status,
    enquired_at:      enquiredAt.toISOString(),
    // When a human typed it in — always now, never backdated. This is the
    // column that measures how far behind the record-keeping is running, and
    // it can only do that if it is never allowed to lie.
    entered_at:       now.toISOString(),
    entry_mode:       'staff-entered',
    handled_by:       req.admin?.username || req.admin?.role || null,
  };

  // A booking entered as anything other than pending has, by definition,
  // already been responded to — someone spoke to this client before typing
  // it up. Stamping it keeps the response-time figures honest instead of
  // showing a months-old enquiry as still unanswered.
  if (status !== 'pending') row.responded_at = now.toISOString();

  const { data, error } = await insertBooking(row);
  if (error) return handleError(res, error);

  await createNotification(
    'booking',
    'Booking added by hand',
    `${name} (${normalisedPhone}) — ${row.event_type || 'Event'} on ${row.event_date || 'TBD'}, via ${entryChannel}`,
    data.id, 'bookings',
  );

  res.status(201).json({ success: true, data: map.booking(data) });
});

app.patch('/api/admin/bookings/:id/status', adminAuth, async (req, res) => {
  const { status } = req.body;
  // Guard the enum: the dashboard pipeline only renders these four keys, so an
  // unexpected value would make the enquiry disappear from the board entirely.
  if (!BOOKING_STATUSES.includes(status)) {
    return res.status(400).json({ error: `Status must be one of: ${BOOKING_STATUSES.join(', ')}` });
  }
  const patch = { status };
  // Stamp the first move off 'pending' as the first response, so the 2-hour
  // promise on the public site becomes a measurable number.
  if (status !== 'pending') {
    const { data: cur } = await supabase.from('bookings').select('responded_at').eq('id', req.params.id).maybeSingle();
    if (!cur?.responded_at) {
      patch.responded_at = new Date().toISOString();
      patch.handled_by   = req.admin?.username || req.admin?.role || null;
    }
  }
  const { data, error } = await updateBooking(req.params.id, patch);
  if (error) return handleError(res, error);
  if (!data) return res.status(404).json({ error: 'Enquiry not found' });
  res.json({ success: true, data: map.booking(data) });
});

app.patch('/api/admin/bookings/:id/notes', adminAuth, async (req, res) => {
  const { notes } = req.body;
  if (notes === undefined) return res.status(400).json({ error: 'notes field is required' });
  if (String(notes).length > 5000) return res.status(400).json({ error: 'Notes are limited to 5000 characters.' });

  const { data, error } = await updateBooking(req.params.id, {
    notes,
    handled_by: req.admin?.username || req.admin?.role || null,
  });

  if (error) {
    // Unlike metadata, a note is text a person typed. If the column is missing
    // we must say so plainly rather than report a success that saved nothing.
    if (error.code === 'PGRST204' && (error.message || '').includes("'notes'")) {
      return res.status(503).json({
        error: 'Notes are not available yet — the database is missing the "notes" column. ' +
               'Run database/migrations/2026-07-27_final_audit_cleanup.sql in Supabase, then try again.',
      });
    }
    return handleError(res, error);
  }
  if (!data) return res.status(404).json({ error: 'Enquiry not found' });
  res.json({ success: true, data: map.booking(data) });
});
app.delete('/api/admin/bookings/:id', adminAuth, async (req, res) => {
  const { error } = await supabase.from('bookings').delete().eq('id', req.params.id);
  if (error) return handleError(res, error);
  res.json({ success: true });
});

// ==================== ADMIN — EMPLOYEES ====================
app.get('/api/admin/employees', adminAuth, ownerOrManager, async (req, res) => {
  const { data, error } = await supabase.from('employees').select('*').order('name');
  if (error) return handleError(res, error);
  res.json({ success: true, data: data.map(map.employee) });
});
app.post('/api/admin/employees', adminAuth, ownerOrManager, async (req, res) => {
  const { data, error } = await supabase.from('employees').insert(toEmployeeDB(req.body)).select().single();
  if (error) return handleError(res, error);
  res.status(201).json({ success: true, data: map.employee(data) });
});
app.put('/api/admin/employees/:id', adminAuth, ownerOrManager, async (req, res) => {
  const { data, error } = await supabase.from('employees').update(toEmployeeDB(req.body)).eq('id', req.params.id).select().maybeSingle();
  if (error) return handleError(res, error);
  if (!data) return res.status(404).json({ error: 'Employee not found' });
  res.json({ success: true, data: map.employee(data) });
});
app.delete('/api/admin/employees/:id', adminAuth, ownerOrManager, async (req, res) => {
  await supabase.from('payroll').delete().eq('employee_id', req.params.id);
  const { error } = await supabase.from('employees').delete().eq('id', req.params.id);
  if (error) return handleError(res, error);
  res.json({ success: true });
});

// ==================== ADMIN — INCIDENTS & LOSSES ====================
//
// Damage, loss, theft and breakdown of equipment, so the analytics can show
// what each job really cost. Design and reasoning: the header of
// database/migrations/2026-12-10_incidents_and_losses.sql. The rules enforced
// here:
//
//   • The owner (admin) and the manager can both report an incident. The
//     manager is the one on site, and an incident typed in days later from
//     memory is the one that never gets typed in.
//   • Only the owner sees or sets money, the person on duty, the status and
//     voids. The manager's view is stripped on the server, not hidden in the
//     page, the same rule operationalAnalytics() follows.
//   • A manager can correct the description of an incident they reported
//     until the owner has assessed it; after that it is the owner's record.
//   • There is no delete route. The database refuses deletes too.

const INCIDENT_KINDS    = ['damage', 'loss', 'theft', 'breakdown'];
const INCIDENT_CAUSES   = ['crew', 'client', 'venue', 'power_weather', 'transport', 'unknown'];
const INCIDENT_ITEMS    = ['camera', 'lens', 'audio', 'lighting', 'led_screen', 'drone', 'power', 'cable', 'booth', 'other'];
const INCIDENT_STATUSES = ['reported', 'assessed', 'resolved', 'written_off', 'void'];
const RECOVERY_SOURCES  = ['insurance', 'client', 'venue', 'staff', 'other'];

function incidentStaff(req, res, next) {
  if (!['admin', 'manager'].includes(req.admin?.role)) {
    return res.status(403).json({ error: 'Only the owner and the manager can record incidents.' });
  }
  next();
}

const moneyOrNull = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

function incidentView(r, full) {
  if (!r) return r;
  const base = {
    id: r.id, reference: r.reference, bookingId: r.booking_id, serviceId: r.service_id,
    occurredOn: r.occurred_on, kind: r.kind, cause: r.cause, itemCategory: r.item_category,
    item: r.item, description: r.description, status: r.status,
    open: r.status === 'reported' || r.status === 'assessed',
    reportedBy: r.reported_by, createdAt: r.created_at, updatedAt: r.updated_at,
  };
  if (!full) return base;
  const cost = moneyOrNull(r.actual_cost ?? r.estimated_cost);
  const recovered = Number(r.recovered_amount || 0);
  return {
    ...base,
    onDuty: r.on_duty,
    estimatedCost: moneyOrNull(r.estimated_cost),
    actualCost: moneyOrNull(r.actual_cost),
    recoveredAmount: recovered,
    recoveredFrom: r.recovered_from,
    voidReason: r.void_reason,
    assessedBy: r.assessed_by,
    loss: cost,
    netLoss: cost === null ? null : Math.max(cost - recovered, 0),
  };
}

// Turns a request body into a row patch. Only keys present in the body are
// written, so PATCH can change one field without restating the rest.
// `existing` is the current row on update, used for the cross-field rules.
function readIncident(body, { full, existing }) {
  const errors = {};
  const row = {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

  if (has('occurredOn') || !existing) {
    const d = body.occurredOn;
    const tomorrow = new Date(Date.now() + 864e5).toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d || '') || isNaN(Date.parse(d))) errors.occurredOn = 'Choose the date it happened.';
    else if (d > tomorrow) errors.occurredOn = 'That date is in the future.';
    else row.occurred_on = d;
  }
  if (has('kind') || !existing) {
    if (!INCIDENT_KINDS.includes(body.kind)) errors.kind = 'Choose what happened: damage, loss, theft or breakdown.';
    else row.kind = body.kind;
  }
  if (has('cause')) {
    if (!INCIDENT_CAUSES.includes(body.cause)) errors.cause = 'Choose a cause, or "Not known".';
    else row.cause = body.cause;
  }
  if (has('itemCategory') || !existing) {
    if (!INCIDENT_ITEMS.includes(body.itemCategory)) errors.itemCategory = 'Choose the type of equipment.';
    else row.item_category = body.itemCategory;
  }
  if (has('item') || !existing) {
    const v = text(body.item, 120);
    if (v.length < 2) errors.item = 'Say which item, e.g. "Canon R6 body" or "Sony 24-70 lens".';
    else row.item = v;
  }
  if (has('description')) row.description = text(body.description, 2000) || null;
  for (const [k, col] of [['bookingId', 'booking_id'], ['serviceId', 'service_id']]) {
    if (!has(k)) continue;
    if (!body[k]) row[col] = null;
    else if (!UUID_RE.test(body[k])) errors[k] = 'That reference is not valid.';
    else row[col] = body[k];
  }

  if (full) {
    for (const [k, col] of [['estimatedCost', 'estimated_cost'], ['actualCost', 'actual_cost'], ['recoveredAmount', 'recovered_amount']]) {
      if (!has(k)) continue;
      const v = moneyOrNull(body[k]);
      if (v !== null && (!Number.isFinite(v) || v < 0)) errors[k] = 'Enter an amount in KES, e.g. 30000.';
      else if (v !== null && v > 100000000) errors[k] = 'That amount looks wrong. Check for an extra digit.';
      else row[col] = k === 'recoveredAmount' ? (v ?? 0) : v;
    }
    if (has('recoveredFrom')) {
      if (body.recoveredFrom && !RECOVERY_SOURCES.includes(body.recoveredFrom)) errors.recoveredFrom = 'Choose who paid it back.';
      else row.recovered_from = body.recoveredFrom || null;
    }
    if (has('onDuty')) row.on_duty = text(body.onDuty, 200) || null;
    if (has('voidReason')) row.void_reason = text(body.voidReason, 500) || null;
    if (has('status')) {
      if (!INCIDENT_STATUSES.includes(body.status)) errors.status = 'Choose a status.';
      else row.status = body.status;
    }
  }

  // Cross-field rules, checked against the row as it will be after the write.
  // The database enforces the same rules; checking here gives a message that
  // names the field instead of a constraint name.
  const after = { status: 'reported', estimated_cost: null, actual_cost: null, recovered_amount: 0, ...(existing || {}), ...row };

  // Entering a figure on a freshly reported incident is the assessment, so
  // move it along unless the owner chose a status explicitly.
  if (full && !has('status') && after.status === 'reported' && (after.estimated_cost !== null || after.actual_cost !== null)) {
    row.status = after.status = 'assessed';
  }
  const cost = after.actual_cost ?? after.estimated_cost;
  if (['resolved', 'written_off'].includes(after.status) && after.actual_cost === null) {
    errors.actualCost = after.status === 'written_off'
      ? 'Enter what it cost to replace before writing it off.'
      : 'Enter the final repair cost before marking it resolved.';
  }
  if (after.status === 'assessed' && cost === null) errors.estimatedCost = 'Enter an estimate (or the actual cost) to mark it assessed.';
  if (Number(after.recovered_amount) > 0) {
    if (cost === null || Number(after.recovered_amount) > Number(cost)) errors.recoveredAmount = 'Money recovered cannot be more than the cost.';
    if (!(after.recovered_from)) errors.recoveredFrom = 'Say who paid it back.';
  }
  if (after.status === 'void' && !(after.void_reason || '').trim()) errors.voidReason = 'Give a reason for voiding it, e.g. "entered twice".';

  return { row, errors };
}

function incidentDbError(res, error) {
  if (error?.code === '23503') return res.status(400).json({ error: 'That event or service no longer exists. Choose another.' });
  if (error?.code === '23514') return res.status(400).json({ error: 'Those figures do not fit together. Check the costs, the amount recovered and the status.' });
  return handleError(res, error);
}

app.get('/api/admin/incidents', adminAuth, incidentStaff, async (req, res) => {
  const full = req.admin.role === 'admin';
  let q = supabase.from('incidents').select('*').order('occurred_on', { ascending: false }).order('created_at', { ascending: false }).limit(500);
  if (UUID_RE.test(req.query.bookingId || '')) q = q.eq('booking_id', req.query.bookingId);
  if (req.query.status === 'open')   q = q.in('status', ['reported', 'assessed']);
  if (req.query.status === 'closed') q = q.in('status', ['resolved', 'written_off']);
  if (req.query.status === 'void')   q = q.eq('status', 'void');
  if (req.query.status !== 'void' && req.query.status !== 'all') q = q.neq('status', 'void');
  const { data, error } = await q;
  if (error) return handleError(res, error);
  res.json({ success: true, data: data.map((r) => incidentView(r, full)), scope: full ? 'full' : 'operational' });
});

app.post('/api/admin/incidents', adminAuth, incidentStaff, async (req, res) => {
  const full = req.admin.role === 'admin';
  const { row, errors } = readIncident(req.body || {}, { full, existing: null });
  if (Object.keys(errors).length) return res.status(400).json({ error: 'Please correct the highlighted fields.', fields: errors });
  const actor = req.admin?.username || req.admin?.role || null;
  row.reported_by = actor;
  row.updated_by  = actor;
  if (full && (row.estimated_cost != null || row.actual_cost != null)) row.assessed_by = actor;
  const { data, error } = await supabase.from('incidents').insert(row).select().single();
  if (error) return incidentDbError(res, error);
  res.status(201).json({ success: true, data: incidentView(data, full) });
});

app.patch('/api/admin/incidents/:id', adminAuth, incidentStaff, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Incident not found' });
  const full = req.admin.role === 'admin';
  const { data: existing, error: readErr } = await supabase.from('incidents').select('*').eq('id', req.params.id).maybeSingle();
  if (readErr) return handleError(res, readErr);
  if (!existing) return res.status(404).json({ error: 'Incident not found' });

  if (!full && existing.status !== 'reported') {
    return res.status(403).json({ error: 'The owner has already assessed this incident. Ask them to make the change.' });
  }
  if (existing.status === 'void' && req.body?.status !== undefined && req.body.status !== 'void' && !full) {
    return res.status(403).json({ error: 'Only the owner can restore a voided incident.' });
  }

  const { row, errors } = readIncident(req.body || {}, { full, existing });
  if (Object.keys(errors).length) return res.status(400).json({ error: 'Please correct the highlighted fields.', fields: errors });
  if (!Object.keys(row).length) return res.json({ success: true, data: incidentView(existing, full) });

  const actor = req.admin?.username || req.admin?.role || null;
  row.updated_by = actor;
  const moneyTouched = ['estimated_cost', 'actual_cost', 'recovered_amount'].some((k) => k in row);
  if (full && moneyTouched) row.assessed_by = actor;

  const { data, error } = await supabase.from('incidents').update(row).eq('id', req.params.id).select().maybeSingle();
  if (error) return incidentDbError(res, error);
  res.json({ success: true, data: incidentView(data, full) });
});

// Who changed what, and when. Owner only: the history includes every cost.
app.get('/api/admin/incidents/:id/history', adminAuth, adminOnly, async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json({ error: 'Incident not found' });
  const { data, error } = await supabase.from('incident_events').select('*')
    .eq('incident_id', req.params.id).order('created_at', { ascending: true });
  if (error) return handleError(res, error);
  res.json({ success: true, data: data.map((e) => ({ id: e.id, action: e.action, actor: e.actor, changes: e.changes, at: e.created_at })) });
});

// ==================== ADMIN — PAYROLL ====================
app.get('/api/admin/payroll', adminAuth, ownerOrManager, async (req, res) => {
  const { data, error } = await supabase.from('payroll').select('*').order('created_at', { ascending: false });
  if (error) return handleError(res, error);
  res.json({ success: true, data: data.map(map.payroll) });
});
app.post('/api/admin/payroll', adminAuth, ownerOrManager, async (req, res) => {
  const { data, error } = await supabase.from('payroll').insert(toPayrollDB(req.body)).select().single();
  if (error) return handleError(res, error);
  // The stored row, not the payload — they agree today, but the row is the one
  // the stats are actually computed from.
  await syncEmployeeStats(data.employee_id);
  res.status(201).json({ success: true, data: map.payroll(data) });
});
app.put('/api/admin/payroll/:id', adminAuth, ownerOrManager, async (req, res) => {
  // Read the employee this row pointed at BEFORE the update. Moving a payment
  // from one employee to another has to resync both, or the person it left
  // keeps the event count and rating average of work that is no longer theirs.
  const { data: prev } = await supabase.from('payroll')
    .select('employee_id').eq('id', req.params.id).maybeSingle();

  const { data, error } = await supabase.from('payroll').update(toPayrollDB(req.body)).eq('id', req.params.id).select().maybeSingle();
  if (error) return handleError(res, error);
  if (!data) return res.status(404).json({ error: 'Payment not found' });

  await syncEmployeeStats(data.employee_id);
  if (prev?.employee_id && prev.employee_id !== data.employee_id) {
    await syncEmployeeStats(prev.employee_id);
  }
  res.json({ success: true, data: map.payroll(data) });
});
app.delete('/api/admin/payroll/:id', adminAuth, ownerOrManager, async (req, res) => {
  const { data: rec } = await supabase.from('payroll').select('employee_id').eq('id', req.params.id).single();
  const { error } = await supabase.from('payroll').delete().eq('id', req.params.id);
  if (error) return handleError(res, error);
  if (rec?.employee_id) await syncEmployeeStats(rec.employee_id);
  res.json({ success: true });
});

// ==================== ADMIN — NOTIFICATIONS ====================
app.get('/api/admin/notifications', adminAuth, async (req, res) => {
  const { data, error } = await supabase.from('notifications').select('*').order('created_at', { ascending: false }).limit(50);
  if (error) return handleError(res, error);
  res.json({ success: true, data: data.map(map.notification) });
});
app.patch('/api/admin/notifications/:id/read', adminAuth, async (req, res) => {
  const { error } = await supabase.from('notifications').update({ is_read: true }).eq('id', req.params.id);
  if (error) return handleError(res, error);
  res.json({ success: true });
});
app.patch('/api/admin/notifications/read-all', adminAuth, async (req, res) => {
  const { error } = await supabase.from('notifications').update({ is_read: true }).eq('is_read', false);
  if (error) return handleError(res, error);
  res.json({ success: true });
});
app.delete('/api/admin/notifications/:id', adminAuth, async (req, res) => {
  const { error } = await supabase.from('notifications').delete().eq('id', req.params.id);
  if (error) return handleError(res, error);
  res.json({ success: true });
});

// ==================== ADMIN — SETTINGS ====================
app.get('/api/admin/settings', adminAuth, async (req, res) => {
  const { data, error } = await supabase.from('settings').select('*').order('key');
  if (error) return handleError(res, error);
  res.json({ success: true, data: data.map(map.setting) });
});
app.patch('/api/admin/settings/:key', adminAuth, async (req, res) => {
  const { value } = req.body;
  if (value === undefined) return res.status(400).json({ error: 'value is required' });
  const { data, error } = await supabase.from('settings').update({ value }).eq('key', req.params.key).select().maybeSingle();
  if (error) return handleError(res, error);
  if (!data) return res.status(404).json({ error: `There is no setting called "${req.params.key}".` });
  res.json({ success: true, data: map.setting(data) });
});

// ==================== ADMIN — WORK LOG ====================
//
// A register of work delivered, and the company's acceptance of it.
//
// The point is separation of duties. The developer records what was delivered;
// only the owner can accept it; acceptance locks the entry and is stamped with
// who and when. Every status change is appended to work_item_events by a
// database trigger, so the history exists even if a row is edited later. A log
// one party can revise after the fact is a claim, not evidence.

const WORK_STATUSES  = ['delivered', 'accepted', 'rejected', 'invoiced', 'paid'];
const WORK_CATEGORIES = ['feature', 'fix', 'security', 'performance', 'documentation', 'infrastructure', 'other'];

// The owner. `developer` is deliberately excluded — signing off your own
// invoice is exactly what this table exists to prevent.
function ownerOnly(req, res, next) {
  if (req.admin?.role !== 'admin') {
    return res.status(403).json({ error: 'Only the business owner can accept, invoice or mark work as paid.' });
  }
  next();
}

// Either party may read the register and add entries.
function workLogAccess(req, res, next) {
  if (!['admin', 'developer'].includes(req.admin?.role)) {
    return res.status(403).json({ error: 'The work log is visible to the owner and the developer only.' });
  }
  next();
}

function validateWorkItem(b, { isUpdate = false } = {}) {
  const errors = {};
  const title = String(b.title ?? '').trim();

  if (!isUpdate || b.title !== undefined) {
    if (title.length < 4)   errors.title = 'Describe the work in a few words at least.';
    if (title.length > 160) errors.title = 'Keep the title under 160 characters.';
  }
  if (b.category && !WORK_CATEGORIES.includes(b.category)) {
    errors.category = `Category must be one of: ${WORK_CATEGORIES.join(', ')}`;
  }
  if (b.deliveredOn && !/^\d{4}-\d{2}-\d{2}$/.test(b.deliveredOn)) errors.deliveredOn = 'Invalid date.';
  if (b.deliveredOn && b.deliveredOn > new Date().toISOString().split('T')[0]) {
    errors.deliveredOn = 'Work cannot be delivered in the future.';
  }
  if (b.fee !== undefined && b.fee !== null && b.fee !== '') {
    const f = Number(b.fee);
    if (!Number.isFinite(f) || f < 0) errors.fee = 'Enter the agreed fee in KES, or leave it blank.';
    else if (f > 100000000)           errors.fee = 'That figure looks wrong — check for an extra digit.';
  }
  if (b.hours !== undefined && b.hours !== null && b.hours !== '') {
    const h = Number(b.hours);
    if (!Number.isFinite(h) || h < 0 || h > 10000) errors.hours = 'Enter hours as a number.';
  }
  return errors;
}

function toWorkItemDB(b) {
  const row = {};
  if (b.title       !== undefined) row.title    = String(b.title).trim();
  if (b.summary     !== undefined) row.summary  = b.summary?.trim() || null;
  if (b.category    !== undefined) row.category = WORK_CATEGORIES.includes(b.category) ? b.category : 'other';
  if (b.deliveredOn !== undefined) row.delivered_on = b.deliveredOn || new Date().toISOString().split('T')[0];
  if (b.fee         !== undefined) row.fee   = (b.fee === '' || b.fee === null) ? null : Number(b.fee);
  if (b.hours       !== undefined) row.hours = (b.hours === '' || b.hours === null) ? null : Number(b.hours);
  if (b.evidence    !== undefined) row.evidence = b.evidence?.trim() || null;
  if (b.notes       !== undefined) row.notes    = b.notes?.trim() || null;
  // status, locked, accepted_by and the timestamps are never taken from a
  // payload — they are set only by the transition endpoint below.
  return row;
}

app.get('/api/admin/work-log', adminAuth, workLogAccess, async (req, res) => {
  let q = supabase.from('work_items').select('*', { count: 'exact' });
  if (req.query.status && WORK_STATUSES.includes(req.query.status)) q = q.eq('status', req.query.status);
  if (req.query.from) q = q.gte('delivered_on', req.query.from);
  if (req.query.to)   q = q.lte('delivered_on', req.query.to);
  q = q.order('delivered_on', { ascending: false }).order('created_at', { ascending: false });

  const { data, error, count } = await q;
  if (error) return handleError(res, error);

  const items = data.map(map.workItem);
  const sum = (st) => items.filter(i => st.includes(i.status))
                           .reduce((s, i) => s + (Number(i.fee) || 0), 0);

  res.json({
    success: true,
    data: items,
    meta: {
      total: count ?? items.length,
      // What each side cares about: the developer wants to know what is still
      // unpaid; the owner wants to know what is committed but not yet invoiced.
      totals: {
        delivered:   sum(['delivered']),
        accepted:    sum(['accepted']),
        invoiced:    sum(['invoiced']),
        paid:        sum(['paid']),
        outstanding: sum(['accepted', 'invoiced']),
        hours:       items.reduce((s, i) => s + (Number(i.hours) || 0), 0),
      },
      counts: WORK_STATUSES.reduce((a, s) => (a[s] = items.filter(i => i.status === s).length, a), {}),
    },
  });
});

app.get('/api/admin/work-log/:id/history', adminAuth, workLogAccess, async (req, res) => {
  const { data, error } = await supabase.from('work_item_events')
    .select('*').eq('item_id', req.params.id).order('created_at', { ascending: true });
  if (error) return handleError(res, error);
  res.json({
    success: true,
    data: (data || []).map(e => ({
      id: e.id, from: e.from_status, to: e.to_status,
      actor: e.actor, note: e.note, at: e.created_at,
    })),
  });
});

app.post('/api/admin/work-log', adminAuth, workLogAccess, async (req, res) => {
  const errors = validateWorkItem(req.body);
  if (Object.keys(errors).length) {
    return res.status(400).json({ error: 'Please correct the highlighted fields.', fields: errors });
  }
  const row = toWorkItemDB(req.body);
  row.created_by = req.admin?.username || req.admin?.role || null;
  row.status = 'delivered';

  const { data, error } = await supabase.from('work_items').insert(row).select().single();
  if (error) return handleError(res, error);
  res.status(201).json({ success: true, data: map.workItem(data) });
});

app.put('/api/admin/work-log/:id', adminAuth, workLogAccess, async (req, res) => {
  const { data: cur } = await supabase.from('work_items')
    .select('id, locked, status').eq('id', req.params.id).maybeSingle();
  if (!cur) return res.status(404).json({ error: 'Work item not found' });

  // Once the owner has accepted, the description of what they accepted cannot
  // change. Otherwise the signature is against a moving target.
  if (cur.locked) {
    return res.status(409).json({
      error: `This entry was accepted by the owner and is now read-only. Add a new entry instead if further work was done.`,
    });
  }

  const errors = validateWorkItem(req.body, { isUpdate: true });
  if (Object.keys(errors).length) {
    return res.status(400).json({ error: 'Please correct the highlighted fields.', fields: errors });
  }
  const { data, error } = await supabase.from('work_items')
    .update(toWorkItemDB(req.body)).eq('id', req.params.id).select().single();
  if (error) return handleError(res, error);
  res.json({ success: true, data: map.workItem(data) });
});

// The only route that changes status. Transitions are explicit so the register
// cannot jump straight from delivered to paid without a recorded acceptance.
const WORK_TRANSITIONS = {
  delivered: ['accepted', 'rejected'],
  rejected:  ['delivered'],
  accepted:  ['invoiced'],
  invoiced:  ['paid'],
  paid:      [],
};

app.patch('/api/admin/work-log/:id/status', adminAuth, ownerOnly, async (req, res) => {
  const { status, note, invoiceRef } = req.body;
  if (!WORK_STATUSES.includes(status)) {
    return res.status(400).json({ error: `Status must be one of: ${WORK_STATUSES.join(', ')}` });
  }
  const { data: cur } = await supabase.from('work_items')
    .select('id, status, fee, title').eq('id', req.params.id).maybeSingle();
  if (!cur) return res.status(404).json({ error: 'Work item not found' });

  const allowed = WORK_TRANSITIONS[cur.status] || [];
  if (!allowed.includes(status)) {
    return res.status(409).json({
      error: allowed.length
        ? `A "${cur.status}" entry can only move to: ${allowed.join(' or ')}.`
        : `A "${cur.status}" entry is final and cannot be changed.`,
    });
  }
  if (status === 'rejected' && !String(note || '').trim()) {
    // Rejecting without a reason gives the developer nothing to act on.
    return res.status(400).json({ error: 'Give a reason so the work can be corrected.', fields: { note: 'Required.' } });
  }

  const actor = req.admin?.username || req.admin?.role || null;
  const patch = { status };

  if (status === 'accepted') {
    patch.accepted_by = actor;
    patch.accepted_at = new Date().toISOString();
    patch.locked = true;                 // the signature is against a fixed record
    patch.rejected_reason = null;
  }
  if (status === 'rejected') {
    patch.rejected_reason = String(note).trim();
    patch.locked = false;                // must be editable to be corrected
  }
  if (status === 'delivered') { patch.locked = false; patch.rejected_reason = null; }
  if (status === 'invoiced')  { patch.invoiced_at = new Date().toISOString(); patch.invoice_ref = invoiceRef?.trim() || null; }
  if (status === 'paid')      { patch.paid_at = new Date().toISOString(); }

  const { data, error } = await supabase.from('work_items')
    .update(patch).eq('id', req.params.id).select().single();
  if (error) return handleError(res, error);
  res.json({ success: true, data: map.workItem(data) });
});

app.delete('/api/admin/work-log/:id', adminAuth, workLogAccess, async (req, res) => {
  const { data: cur } = await supabase.from('work_items')
    .select('locked, status').eq('id', req.params.id).maybeSingle();
  if (!cur) return res.status(404).json({ error: 'Work item not found' });

  // An accepted entry is part of a financial record. Rejecting is the way to
  // remove something from the total; deleting would erase the trail with it.
  if (cur.locked || cur.status !== 'delivered') {
    return res.status(409).json({
      error: 'Only an entry that has not been accepted can be deleted. This one is part of the agreed record.',
    });
  }
  const { error } = await supabase.from('work_items').delete().eq('id', req.params.id);
  if (error) return handleError(res, error);
  res.json({ success: true });
});

// ==================== ADMIN — TRAINING GUIDES ====================
app.get('/api/admin/training', adminAuth, async (req, res) => {
  const role = req.admin?.role;
  let q = supabase.from('training_guides').select('*').order('display_order');
  // Managers see only what is published and aimed at them.
  if (role === 'manager') q = q.eq('is_published', true).in('audience', ['manager', 'both']);

  const { data, error } = await q;
  if (error) return handleError(res, error);
  res.json({ success: true, data: (data || []).map(map.trainingGuide) });
});

app.put('/api/admin/training/:id', adminAuth, ownerOrManager, async (req, res) => {
  const row = {};
  if (req.body.title    !== undefined) row.title = String(req.body.title).trim();
  if (req.body.intro    !== undefined) row.intro = req.body.intro?.trim() || null;
  if (req.body.icon     !== undefined) row.icon  = req.body.icon?.trim() || 'fa-book';
  if (req.body.audience !== undefined) row.audience = ['manager','admin','both'].includes(req.body.audience) ? req.body.audience : 'manager';
  if (req.body.steps    !== undefined) row.steps = Array.isArray(req.body.steps) ? req.body.steps : [];
  if (req.body.isPublished !== undefined) row.is_published = req.body.isPublished !== false;
  if (req.body.displayOrder !== undefined) row.display_order = Number(req.body.displayOrder) || 0;
  // Stamped on every save: a guide nobody has checked since the screen changed
  // is worse than no guide, so the date has to be visible.
  row.last_reviewed_on = new Date().toISOString().split('T')[0];
  row.updated_by = req.admin?.username || req.admin?.role || null;

  const { data, error } = await supabase.from('training_guides')
    .update(row).eq('id', req.params.id).select().maybeSingle();
  if (error) return handleError(res, error);
  if (!data) return res.status(404).json({ error: 'Guide not found' });
  res.json({ success: true, data: map.trainingGuide(data) });
});

// ==================== ADMIN — DASHBOARD STATS ====================
// ==================== ADMIN — ANALYTICS ====================
//
// One endpoint, one database round trip. The aggregation lives in the
// analytics_summary() SQL function rather than here or in the browser: the old
// tab pulled every booking, review, banner and gallery row into the client and
// summed them there, which is correct at one booking and unbounded at scale.

const ANALYTICS_MAX_DAYS = 730;   // two years; beyond that use an export

// Money is financial data about identifiable clients. Managers run the day to
// day, but revenue, costs and margins are the owner's business — the same line
// already drawn around employees and payroll.
// Strip every figure that describes the company's financial position, leaving
// the operational picture a manager needs to market the business.
//
// Done here rather than by hiding tiles in the dashboard: a manager's token can
// call this endpoint directly, so anything the server sends is disclosed
// whether or not the interface draws it.
//
// Removed: revenue (booked, collected, average deal, outstanding), payroll
// costs, and dataQuality — which counts how many won enquiries still have no
// amount recorded, and is a prompt aimed at the owner.
// Reshaped: byEventType keeps its label and count but loses `value`, the
// revenue each type earned; byMethod goes entirely, being payment totals; the
// daily series keeps enquiries and wins but loses `collected`.
function operationalAnalytics(d) {
  if (!d) return d;
  return {
    period:         d.period,
    enquiries:      d.enquiries,
    reviews:        d.reviews,
    responsiveness: d.responsiveness,

    // The statistics layer is operational, not financial, and the manager is
    // the person who can actually move these numbers.
    //
    // `coverage` in particular has to be here: it is the count of jobs that
    // never got typed in, and the manager is the one who types them in.
    // Withholding it would hide the gap from the only person who can close
    // it — and quietly turn the coverage nudge into decoration.
    //
    // `conversion` and `byService` carry rates and counts, never money.
    // `prior` is needed to explain why a shrunk rate differs from the raw one.
    conversion: d.conversion,
    byService:  d.byService,
    prior:      d.prior,
    coverage:   d.coverage,

    // `pipeline` is deliberately absent — it is denominated in shillings, and
    // the whole point of this split is that the operational view carries none.

    breakdown: {
      byEventType: (d.breakdown?.byEventType || []).map(r => ({ label: r.label, count: r.count })),
    },
    series: (d.series || []).map(r => ({ day: r.day, enquiries: r.enquiries, won: r.won })),
    losses: operationalLosses(d.losses),
    // Lets the dashboard render the manager's view without guessing from
    // which keys happen to be absent.
    scope: 'operational',
  };
}

// The manager's half of loss_summary(): how often, where and why things break,
// with every shilling removed. "Drones: 3 incidents in 4 jobs" is something a
// manager can act on (briefing, packing, a second pilot) without the view
// disclosing what the repairs cost.
function operationalLosses(l) {
  if (!l) return null;
  return {
    period: l.period,
    count: l.count, countPrev: l.countPrev, openCount: l.openCount,
    unlinkedCount: l.unlinkedCount, jobs: l.jobs,
    byCause: (l.byCause || []).map(r => ({ cause: r.cause, count: r.count })),
    byItem:  (l.byItem  || []).map(r => ({ category: r.category, count: r.count })),
    byKind:  (l.byKind  || []).map(r => ({ kind: r.kind, count: r.count })),
    byService: (l.byService || []).map(r => ({ id: r.id, name: r.name, count: r.count, jobs: r.jobs, per10Jobs: r.per10Jobs })),
    scope: 'operational',
  };
}

app.get('/api/admin/analytics', adminAuth, async (req, res) => {
  const today = new Date();
  const iso   = (d) => d.toISOString().split('T')[0];

  // Default to the last 30 days including today.
  const defFrom = new Date(today); defFrom.setDate(defFrom.getDate() - 29);

  const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : iso(defFrom);
  const to   = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to   || '') ? req.query.to   : iso(today);

  if (from > to) {
    return res.status(400).json({ error: 'The start date must be on or before the end date.' });
  }
  // The function gap-fills one row per day; an unbounded range would build a
  // series with tens of thousands of entries and ship it to a phone.
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
  if (days > ANALYTICS_MAX_DAYS) {
    return res.status(400).json({ error: `Choose a range of ${ANALYTICS_MAX_DAYS} days or fewer.` });
  }

  const [{ data, error }, lossRes] = await Promise.all([
    supabase.rpc('analytics_summary', { p_from: from, p_to: to }),
    supabase.rpc('loss_summary', { p_from: from, p_to: to }),
  ]);
  if (error) return handleError(res, error);

  // Losses are an addition, not a dependency: if loss_summary() is missing
  // (migration not yet applied) or fails, the rest of the analytics still
  // load and the dashboard says losses are unavailable.
  if (lossRes.error) console.error('[ANALYTICS] loss_summary failed (non-fatal):', lossRes.error.message);
  const merged = { ...data, losses: lossRes.error ? null : lossRes.data };

  // The owner sees the full picture; everyone else sees the operational subset.
  // Defaulting to the reduced form means a role added later is private by
  // default rather than inheriting the finances by omission.
  const full = req.admin?.role === 'admin';
  res.json({ success: true, data: full ? { ...merged, scope: 'full' } : operationalAnalytics(merged) });
});

// Record what the client agreed to pay. This is the number every revenue figure
// on the dashboard is built from, so it is deliberately explicit rather than
// inferred from the budget bracket they picked before any quote existed.
app.patch('/api/admin/bookings/:id/amount', adminAuth, adminOnly, async (req, res) => {
  const raw = req.body.agreedAmount;

  // null clears it — a mistyped amount must be removable, not merely editable.
  if (raw === null || raw === '') {
    const { data, error } = await supabase.from('bookings')
      .update({ agreed_amount: null, agreed_at: null, agreed_by: null })
      .eq('id', req.params.id).select().maybeSingle();
    if (error) return handleError(res, error);
    if (!data) return res.status(404).json({ error: 'Enquiry not found' });
    return res.json({ success: true, data: map.booking(data) });
  }

  const amount = Number(raw);
  if (!Number.isFinite(amount) || amount < 0) {
    return res.status(400).json({ error: 'Enter the agreed amount in KES, for example 45000.' });
  }
  if (amount > 100000000) {
    return res.status(400).json({ error: 'That amount looks wrong — check for an extra digit.' });
  }

  const { data, error } = await supabase.from('bookings').update({
    agreed_amount: amount,
    agreed_at:     new Date().toISOString(),
    agreed_by:     req.admin?.username || req.admin?.role || null,
  }).eq('id', req.params.id).select().maybeSingle();

  if (error) return handleError(res, error);
  if (!data) return res.status(404).json({ error: 'Enquiry not found' });
  res.json({ success: true, data: map.booking(data) });
});

app.get('/api/admin/bookings/:id/payments', adminAuth, adminOnly, async (req, res) => {
  const { data, error } = await supabase.from('booking_payments')
    .select('*').eq('booking_id', req.params.id).order('paid_on', { ascending: false });
  if (error) return handleError(res, error);
  res.json({ success: true, data: data.map(map.payment) });
});

app.post('/api/admin/bookings/:id/payments', adminAuth, adminOnly, async (req, res) => {
  const amount = Number(req.body.amount);
  const errors = {};

  if (!Number.isFinite(amount) || amount <= 0) errors.amount = 'Enter the amount received, for example 15000.';
  if (amount > 100000000)                      errors.amount = 'That amount looks wrong — check for an extra digit.';
  if (req.body.paidOn && !/^\d{4}-\d{2}-\d{2}$/.test(req.body.paidOn)) errors.paidOn = 'Invalid date.';
  if (req.body.paidOn && req.body.paidOn > new Date().toISOString().split('T')[0]) {
    errors.paidOn = 'That date is in the future.';
  }
  const METHODS = ['mpesa', 'cash', 'bank', 'cheque', 'other'];
  if (req.body.method && !METHODS.includes(req.body.method)) {
    errors.method = `Method must be one of: ${METHODS.join(', ')}`;
  }
  if (Object.keys(errors).length) {
    return res.status(400).json({ error: 'Please correct the highlighted fields.', fields: errors });
  }

  const { data: booking } = await supabase.from('bookings')
    .select('id, agreed_amount').eq('id', req.params.id).maybeSingle();
  if (!booking) return res.status(404).json({ error: 'Enquiry not found' });

  const { data, error } = await supabase.from('booking_payments').insert({
    booking_id:  req.params.id,
    amount,
    paid_on:     req.body.paidOn || new Date().toISOString().split('T')[0],
    method:      req.body.method || 'mpesa',
    reference:   req.body.reference?.trim() || null,
    note:        req.body.note?.trim() || null,
    recorded_by: req.admin?.username || req.admin?.role || null,
  }).select().single();

  if (error) {
    // A duplicate M-Pesa code is a double-count in every revenue figure, and an
    // easy slip when reconciling a stack of messages. Name it plainly.
    if (error.code === '23505') {
      return res.status(409).json({
        error: 'That payment reference has already been recorded. Check the payments list before adding it again.',
        fields: { reference: 'Already recorded.' },
      });
    }
    return handleError(res, error);
  }
  res.status(201).json({ success: true, data: map.payment(data) });
});

app.delete('/api/admin/payments/:id', adminAuth, adminOnly, async (req, res) => {
  const { data: cur } = await supabase.from('booking_payments')
    .select('id').eq('id', req.params.id).maybeSingle();
  if (!cur) return res.status(404).json({ error: 'Payment not found' });

  const { error } = await supabase.from('booking_payments').delete().eq('id', req.params.id);
  if (error) return handleError(res, error);
  res.json({ success: true });
});

app.get('/api/admin/stats', adminAuth, async (req, res) => {
  const { data, error } = await supabase.from('dashboard_stats').select('*').single();
  if (error) return handleError(res, error);
  res.json({ success: true, data });
});

// ==================== 404 / ERROR HANDLERS ====================
app.use((req, res) => res.status(404).json({ error: 'Route not found' }));
app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: 'Internal server error' }); });

// Start locally when run directly; export for Vercel
if (require.main === module) {
  const PORT = process.env.PORT || 5000;
  app.listen(PORT, () => console.log(`Lawie Sounds API running on http://localhost:${PORT}`));
}

module.exports = app;
