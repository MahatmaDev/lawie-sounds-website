/* ══════════════════════════════════════════════════════════════════════
   LAWIE SOUNDS — SHARED SITE BEHAVIOUR

   The chrome every public page has in common: the sticky header, the
   mobile menu, the announcement bar, scroll reveals, the lightbox, the
   toast, and — the reason this file exists at all — one implementation
   of "how long ago was this?".

   Everything is exposed on `window.LS` for pages to call, and the parts
   that are pure chrome wire themselves up on DOMContentLoaded, guarded
   by the presence of the element they act on. A page that has no
   announcement bar simply never runs that code.

   Loaded with `defer` on every public page, BEFORE the page's own
   script, so `LS` exists by the time page code runs.
   ══════════════════════════════════════════════════════════════════════ */
(() => {
  'use strict';

  // ── Constants ─────────────────────────────────────────────────────
  const WA_NUMBER = '254703925826';
  const SITE      = 'https://lawiesounds.com';
  const BOOK_URL  = '/book';

  const $  = (id) => document.getElementById(id);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

  // Anything heading for an href gets checked here as well as on the
  // server. A javascript: URL that reaches element.href has already won.
  const safeHref = (url, fallback = BOOK_URL) => {
    const v = String(url || '').trim();
    if (!v || /^\s*(javascript|data|vbscript|file):/i.test(v)) return fallback;
    return /^(\/|#|https?:\/\/|tel:|mailto:)/i.test(v) ? v : fallback;
  };

  async function api(path) {
    try {
      const r = await fetch(path, { headers: { Accept: 'application/json' } });
      if (!r.ok) throw new Error(String(r.status));
      return await r.json();
    } catch { return null; }
  }

  // ══════════════════════════════════════════════════════════════════
  // TIMESTAMPS
  //
  // One implementation, one vocabulary. Before this, "when" was written
  // three different ways on three pages and two of them silently printed
  // "Invalid Date" for a null column.
  //
  // Two rules hold everywhere:
  //   1. A bad or missing date renders as nothing, never as "Invalid
  //      Date" and never as the epoch. An absent timestamp is a fact we
  //      do not have, and the honest rendering of it is silence.
  //   2. Anything under a week is relative ("3 days ago") and anything
  //      older is absolute ("14 Jun 2026"). Relative is what makes a
  //      site feel current; absolute is what stays useful a year later,
  //      when "8 months ago" tells a reader nothing they can place.
  // ══════════════════════════════════════════════════════════════════
  const MIN = 60000, HOUR = 3600000, DAY = 86400000;

  const parseDate = (iso) => {
    if (!iso) return null;
    const d = iso instanceof Date ? iso : new Date(iso);
    return Number.isNaN(d.getTime()) ? null : d;
  };

  const daysBetween = (a, b) => Math.round((a - b) / DAY);

  /** "just now" · "12 minutes ago" · "3 days ago" · "14 Jun 2026" */
  function timeAgo(iso, { absoluteAfterDays = 7 } = {}) {
    const d = parseDate(iso);
    if (!d) return '';
    const diff = Date.now() - d.getTime();

    // A clock skewed a few minutes into the future is common on phones
    // and is not worth a different vocabulary; treat it as now.
    if (diff < 0 && diff > -5 * MIN) return 'just now';
    if (diff < 0) return prettyDate(d);

    if (diff < MIN)      return 'just now';
    if (diff < HOUR)     { const n = Math.floor(diff / MIN);  return `${n} minute${n === 1 ? '' : 's'} ago`; }
    if (diff < DAY)      { const n = Math.floor(diff / HOUR); return `${n} hour${n === 1 ? '' : 's'} ago`; }
    if (diff < 2 * DAY)  return 'yesterday';
    if (diff < absoluteAfterDays * DAY) { const n = Math.floor(diff / DAY); return `${n} days ago`; }
    return prettyDate(d);
  }

  /** "14 Jun 2026" */
  function prettyDate(iso) {
    const d = parseDate(iso);
    if (!d) return '';
    return d.toLocaleDateString('en-KE', { day: 'numeric', month: 'short', year: 'numeric' });
  }

  /** "14 Jun 2026, 19:40" — for the dashboard, where precision matters */
  function prettyDateTime(iso) {
    const d = parseDate(iso);
    if (!d) return '';
    return d.toLocaleString('en-KE', {
      day: 'numeric', month: 'short', year: 'numeric',
      hour: '2-digit', minute: '2-digit', hour12: false,
    });
  }

  /** Full, unambiguous — used as the `title` so hovering a relative
      stamp reveals exactly what it stands for. */
  function fullDate(iso) {
    const d = parseDate(iso);
    if (!d) return '';
    return d.toLocaleString('en-KE', {
      weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
      hour: '2-digit', minute: '2-digit', hour12: false,
    });
  }

  /** Recent enough to be worth a badge. Default two weeks. */
  function isNew(iso, days = 14) {
    const d = parseDate(iso);
    if (!d) return false;
    const age = daysBetween(Date.now(), d.getTime());
    return age >= 0 && age <= days;
  }

  /** "Ends today" · "Ends tomorrow" · "9 days left" · null when the
      deadline is past, absent, or too far off to create any urgency. */
  function endsIn(iso, horizonDays = 21) {
    const d = parseDate(iso);
    if (!d) return null;
    const left = daysBetween(d.getTime(), Date.now());
    if (left < 0) return null;
    if (left === 0) return 'Ends today';
    if (left === 1) return 'Ends tomorrow';
    if (left <= horizonDays) return `${left} days left`;
    return null;
  }

  /** "in 3 days" · "tomorrow" · "today" — forward-looking, for events. */
  function countdown(iso) {
    const d = parseDate(iso);
    if (!d) return '';
    const left = daysBetween(d.getTime(), Date.now());
    if (left < 0)  return prettyDate(d);
    if (left === 0) return 'today';
    if (left === 1) return 'tomorrow';
    if (left <= 30) return `in ${left} days`;
    return prettyDate(d);
  }

  /**
   * The stamp markup itself, so every "posted X ago" on the site is the
   * same element with the same title and the same machine-readable
   * datetime. `<time datetime>` is what lets a crawler date the content
   * — a bare string of text does not.
   */
  function stamp(iso, { icon = 'fa-clock', prefix = '', cls = 'stamp' } = {}) {
    const d = parseDate(iso);
    if (!d) return '';
    return `<time class="${esc(cls)}" datetime="${esc(d.toISOString())}" data-ts title="${esc(fullDate(d))}">` +
           (icon ? `<i class="fas ${esc(icon)}" aria-hidden="true"></i>` : '') +
           `${esc(prefix)}${esc(timeAgo(d))}</time>`;
  }

  /**
   * Re-render every `<time data-ts>` in place. Called once on load and
   * then once a minute, so a page left open on a phone does not sit
   * saying "just now" an hour later. Only the text changes; the
   * datetime attribute is the source of truth and is never rewritten.
   */
  function hydrateStamps(root = document) {
    for (const el of $$('time[data-ts]', root)) {
      const iso = el.getAttribute('datetime');
      const d = parseDate(iso);
      if (!d) { el.remove(); continue; }
      const icon = el.querySelector('i');
      const text = timeAgo(d);
      el.textContent = text;
      if (icon) el.prepend(icon);
      if (!el.title) el.title = fullDate(d);
    }
  }

  // ══════════════════════════════════════════════════════════════════
  // NAVIGATION  (Dec 2026)
  //
  // The rule, chosen so a visitor is never yanked somewhere unexpected:
  //   · BIG destinations open their own page   — Services, Gallery.
  //   · QUICK information opens over the page — Reviews, Contact (a
  //     sheet that slides up). Close it and you are exactly where you
  //     were; nothing scrolled away underneath you.
  //
  // Evidence it rests on:
  //   · NN/g: with ≤ 4 top-level links, show them. Hidden-only menus were
  //     used in 57% of mobile sessions vs 86% for visible + menu, and made
  //     tasks 15% slower. So phones get a visible tab strip AND a menu.
  //   · Samsung.com: a drawer that drills down (category → picture tiles)
  //     with explicit "Back" and "Close menu" controls.
  //   · W3C APG modal dialog: focus moves in, Tab is trapped, Escape
  //     closes, focus returns to the opener, background is inert.
  //   · WCAG 2.5.5: every target here is ≥ 48px.
  // ══════════════════════════════════════════════════════════════════

  // Old short URLs that still land on a homepage section via a 301.
  const SECTIONS = { latest: 'latest', work: 'gallery', how: 'services', about: 'contact', faq: 'contact' };
  const onPage = (id) => {
    const el = document.getElementById(id);
    return el && !el.hidden && el.getClientRects().length > 0 ? el : null;
  };
  function scrollToSection(id) {
    const target = onPage(id);
    if (!target) return false;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    target.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
    target.setAttribute('tabindex', '-1');
    target.focus({ preventScroll: true });
    return true;
  }

  const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // The standing catalogue, so the menu can show pictures instantly on
  // every page. Replaced by the live list the first time the menu opens.
  let MENU_SERVICES = [
    { slug: 'dj-services',    name: 'DJ',                img: '/IMAGES/DJ and MC Services/1.jpg' },
    { slug: 'mc-services',    name: 'MC',                img: '/IMAGES/DJ and MC Services/2.jpg' },
    { slug: 'public-address', name: 'Sound (PA) Systems', img: '/IMAGES/Public Address Systems/1.jpg' },
    { slug: 'lighting',       name: 'Lighting',          img: '/IMAGES/Power & Lighting/3.jpg' },
    { slug: 'power-supply',   name: 'Power Supply',      img: '/IMAGES/Power & Lighting/4.jpg' },
    { slug: 'led-screens',    name: 'LED Screens',       img: '/IMAGES/LED Screens/1.jpg' },
    { slug: 'photography',    name: 'Photography',       img: '/IMAGES/Photography/1.jpg' },
    { slug: 'live-streaming', name: 'Live Streaming',    img: '/IMAGES/Live Streaming & Media/1.jpg' },
    { slug: '360-booth',      name: '360 Booth',         img: '/IMAGES/360 Booth/1.jpg' },
    { slug: 'drone-services', name: 'Drone',             img: '/IMAGES/Drone/1.jpg' },
    { slug: 'pyrotechnics',   name: 'Pyrotechnics',      img: '/IMAGES/Pyrotechnics/1.jpg' },
  ];
  const IMG_BY_SLUG = Object.fromEntries(MENU_SERVICES.map((s) => [s.slug, s.img]));

  // ── Modal layer manager ───────────────────────────────────────────
  // One implementation for the drawer and every sheet: inert background,
  // scroll lock, focus trap, Escape, focus restore.
  const layers = [];
  const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])';

  function setBackgroundInert(on) {
    for (const el of document.body.children) {
      if (el.matches('.layer, script, style, #lightbox, .toast')) continue;
      if (on) el.setAttribute('inert', ''); else el.removeAttribute('inert');
    }
  }

  function openLayer(el, opener, { focus } = {}) {
    if (layers.some((l) => l.el === el)) return;
    layers.push({ el, opener: opener || document.activeElement });
    el.hidden = false;
    // Lock scroll without the page jumping sideways as the scrollbar goes.
    const sbw = window.innerWidth - document.documentElement.clientWidth;
    document.documentElement.style.setProperty('--sbw', `${sbw}px`);
    document.documentElement.classList.add('layer-open');
    setBackgroundInert(true);
    requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('open')));
    const target = (focus && el.querySelector(focus)) || el.querySelector('[data-autofocus]') || el.querySelector(FOCUSABLE);
    setTimeout(() => target?.focus({ preventScroll: true }), reduceMotion() ? 0 : 60);
  }

  function closeLayer(el, { restore = true } = {}) {
    const i = layers.findIndex((l) => l.el === el);
    if (i < 0) return;
    const [{ opener }] = layers.splice(i, 1);
    el.classList.remove('open');
    const done = () => { if (!el.classList.contains('open')) el.hidden = true; };
    if (reduceMotion()) done(); else setTimeout(done, 340);
    if (!layers.length) {
      document.documentElement.classList.remove('layer-open');
      setBackgroundInert(false);
    }
    if (restore && opener && document.contains(opener)) opener.focus({ preventScroll: true });
    el.dispatchEvent(new CustomEvent('layerclose'));
  }

  document.addEventListener('keydown', (e) => {
    const top = layers[layers.length - 1];
    if (!top) return;
    if (e.key === 'Escape') { e.preventDefault(); closeLayer(top.el); return; }
    if (e.key !== 'Tab') return;
    const f = $$(FOCUSABLE, top.el).filter((n) => n.offsetParent !== null && !n.closest('[hidden],[inert]'));
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });

  // ── The drawer ────────────────────────────────────────────────────
  const row = (href, icon, label, extra = '') =>
    `<a class="dr-row" href="${href}" ${extra}><span class="dr-ic"><i class="fas ${icon}" aria-hidden="true"></i></span><span class="dr-lbl">${label}</span><i class="fas fa-chevron-right dr-go" aria-hidden="true"></i></a>`;

  function serviceTiles() {
    return MENU_SERVICES.map((s) => `
      <a class="dr-tile" href="/s/${esc(s.slug)}">
        <img src="${esc(s.img || IMG_BY_SLUG[s.slug] || '/IMAGES/LOGO/2.jpg')}" alt="" loading="lazy" onerror="this.onerror=null;this.src='/IMAGES/LOGO/2.jpg'">
        <span>${esc(s.name)}</span>
      </a>`).join('');
  }

  function buildDrawer() {
    const d = document.createElement('div');
    d.id = 'siteMenu';
    d.className = 'layer drawer';
    d.hidden = true;
    d.innerHTML = `
      <div class="layer-scrim" data-close></div>
      <div class="drawer-panel" role="dialog" aria-modal="true" aria-labelledby="drTitle">
        <div class="dr-viewport">
          <!-- Level 1 -->
          <section class="dr-level dr-l1" aria-labelledby="drTitle">
            <header class="dr-head">
              <a href="/" class="brand" aria-label="Lawie Sounds — home">
                <img src="/IMAGES/LOGO/2.jpg" width="40" height="40" alt="">
                <span class="brand-name">LAWIE <span class="gold">SOUNDS</span></span>
              </a>
              <h2 id="drTitle" class="sr-only">Menu</h2>
              <button type="button" class="dr-close" data-close aria-label="Close menu"><i class="fas fa-xmark" aria-hidden="true"></i><span>Close</span></button>
            </header>
            <div class="dr-body">
              <nav aria-label="Menu">
                ${row('/', 'fa-house', 'Home')}
                <button type="button" class="dr-row" data-drill="services" aria-expanded="false" aria-controls="drServices">
                  <span class="dr-ic"><i class="fas fa-layer-group" aria-hidden="true"></i></span><span class="dr-lbl">Services</span>
                  <span class="dr-hint">${MENU_SERVICES.length}</span><i class="fas fa-chevron-right dr-go" aria-hidden="true"></i>
                </button>
                ${row('/gallery', 'fa-images', 'Gallery')}
                ${row('/reviews', 'fa-star', 'Reviews', 'data-sheet="reviews"')}
                ${row('/contact', 'fa-phone-alt', 'Contact us', 'data-sheet="contact"')}
                ${row('/review', 'fa-pen', 'Leave a review')}
              </nav>
              <a href="/book" class="btn btn-primary btn-lg dr-book"><i class="fas fa-calendar-check" aria-hidden="true"></i>Get a quote</a>
              <div class="dr-quick">
                <a href="tel:+254703925826" class="btn btn-ghost"><i class="fas fa-phone-alt" aria-hidden="true"></i>Call</a>
                <a href="/wa" class="btn btn-wa"><i class="fab fa-whatsapp" aria-hidden="true"></i>WhatsApp</a>
              </div>
              <div class="dr-textsize" role="group" aria-labelledby="tsLbl">
                <span id="tsLbl"><i class="fas fa-text-height" aria-hidden="true"></i>Text size</span>
                <div class="seg">
                  <button type="button" data-ts="normal" aria-pressed="true">A</button>
                  <button type="button" data-ts="large" aria-pressed="false" style="font-size:1.15em">A+</button>
                  <button type="button" data-ts="xl" aria-pressed="false" style="font-size:1.3em">A++</button>
                </div>
              </div>
              <p class="dr-tag">Turning moments into memories.</p>
            </div>
          </section>
          <!-- Level 2: services -->
          <section class="dr-level dr-l2" id="drServices" aria-labelledby="drSvcTitle" inert>
            <header class="dr-head">
              <button type="button" class="dr-back" data-back><i class="fas fa-chevron-left" aria-hidden="true"></i><span>Back</span></button>
              <h2 id="drSvcTitle" class="dr-title">Services</h2>
              <button type="button" class="dr-close" data-close aria-label="Close menu"><i class="fas fa-xmark" aria-hidden="true"></i></button>
            </header>
            <div class="dr-body">
              <p class="dr-note">Tap a service to see photos and what is included.</p>
              <div class="dr-tiles" id="drTiles">${serviceTiles()}</div>
              <a href="/services" class="btn btn-primary dr-all"><i class="fas fa-hand-pointer" aria-hidden="true"></i>Choose several services</a>
            </div>
          </section>
        </div>
      </div>`;
    document.body.appendChild(d);

    const viewport = d.querySelector('.dr-viewport');
    const l1 = d.querySelector('.dr-l1'), l2 = d.querySelector('.dr-l2');
    const drillBtn = d.querySelector('[data-drill]');

    const drill = (on) => {
      viewport.classList.toggle('at-l2', on);
      l1.toggleAttribute('inert', on);
      l2.toggleAttribute('inert', !on);
      drillBtn.setAttribute('aria-expanded', String(on));
      setTimeout(() => (on ? d.querySelector('[data-back]') : drillBtn).focus({ preventScroll: true }), reduceMotion() ? 0 : 280);
      if (on) refreshMenuServices(d);
    };
    drillBtn.addEventListener('click', () => drill(true));
    d.querySelector('[data-back]').addEventListener('click', () => drill(false));
    d.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeLayer(d); });
    d.addEventListener('layerclose', () => { if (viewport.classList.contains('at-l2')) setTimeout(() => drill(false), 340); });
    // Any real navigation from inside the menu closes it first.
    d.addEventListener('click', (e) => {
      const a = e.target.closest('a[href]');
      if (a && !a.dataset.sheet) closeLayer(d, { restore: false });
    });

    // Swipe right to close (thumb gesture people already know from apps).
    let x0 = null, y0 = null;
    const panel = d.querySelector('.drawer-panel');
    panel.addEventListener('touchstart', (e) => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; }, { passive: true });
    panel.addEventListener('touchend', (e) => {
      if (x0 == null) return;
      const dx = e.changedTouches[0].clientX - x0, dy = Math.abs(e.changedTouches[0].clientY - y0);
      x0 = null;
      if (dx > 80 && dy < 50) { viewport.classList.contains('at-l2') ? drill(false) : closeLayer(d); }
    }, { passive: true });

    wireTextSize(d);
    return d;
  }

  let servicesFetched = false;
  async function refreshMenuServices(d) {
    if (servicesFetched) return;
    servicesFetched = true;
    const res = await api('/api/services');
    const live = (res?.data || []).filter((s) => s.isActive !== false && s.slug);
    if (!live.length) return;
    MENU_SERVICES = live.map((s) => ({
      slug: s.slug,
      name: s.name,
      img: (s.mainImage && !String(s.mainImage).includes('placehold.co')) ? s.mainImage : IMG_BY_SLUG[s.slug],
    }));
    const tiles = d.querySelector('#drTiles');
    if (tiles) tiles.innerHTML = serviceTiles();
    const hint = d.querySelector('.dr-hint');
    if (hint) hint.textContent = String(MENU_SERVICES.length);
  }

  // ── Text size (inclusive design: let people choose, NN/g) ─────────
  const TS_KEY = 'lawie_text_size';
  function applyTextSize(v) {
    document.documentElement.dataset.ts = v;
    $$('[data-ts]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.ts === v)));
  }
  function wireTextSize(root) {
    root.querySelectorAll('[data-ts]').forEach((b) => b.addEventListener('click', () => {
      applyTextSize(b.dataset.ts);
      try { localStorage.setItem(TS_KEY, b.dataset.ts); } catch {}
    }));
    applyTextSize(document.documentElement.dataset.ts || 'normal');
  }
  try { const v = localStorage.getItem(TS_KEY); if (v) document.documentElement.dataset.ts = v; } catch {}

  // ── Sheets: quick information over the page ───────────────────────
  function buildSheet(id, title, icon) {
    const s = document.createElement('div');
    s.id = id;
    s.className = 'layer sheet';
    s.hidden = true;
    s.innerHTML = `
      <div class="layer-scrim" data-close></div>
      <div class="sheet-panel" role="dialog" aria-modal="true" aria-labelledby="${id}T">
        <div class="sheet-grip" aria-hidden="true"></div>
        <header class="sheet-head">
          <h2 id="${id}T"><i class="fas ${icon}" aria-hidden="true"></i>${esc(title)}</h2>
          <button type="button" class="dr-close" data-close aria-label="Close"><i class="fas fa-xmark" aria-hidden="true"></i></button>
        </header>
        <div class="sheet-body"></div>
      </div>`;
    document.body.appendChild(s);
    s.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeLayer(s); });
    // Pull the sheet down to dismiss it.
    const panel = s.querySelector('.sheet-panel');
    let y0 = null;
    panel.addEventListener('touchstart', (e) => { if (panel.querySelector('.sheet-body').scrollTop <= 0) y0 = e.touches[0].clientY; }, { passive: true });
    panel.addEventListener('touchend', (e) => { if (y0 != null && e.changedTouches[0].clientY - y0 > 90) closeLayer(s); y0 = null; }, { passive: true });
    return s;
  }

  function contactBody() {
    const line = (href, icon, big, small, cls = '') =>
      `<a class="ct-row ${cls}" href="${href}"><span class="dr-ic"><i class="${icon}"></i></span><span><b>${big}</b><small>${small}</small></span><i class="fas fa-chevron-right dr-go" aria-hidden="true"></i></a>`;
    return `
      <p class="sheet-lead">We reply within two hours, 8am – 8pm every day.</p>
      ${line('tel:+254703925826', 'fas fa-phone-alt', '0703 925 826', 'Call us — main line')}
      ${line('/wa', 'fab fa-whatsapp', 'WhatsApp', 'Chat with us now', 'ct-wa')}
      ${line('tel:+254733925826', 'fas fa-mobile-screen', '0733 925 826', 'Second line')}
      ${line('mailto:Lawiesounds@gmail.com', 'fas fa-envelope', 'Lawiesounds@gmail.com', 'Email')}
      <div class="ct-row ct-static"><span class="dr-ic"><i class="fas fa-location-dot" aria-hidden="true"></i></span><span><b>Nyeri, Kenya</b><small>We travel countrywide</small></span></div>
      <a href="/book" class="btn btn-primary btn-lg" style="width:100%;margin-top:18px"><i class="fas fa-calendar-check" aria-hidden="true"></i>Get a quote online</a>`;
  }

  const starStr = (n) => { const k = Math.max(0, Math.min(5, Math.round(Number(n) || 0))); return '★'.repeat(k) + '☆'.repeat(5 - k); };
  async function fillReviews(body) {
    body.innerHTML = '<div class="skel" style="height:120px;margin-bottom:12px"></div><div class="skel" style="height:120px"></div>';
    const [listRes, sumRes] = await Promise.all([api('/api/reviews?limit=6'), api('/api/reviews/summary')]);
    if (!listRes) {
      // A failed request is not the same fact as "no reviews" — say which.
      body.innerHTML = `<p class="sheet-lead">We couldn't load reviews just now. Please check your connection and try again.</p>
        <button type="button" class="btn btn-ghost btn-lg" style="width:100%;margin-top:12px" data-retry><i class="fas fa-rotate-right" aria-hidden="true"></i>Try again</button>`;
      body.querySelector('[data-retry]').addEventListener('click', () => fillReviews(body));
      return;
    }
    const list = listRes?.data || [], sum = sumRes?.data;
    const head = sum?.total > 0 && sum.average != null
      ? `<div class="rv-sum"><span class="rv-stars" aria-hidden="true">${starStr(sum.average)}</span><span><b>${sum.average.toFixed(1)} out of 5</b><small>from ${sum.total} review${sum.total === 1 ? '' : 's'}</small></span></div>`
      : '';
    // Same display-only tidy as the homepage cards: drop a space typed
    // before punctuation ("fast , i recommend"). The words are unchanged.
    const tidy = (s) => String(s || '').replace(/\s+([,.!?;:])/g, '$1').replace(/\s{2,}/g, ' ').trim();
    // The sheet now shows what the homepage shows: the Verified client badge
    // and the owner's reply. Leaving them out here meant the same review
    // looked less trustworthy depending on where it was opened.
    const cards = list.map((r) => `
      <article class="rv-card">
        <div class="rv-top">
          <span class="rv-stars" role="img" aria-label="${esc(r.rating)} out of 5 stars">${starStr(r.rating)}</span>
          ${r.isVerified ? '<span class="verified"><i class="fas fa-circle-check" aria-hidden="true"></i>Verified client</span>' : ''}
        </div>
        ${r.comment ? `<p>${esc(tidy(r.comment))}</p>` : ''}
        ${r.adminReply ? `<div class="rv-reply" style="margin:0 0 10px"><b>Lawie Sounds replied</b><p>${esc(tidy(r.adminReply))}</p></div>` : ''}
        <footer><b>${esc(r.name || 'A client')}</b><span>${esc(r.eventType || 'Event')}</span>${stamp(r.createdAt, { icon: '' })}</footer>
      </article>`).join('');
    body.innerHTML = (head + (cards || '<p class="sheet-lead">No reviews have been published yet.</p>')) +
      `<a href="/review" class="btn btn-ghost btn-lg" style="width:100%;margin-top:16px"><i class="fas fa-pen" aria-hidden="true"></i>Leave a review</a>`;
  }

  const sheets = {};
  function openSheet(kind, opener) {
    const menu = $('siteMenu');
    if (menu && layers.some((l) => l.el === menu)) closeLayer(menu, { restore: false });
    if (!sheets[kind]) {
      sheets[kind] = kind === 'contact'
        ? buildSheet('sheetContact', 'Contact us', 'fa-phone-alt')
        : buildSheet('sheetReviews', 'Client reviews', 'fa-star');
      if (kind === 'contact') { sheets[kind].querySelector('.sheet-body').innerHTML = contactBody(); primeWhatsApp(); }
    }
    if (kind === 'reviews') fillReviews(sheets[kind].querySelector('.sheet-body'));
    openLayer(sheets[kind], opener || menu?._opener, { focus: '.dr-close' });
  }

  // ── Header behaviour ──────────────────────────────────────────────
  function wireNav() {
    const header = document.querySelector('.site-header');
    if (header) {
      // Solid once scrolled; the tab strip tucks away on the way down and
      // returns on the way up — the content gets the screen, navigation is
      // one small flick away.
      let lastY = window.scrollY;
      const onScroll = () => {
        const y = window.scrollY;
        header.classList.toggle('stuck', y > 24);
        if (Math.abs(y - lastY) > 6) {
          header.classList.toggle('tabs-away', y > lastY && y > 160);
          lastY = y;
        }
      };
      window.addEventListener('scroll', onScroll, { passive: true });
      onScroll();
      // Publish the header's real height so sticky bars and anchor
      // offsets sit exactly beneath it as the tab strip comes and goes.
      const publish = () => document.documentElement.style.setProperty('--hdr', `${Math.round(header.getBoundingClientRect().height)}px`);
      if ('ResizeObserver' in window) new ResizeObserver(publish).observe(header);
      publish();
    }

    const menuBtn = $('menuBtn');
    if (menuBtn) {
      let drawer = null;
      menuBtn.addEventListener('click', () => {
        drawer = drawer || buildDrawer();
        drawer._opener = menuBtn;
        menuBtn.setAttribute('aria-expanded', 'true');
        openLayer(drawer, menuBtn, { focus: '.dr-close' });
        drawer.addEventListener('layerclose', () => menuBtn.setAttribute('aria-expanded', 'false'), { once: true });
      });
    }

    // Reviews and Contact open as sheets wherever they are linked from.
    document.addEventListener('click', (ev) => {
      const a = ev.target.closest('a[href]');
      if (!a || ev.defaultPrevented || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button !== 0) return;
      const href = (a.getAttribute('href') || '').replace(/\/+$/, '');
      const kind = a.dataset.sheet || (href === '/contact' ? 'contact' : href === '/reviews' ? 'reviews' : null);
      if (kind) { ev.preventDefault(); openSheet(kind, a); return; }
      // Legacy short URLs to homepage sections still scroll when already there.
      const key = href.replace(/^\/+/, '');
      const id = SECTIONS[key] || (href.startsWith('#') ? href.slice(1) : null);
      if (id && onPage(id)) { ev.preventDefault(); scrollToSection(id); }
    });

    // Arriving from a 301 (/reviews → /#reviews, /contact → /#contact):
    // show the sheet the visitor asked for.
    const hash = (location.hash || '').slice(1);
    if (hash === 'reviews' || hash === 'contact') {
      try { history.replaceState(null, '', location.pathname); } catch {}
      setTimeout(() => openSheet(hash), 300);
    } else if (hash && onPage(hash)) {
      setTimeout(() => scrollToSection(hash), 100);
    }

    // Mark where we are: a page is "current", never a scroll position.
    const path = location.pathname.replace(/\/+$/, '') || '/';
    $$('.nav-link, .tabstrip a').forEach((a) => {
      const href = (a.getAttribute('href') || '').replace(/\/+$/, '');
      const here = href === path || (href !== '/' && path.startsWith(href + '/'));
      a.classList.toggle('active', here);
      if (here) a.setAttribute('aria-current', 'page');
    });
  }

  // ══════════════════════════════════════════════════════════════════
  // CHROME
  // ══════════════════════════════════════════════════════════════════
  const revealer = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting) { e.target.classList.add('in'); revealer.unobserve(e.target); }
    }
  }, { threshold: 0.08, rootMargin: '0px 0px -40px' });
  const observeReveals = (root = document) => $$('.reveal', root).forEach((el) => revealer.observe(el));

  // Footer link groups: collapsed on phones so the footer is one screen,
  // not three; always open on larger screens. The markup ships open, so
  // nothing is hidden if this never runs.
  function wireFooterGroups() {
    const groups = $$('.foot-acc');
    if (!groups.length) return;
    const mq = window.matchMedia('(max-width: 639px)');
    const apply = () => groups.forEach((g) => { g.open = !mq.matches; });
    apply();
    mq.addEventListener?.('change', apply);
  }

  function wireMisc() {
    wireFooterGroups();
    const y = $('year');
    if (y) y.textContent = String(new Date().getFullYear());

    const top = $('toTop');
    if (top) top.addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));
  }

  /**
   * Upgrade every /wa link to a chat with the first message already
   * written. A blank chat makes the visitor compose the opener, which is
   * work, and plenty of them abandon it there.
   *
   * The links ship as plain `/wa` so they still reach WhatsApp with a
   * short opener when this never runs — the server redirect handles that.
   * This only makes a working link better.
   */
  function primeWhatsApp() {
    const text = encodeURIComponent(
      'Hi Lawie Sounds 👋 I\'d like a quote for an event.\n\n' +
      'Date:\nVenue:\nGuests:\nWhat I need:'
    );
    const href = `https://wa.me/${WA_NUMBER}?text=${text}`;
    for (const a of $$('a[href="/wa"], a[href="/wa/"], a[href*="wa.me"]')) {
      a.href = href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    }
  }

  // ══════════════════════════════════════════════════════════════════
  // ANNOUNCEMENT BAR
  //
  // Admin-controlled, and dismissible per banner rather than per site:
  // dismissing October's offer must not hide November's. The dismissal
  // is keyed by banner id for exactly that reason.
  // ══════════════════════════════════════════════════════════════════
  const DISMISS_KEY = 'lawie_announce_dismissed';

  function dismissed() {
    try { return new Set(JSON.parse(localStorage.getItem(DISMISS_KEY) || '[]')); }
    catch { return new Set(); }
  }

  async function loadAnnouncement() {
    const bar = $('announce');
    if (!bar) return;

    const res = await api('/api/banners');
    const now = new Date();
    const gone = dismissed();
    const live = (res?.data || []).find((b) => !gone.has(b.id) && (!b.endDate || new Date(b.endDate) >= now));
    if (!live) return;

    const msg = $('announceMsg'), cta = $('announceCta'), ends = $('announceEnds'), close = $('announceClose');
    if (msg) msg.textContent = live.message || '';
    if (cta) {
      cta.href = safeHref(live.ctaLink);
      cta.innerHTML = `${esc(live.ctaText || 'Find out more')} <i class="fas fa-arrow-right" style="font-size:11px" aria-hidden="true"></i>`;
      cta.addEventListener('click', () => track(live.id, 'click'));
    }
    if (ends) {
      const closing = endsIn(live.endDate);
      ends.textContent = closing || '';
      ends.hidden = !closing;
    }
    if (close) {
      close.addEventListener('click', () => {
        bar.hidden = true;
        const set = dismissed(); set.add(live.id);
        try { localStorage.setItem(DISMISS_KEY, JSON.stringify([...set])); } catch {}
      });
    }
    bar.hidden = false;
    track(live.id, 'view');
  }

  // Fire-and-forget: a failed metric must never be visible to a visitor
  // or hold up anything they are waiting for.
  function track(id, metric) {
    try { fetch(`/api/banners/${id}/${metric}`, { method: 'POST', keepalive: true }).catch(() => {}); } catch {}
  }

  // ══════════════════════════════════════════════════════════════════
  // TOAST
  // ══════════════════════════════════════════════════════════════════
  let toastEl = null, toastTimer = null;
  /**
   * toast('Saved')                                   — a plain confirmation
   * toast('Removed', 'good', { action: { label: 'Undo', fn } }) — with a
   * single recovery action. Forgiveness is what makes a fast one-tap
   * interface safe: a mis-tap costs one more tap, never a search for what
   * just changed.
   */
  function toast(message, kind = 'good', { action = null, ms = 4200, icon = null } = {}) {
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'toast';
      toastEl.setAttribute('role', 'status');
      toastEl.setAttribute('aria-live', 'polite');
      document.body.appendChild(toastEl);
    }
    toastEl.className = `toast ${kind}`;
    const ic = icon || (kind === 'bad' ? 'circle-exclamation' : 'circle-check');
    toastEl.innerHTML = `<i class="fas fa-${esc(ic)}" aria-hidden="true"></i><span>${esc(message)}</span>` +
      (action ? `<button type="button" class="toast-action">${esc(action.label)}</button>` : '');
    if (action) {
      toastEl.querySelector('.toast-action').addEventListener('click', () => {
        toastEl.classList.remove('up');
        action.fn();
      }, { once: true });
    }
    // Never sit on top of the booking tray — float just above it.
    const tray = document.getElementById('tray');
    toastEl.style.bottom = tray && tray.classList.contains('up')
      ? `${Math.round(window.innerHeight - tray.getBoundingClientRect().top + 10)}px`
      : '';
    requestAnimationFrame(() => toastEl.classList.add('up'));
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('up'), action ? Math.max(ms, 5000) : ms);
  }

  // ══════════════════════════════════════════════════════════════════
  // SERVICE PICKER — "tap a card, it's chosen"
  //
  // One implementation for the homepage and /services, so the gesture
  // means the same thing everywhere and a choice made on one page is
  // still there on the other (shared sessionStorage key).
  //
  // The design leans on a few well-established behavioural principles:
  //   · Fitts's law     — the whole card is the target, not a small button.
  //   · Affordance      — every card carries an empty checkbox circle,
  //                       the most widely understood "you can pick this".
  //   · Feedback ≤ 0.4s — check pops, card turns red, the phone gives a
  //                       tiny vibration, and a chip flies into the tray
  //                       so the eye learns where choices are collected.
  //   · Forgiveness     — tap again to remove; every change offers Undo.
  //   · No occlusion    — confirmation appears IN the tray ("✓ added",
  //                       Clear → Undo for a few seconds), never as a
  //                       popup over the cards: a floating toast sat on
  //                       top of the next card and ate a hurried user's
  //                       next tap.
  //   · Goal gradient   — the tray counts up and names the next step
  //                       ("Book 3 services"), which pulls people to finish.
  //   · Recognition over recall — the tray lists what was chosen.
  //
  // Pages call:
  //   LS.picker.setCatalogue([{slug, name}, ...])
  //   LS.picker.bind(cardEl, slug, { onChange })   // per card
  // ══════════════════════════════════════════════════════════════════
  const picker = (() => {
    const KEY = 'lawie_quote_pick';
    let set;
    try { set = new Set(JSON.parse(sessionStorage.getItem(KEY) || '[]')); } catch { set = new Set(); }
    let names = new Map();
    const cards = new Map();   // slug -> [{ el, onChange }]
    const reduce = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    let flash = null;   // { text, undo, timer } — transient confirmation in the tray
    const save = () => { try { sessionStorage.setItem(KEY, JSON.stringify([...set])); } catch {} };
    const nameOf = (slug) => names.get(slug) || slug.replace(/-/g, ' ');

    function setCatalogue(list) {
      names = new Map(list.map((s) => [s.slug, s.name]));
      // Anything chosen in an earlier visit that no longer exists is dropped.
      if (list.length) for (const slug of [...set]) if (!names.has(slug)) set.delete(slug);
      save(); renderTray();
    }

    function paint(slug) {
      for (const { el, onChange } of cards.get(slug) || []) {
        const on = set.has(slug);
        el.classList.toggle('picked', on);
        el.querySelectorAll('[aria-pressed]').forEach((b) => b.setAttribute('aria-pressed', String(on)));
        onChange && onChange(on, el);
      }
    }

    function renderTray(bump) {
      const n = set.size;
      // Every "Book" on the page carries the selection, so whichever one a
      // visitor presses, the form arrives with their services ticked.
      const bookHref = n ? '/book?service=' + encodeURIComponent([...set].join(',')) : '/book';
      $$('.mobile-bar a[href^="/book"], .site-header a.btn[href^="/book"]').forEach((l) => { l.href = bookHref; });
      const tray = $('tray');
      if (!tray) return;
      tray.classList.toggle('up', n > 0);
      if (!n) return;
      const count = $('trayCount');
      if (count) {
        count.textContent = String(n);
        if (bump && !reduce()) { count.classList.remove('bump'); void count.offsetWidth; count.classList.add('bump'); }
      }
      const list = [...set].map(nameOf);
      const title = $('trayTitle'), names = $('trayNames'), clr = $('trayClear');
      if (title) {
        title.innerHTML = flash
          ? `<i class="fas fa-circle-check" style="color:var(--gold);margin-right:6px" aria-hidden="true"></i>${esc(flash.text)}`
          : `${n} service${n === 1 ? '' : 's'} selected`;
      }
      if (names) names.textContent = flash
        ? `${n} selected`
        : (list.length > 2 ? `${list.slice(0, 2).join(', ')} +${list.length - 2} more` : list.join(', '));
      if (clr) clr.innerHTML = flash ? '<i class="fas fa-rotate-left" aria-hidden="true"></i>Undo' : 'Clear';
      const go = $('trayGo');
      if (go) {
        go.href = '/book?service=' + encodeURIComponent([...set].join(','));
        go.innerHTML = `Book ${n === 1 ? 'this service' : n + ' services'} <i class="fas fa-arrow-right" aria-hidden="true"></i>`;
      }
    }

    // A small chip travels from the card's checkbox to the tray counter.
    // It answers "where did my choice go?" without a word of copy.
    function fly(fromEl) {
      const to = $('trayCount');
      if (!fromEl || !to || reduce()) return;
      const a = fromEl.getBoundingClientRect(), b = to.getBoundingClientRect();
      if (!b.width) return;   // tray not laid out yet
      const dot = document.createElement('span');
      dot.className = 'pick-fly';
      dot.innerHTML = '<i class="fas fa-check" aria-hidden="true"></i>';
      dot.style.left = `${a.left + a.width / 2 - 16}px`;
      dot.style.top  = `${a.top + a.height / 2 - 16}px`;
      document.body.appendChild(dot);
      const dx = b.left + b.width / 2 - (a.left + a.width / 2);
      const dy = b.top + b.height / 2 - (a.top + a.height / 2);
      const anim = dot.animate([
        { transform: 'translate(0,0) scale(1)', opacity: 1 },
        { transform: `translate(${dx * 0.5}px, ${dy * 0.5 - 60}px) scale(1.1)`, opacity: 1, offset: 0.5 },
        { transform: `translate(${dx}px, ${dy}px) scale(.4)`, opacity: 0.2 },
      ], { duration: 650, easing: 'cubic-bezier(.22,.61,.36,1)' });
      anim.onfinish = () => dot.remove();
    }

    function toggle(slug, sourceEl, { silent = false } = {}) {
      const adding = !set.has(slug);
      adding ? set.add(slug) : set.delete(slug);
      save(); paint(slug);
      // Wait a frame so the tray has slid into place before the chip flies.
      requestAnimationFrame(() => { renderTray(true); if (adding) setTimeout(() => fly(sourceEl), 60); });
      try { if (navigator.vibrate) navigator.vibrate(adding ? 12 : [8, 40, 8]); } catch {}
      if (silent) { endFlash(); return; }
      if (set.size === 0) {
        // The tray has just gone, so there is nowhere to confirm in place.
        toast(`${nameOf(slug)} removed`, 'good', { icon: 'circle-minus', ms: 3000,
          action: { label: 'Undo', fn: () => toggle(slug, null, { silent: true }) } });
        return;
      }
      startFlash(`${nameOf(slug)} ${adding ? 'added' : 'removed'}`, () => toggle(slug, null, { silent: true }));
    }

    function startFlash(text, undo) {
      if (flash) clearTimeout(flash.timer);
      flash = { text, undo, timer: setTimeout(endFlash, 4000) };
      renderTray();
    }
    function endFlash() {
      if (!flash) return;
      clearTimeout(flash.timer); flash = null; renderTray();
    }

    function clear() {
      const before = [...set];
      if (!before.length) return;
      set.clear(); save();
      before.forEach(paint); renderTray();
      toast('Selection cleared', 'good', {
        icon: 'eraser',
        action: { label: 'Undo', fn: () => { before.forEach((s) => set.add(s)); save(); before.forEach(paint); renderTray(); } },
      });
    }

    /**
     * Make a card selectable by a tap anywhere on it. Links inside the card
     * (e.g. "More about…") still navigate, and a drag/scroll never selects —
     * the browser only fires `click` for a genuine tap.
     */
    function bind(el, slug, { onChange } = {}) {
      // Grids re-render on filter/search; forget cards no longer on the page.
      const live = (cards.get(slug) || []).filter((c) => c.el.isConnected && c.el !== el);
      live.push({ el, onChange });
      cards.set(slug, live);
      el.dataset.pickable = '';
      el.addEventListener('click', (ev) => {
        if (ev.target.closest('a[href]')) return;
        if (window.getSelection && String(window.getSelection()).length > 2) return;   // they were selecting text
        ev.preventDefault();
        toggle(slug, el.querySelector('.pick-check, .svc-check') || el);
      });
      paint(slug);
    }

    function wireTray() {
      $('trayClear')?.addEventListener('click', () => {
        if (flash) { const u = flash.undo; endFlash(); u(); } else clear();
      });
      renderTray();
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wireTray, { once: true });
    else wireTray();

    return { has: (s) => set.has(s), list: () => [...set], toggle, clear, bind, setCatalogue, renderTray };
  })();

  // ══════════════════════════════════════════════════════════════════
  // LIGHTBOX
  //
  // Shared by the homepage strip, /gallery and the service pages, so a
  // photograph opens the same way wherever it is clicked. Pages hand it
  // a list and an index; it owns the keyboard, the focus trap and the
  // restore-focus-on-close that a gallery built per page always forgets.
  // ══════════════════════════════════════════════════════════════════
  const lightbox = {
    items: [], index: 0, opener: null,

    open(items, index = 0, opener = null) {
      const box = $('lightbox');
      if (!box || !items.length) return;
      this.items = items; this.index = index; this.opener = opener || document.activeElement;
      box.classList.add('open');
      document.body.style.overflow = 'hidden';
      this.render();
      $('lbClose')?.focus();
    },

    close() {
      const box = $('lightbox');
      if (!box) return;
      box.classList.remove('open');
      document.body.style.overflow = '';
      const stage = $('lbStage');
      if (stage) stage.innerHTML = '';          // stop any playing video
      this.opener?.focus?.();
    },

    step(delta) {
      if (!this.items.length) return;
      this.index = (this.index + delta + this.items.length) % this.items.length;
      this.render();
    },

    render() {
      const it = this.items[this.index];
      if (!it) return;
      const stage = $('lbStage'), cap = $('lbCaption'), count = $('lbCount'), thumbs = $('lbThumbs');

      if (stage) {
        stage.innerHTML = it.type === 'video'
          ? `<video src="${esc(it.src)}" controls autoplay playsinline ${it.poster ? `poster="${esc(it.poster)}"` : ''}></video>`
          : `<img src="${esc(it.src)}" alt="${esc(it.alt || it.title || '')}">`;
      }
      if (cap) {
        cap.innerHTML = `<strong style="display:block;font-size:15px">${esc(it.title || '')}</strong>` +
          (it.date ? `<span class="stamp" style="margin-top:4px"><i class="fas fa-calendar" aria-hidden="true"></i>${esc(prettyDate(it.date))}</span>` : '');
      }
      if (count) count.textContent = `${this.index + 1} / ${this.items.length}`;
      if (thumbs) {
        thumbs.innerHTML = this.items.map((t, i) =>
          `<button type="button" class="${i === this.index ? 'on' : ''}" data-i="${i}" aria-label="Show item ${i + 1}">
             <img src="${esc(t.poster || t.src)}" alt="" loading="lazy">
           </button>`).join('');
        $$('button', thumbs).forEach((b) => b.addEventListener('click', () => { this.index = Number(b.dataset.i); this.render(); }));
      }
    },
  };

  function wireLightbox() {
    const box = $('lightbox');
    if (!box) return;
    $('lbClose')?.addEventListener('click', () => lightbox.close());
    $('lbPrev')?.addEventListener('click', () => lightbox.step(-1));
    $('lbNext')?.addEventListener('click', () => lightbox.step(1));
    box.addEventListener('click', (e) => { if (e.target === box) lightbox.close(); });
    document.addEventListener('keydown', (e) => {
      if (!box.classList.contains('open')) return;
      if (e.key === 'Escape')     lightbox.close();
      if (e.key === 'ArrowLeft')  lightbox.step(-1);
      if (e.key === 'ArrowRight') lightbox.step(1);
    });
  }

  // ══════════════════════════════════════════════════════════════════
  // BOOT
  // ══════════════════════════════════════════════════════════════════
  function boot() {
    wireNav();
    wireMisc();
    primeWhatsApp();
    wireLightbox();
    observeReveals();
    hydrateStamps();
    loadAnnouncement();
    // A page left open should not keep insisting something happened
    // "just now" an hour after it did.
    setInterval(() => hydrateStamps(), MIN);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();

  // ── Media renditions ──────────────────────────────────────────────
  //
  // A row from the API carries either `renditions` — produced by the media
  // worker, one entry per size — or only `imageUrl`, which is every row written
  // before the cloud pipeline existed. Both cases go through here so no page
  // has to know which kind it is holding, and so the grid can stop loading
  // full-size photographs to paint 480px tiles.

  const LADDER = ['thumb', 'card', 'web', 'poster', 'preview'];

  function mediaSrc(item, variant = 'thumb') {
    const r = item && item.renditions;
    if (r) {
      if (r[variant] && r[variant].url) return r[variant].url;
      // Walk the ladder. A small source never produces the larger steps, and a
      // video has poster/preview rather than thumb/card/web — so asking for a
      // variant that does not exist must degrade rather than return nothing.
      for (const v of LADDER) if (r[v] && r[v].url) return r[v].url;
    }
    return (item && item.imageUrl) || '';
  }

  // Let the browser pick. It knows the viewport, the device pixel ratio and
  // whether the connection is worth spending on; we do not.
  function mediaSrcset(item) {
    const r = item && item.renditions;
    if (!r) return '';
    return ['thumb', 'card', 'web']
      .filter(v => r[v] && r[v].url && r[v].width)
      .map(v => `${r[v].url} ${r[v].width}w`)
      .join(', ');
  }

  // ── Public surface ────────────────────────────────────────────────
  // ══════════════════════════════════════════════════════════════════
  // REVALIDATE ON RETURN
  //
  // Prices and services change in the dashboard while pages sit open in
  // other tabs — on a phone left on a service page overnight, on the
  // laptop of someone comparing suppliers. A socket would keep those in
  // step to the second, at the cost of a connection per visitor and a
  // reconnect path to get wrong, to solve a problem measured in one
  // person editing a price a few times a month.
  //
  // The moment that actually matters is the visitor coming BACK to the
  // tab: that is when they read it again, and it is free to check then.
  // Anything fresher than `minAge` is left alone so a tab flicked away
  // and back does not refetch.
  // ══════════════════════════════════════════════════════════════════
  function onReturn(fn, minAge = 60000) {
    let last = Date.now();
    const run = () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - last < minAge) return;
      last = Date.now();
      Promise.resolve(fn()).catch(() => {});
    };
    document.addEventListener('visibilitychange', run);
    window.addEventListener('focus', run);
    // Back/forward cache: Safari and Firefox restore the whole page,
    // including data fetched an hour ago, without firing either event.
    window.addEventListener('pageshow', (e) => { if (e.persisted) { last = 0; run(); } });
  }

  window.LS = {
    WA_NUMBER, SITE, BOOK_URL,
    $, $$, esc, safeHref, api, onReturn,
    timeAgo, prettyDate, prettyDateTime, fullDate, isNew, endsIn, countdown, stamp, hydrateStamps, parseDate,
    observeReveals, scrollToSection, toast, lightbox, track, picker, openSheet,
    mediaSrc, mediaSrcset,
  };
})();
