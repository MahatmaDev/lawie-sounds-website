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
           (icon ? `<i class="fas ${esc(icon)}"></i>` : '') +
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
  // SHORT SECTION URLS
  //
  // /how, /reviews, /faq and friends are real, shareable URLs: on the
  // server they 301 to the matching homepage anchor. Here they are made
  // to behave like anchors when the section is already on the page —
  // smooth scroll, no navigation, and the address bar left showing the
  // short URL rather than a hash. One href works on every page, which
  // is what lets the header be shared markup at all.
  // ══════════════════════════════════════════════════════════════════
  // On the homepage, /services and /gallery scroll to the matching
  // section; on every other page they navigate to the full page. That is
  // the client's path: welcome → services → gallery → full gallery.
  // Canonical names come first: the first key that maps to an id is the
  // one written back into the address bar.
  const SECTIONS = {
    services: 'services',
    gallery:  'gallery',
    latest:   'latest',
    reviews:  'reviews',
    contact:  'contact',
    work:     'gallery',
    how:      'services',
    about:    'contact',
    faq:      'contact',
  };
  const PAGE_ROUTES = new Set(['services', 'gallery']);

  // A section that exists but is hidden (reviews before there are any)
  // is not a scroll target — the link should navigate instead.
  const onPage = (id) => {
    const el = document.getElementById(id);
    return el && !el.hidden && el.getClientRects().length > 0 ? el : null;
  };

  function scrollToSection(id) {
    const target = onPage(id);
    if (!target) return false;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    target.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
    // Move focus too, or a keyboard user's next Tab continues from the
    // top of the document rather than from where the page just moved.
    target.setAttribute('tabindex', '-1');
    target.focus({ preventScroll: true });
    return true;
  }

  function wireSectionLinks() {
    // /services and /gallery are also real pages, so on the homepage the
    // address bar gets a #hash for them — a reload must stay on the home
    // page, not jump to the full page.
    const urlFor = (id) => {
      const short = Object.keys(SECTIONS).find((k) => SECTIONS[k] === id);
      return short && !PAGE_ROUTES.has(short) ? `/${short}` : `#${id}`;
    };

    document.addEventListener('click', (ev) => {
      const a = ev.target.closest('a[href]');
      if (!a || ev.defaultPrevented || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button !== 0) return;
      if (a.target && a.target !== '_self') return;

      const href = a.getAttribute('href') || '';
      const key = href.replace(/^\/+|\/+$/g, '');
      const id = SECTIONS[key] || (href.startsWith('#') ? href.slice(1) : null);
      if (!id) return;
      if (!onPage(id)) return;   // not on this page (or hidden) — let it navigate

      ev.preventDefault();
      // Close the mobile menu if the link was inside it.
      const nav = $('mobileNav'), btn = $('menuBtn');
      if (nav && !nav.hidden && nav.contains(a)) {
        nav.hidden = true;
        btn?.setAttribute('aria-expanded', 'false');
        if (btn) btn.innerHTML = '<i class="fas fa-bars"></i><span>Menu</span>';
      }
      scrollToSection(id);
      try { history.replaceState(null, '', urlFor(id)); } catch {}
    });

    // Arriving at /#faq (which is where the 301 lands) — tidy the
    // address bar to the short form so the URL that gets copied is clean.
    const hash = (location.hash || '').slice(1);
    if (hash && onPage(hash)) {
      try { history.replaceState(null, '', urlFor(hash)); } catch {}
    }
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

  function wireHeader() {
    const header = document.querySelector('.site-header');
    if (header) {
      const onScroll = () => header.classList.toggle('stuck', window.scrollY > 24);
      window.addEventListener('scroll', onScroll, { passive: true });
      onScroll();
    }

    const menuBtn = $('menuBtn'), mobileNav = $('mobileNav');
    if (menuBtn && mobileNav) {
      menuBtn.addEventListener('click', () => {
        const open = mobileNav.hasAttribute('hidden');
        mobileNav.toggleAttribute('hidden', !open);
        menuBtn.setAttribute('aria-expanded', String(open));
        menuBtn.innerHTML = `<i class="fas fa-${open ? 'xmark' : 'bars'}"></i><span>${open ? 'Close' : 'Menu'}</span>`;
      });
      $$('.mnav').forEach((a) => a.addEventListener('click', () => {
        mobileNav.setAttribute('hidden', '');
        menuBtn.setAttribute('aria-expanded', 'false');
        menuBtn.innerHTML = '<i class="fas fa-bars"></i><span>Menu</span>';
      }));
    }

    // Mark the nav entry for the page we are on. On the homepage the
    // in-view observer below takes over and keeps it moving.
    const path = location.pathname.replace(/\/+$/, '') || '/';
    $$('.nav-link, .mnav').forEach((a) => {
      const href = (a.getAttribute('href') || '').replace(/\/+$/, '');
      if (href && href === path) a.classList.add('active');
    });
  }

  /** Homepage only: highlight whichever section is currently in view. */
  function wireScrollSpy() {
    const links = new Map();
    for (const a of $$('.nav-link')) {
      const href = (a.getAttribute('href') || '').replace(/^\/+|^#/, '').replace(/\/+$/, '');
      const id = SECTIONS[href] || href;
      if (id && document.getElementById(id)) links.set(id, a);  // hidden ones simply never intersect
    }
    if (!links.size) return;
    const spy = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const link = links.get(e.target.id);
        if (!link) continue;
        links.forEach((l) => l.classList.remove('active'));
        link.classList.add('active');
      }
    }, { rootMargin: '-45% 0px -50%' });
    links.forEach((_, id) => spy.observe(document.getElementById(id)));
  }

  function wireMisc() {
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
      cta.innerHTML = `${esc(live.ctaText || 'Find out more')} <i class="fas fa-arrow-right" style="font-size:11px"></i>`;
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
    toastEl.innerHTML = `<i class="fas fa-${esc(ic)}"></i><span>${esc(message)}</span>` +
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
          ? `<i class="fas fa-circle-check" style="color:var(--gold);margin-right:6px"></i>${esc(flash.text)}`
          : `${n} service${n === 1 ? '' : 's'} selected`;
      }
      if (names) names.textContent = flash
        ? `${n} selected`
        : (list.length > 2 ? `${list.slice(0, 2).join(', ')} +${list.length - 2} more` : list.join(', '));
      if (clr) clr.innerHTML = flash ? '<i class="fas fa-rotate-left"></i>Undo' : 'Clear';
      const go = $('trayGo');
      if (go) {
        go.href = '/book?service=' + encodeURIComponent([...set].join(','));
        go.innerHTML = `Book ${n === 1 ? 'this service' : n + ' services'} <i class="fas fa-arrow-right"></i>`;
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
      dot.innerHTML = '<i class="fas fa-check"></i>';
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
          (it.date ? `<span class="stamp" style="margin-top:4px"><i class="fas fa-calendar"></i>${esc(prettyDate(it.date))}</span>` : '');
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
    wireHeader();
    wireScrollSpy();
    wireSectionLinks();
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
    observeReveals, scrollToSection, toast, lightbox, track, picker,
    mediaSrc, mediaSrcset,
  };
})();
