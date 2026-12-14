/*! Minilytics tracker — <script defer data-website-id="SITE_ID" src="https://YOUR-HOST/js/script.js"></script> */
(function () {
  'use strict';
  var w = window, d = document, loc = w.location, nav = w.navigator;
  var script = d.currentScript;
  if (!script) return;

  var siteId = script.getAttribute('data-website-id');
  var endpoint = script.getAttribute('data-api') || new URL(script.src).origin + '/api/event';
  var allowLocal = script.hasAttribute('data-allow-localhost');
  var cookieDomain = script.getAttribute('data-domain');
  // data-cookieless: nothing is stored in the browser; the server derives a daily visitor id instead.
  var cookieless = script.hasAttribute('data-cookieless');
  // data-track="clicks forms errors": opt in to button/link clicks (with dead clicks), form starts/submits/abandons,
  // and JavaScript errors. Rage clicks, engaged time and scroll depth are always on.
  var track = ' ' + (script.getAttribute('data-track') || '').toLowerCase().replace(/[,\s]+/g, ' ') + ' ';
  function tracks(f) { return track.indexOf(' ' + f + ' ') >= 0; }
  var VID = 'ml_vid', SID = 'ml_sid', YEAR = 31536000, SESSION = 1800;

  var queued = (w.minilytics && w.minilytics.q) || [];
  function noop() {}

  // Opt yourself out: visit any page with ?ml_ignore=true (undo with ?ml_ignore=false).
  try {
    var ig = new URLSearchParams(loc.search).get('ml_ignore');
    if (ig === 'true') localStorage.setItem('ml_ignore', '1');
    if (ig === 'false') localStorage.removeItem('ml_ignore');
  } catch (e) {}
  var ignored = false;
  try { ignored = localStorage.getItem('ml_ignore') === '1'; } catch (e) {}
  var local = /^(localhost|127\.|0\.0\.0\.0|\[::1\]|.*\.local$)/.test(loc.hostname) || loc.protocol === 'file:';
  if (!siteId || ignored || nav.webdriver || (local && !allowLocal)) {
    w.minilytics = noop;
    w.minilytics.attribution = function () { return {}; };
    return;
  }

  // ---- cookies (first-party, shared across subdomains so app.site.com and site.com are one visitor)
  function readCookie(name) {
    var m = d.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : null;
  }
  function rootDomain() {
    if (cookieDomain) return cookieDomain;
    var parts = loc.hostname.split('.');
    if (parts.length < 2 || /^\d+$/.test(parts[parts.length - 1])) return null;
    for (var i = parts.length - 2; i >= 0; i--) {
      var cand = parts.slice(i).join('.');
      d.cookie = 'ml_t=1; path=/; domain=' + cand + '; SameSite=Lax';
      if (readCookie('ml_t')) {
        d.cookie = 'ml_t=; path=/; domain=' + cand + '; max-age=0';
        return cand;
      }
    }
    return null;
  }
  var domain = cookieless ? cookieDomain : rootDomain();
  function writeCookie(name, value, maxAge) {
    d.cookie = name + '=' + encodeURIComponent(value) + '; path=/; max-age=' + maxAge + '; SameSite=Lax' +
      (domain ? '; domain=' + domain : '') + (loc.protocol === 'https:' ? '; Secure' : '');
  }
  function uuid() {
    if (w.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 3) | 8).toString(16);
    });
  }
  var mem = {}; // cookieless: the ids the server sent back, in memory only
  function ids() {
    if (cookieless) return mem;
    var vid = readCookie(VID) || uuid();
    var sid = readCookie(SID) || uuid();
    writeCookie(VID, vid, YEAR);
    writeCookie(SID, sid, SESSION); // sliding 30 minute session
    return { vid: vid, sid: sid };
  }

  // ---- transport
  // Personal data in URLs (e.g. ?email= on a payment return page) never leaves the browser.
  var PRIVATE_PARAM = /^(e-?mail|name|phone|password|pass|token|access_token|id_token|auth|code|secret|key|api_key|license_key|license)$/i;
  function cleanUrl(href) {
    try {
      var u = new URL(href);
      var drop = [];
      u.searchParams.forEach(function (_, k) { if (PRIVATE_PARAM.test(k)) drop.push(k); });
      for (var i = 0; i < drop.length; i++) u.searchParams.delete(drop[i]);
      return u.toString();
    } catch (e) { return href; }
  }
  function send(type, extra, beacon) {
    var id = ids();
    var body = { w: siteId, t: type, u: cleanUrl(loc.href), vid: id.vid, sid: id.sid, ck: cookieless ? 1 : undefined, sw: w.screen ? screen.width : 0 };
    for (var k in extra) if (extra[k] !== undefined) body[k] = extra[k];
    var json = JSON.stringify(body);
    // text/plain keeps this a "simple" request: no CORS preflight, works with sendBeacon.
    // fetch with keepalive first: it outlives the page like sendBeacon, but blockers that drop every "ping"
    // request (sendBeacon) let it through, and sendBeacon reports success even when a blocker drops it.
    // sendBeacon is only the fallback for browsers without fetch.
    if (w.fetch) {
      try {
        return fetch(endpoint, { method: 'POST', body: json, keepalive: true, credentials: 'omit', headers: { 'Content-Type': 'text/plain' } })
          .then(remember).catch(noop);
      } catch (e) {}
    }
    if (beacon && nav.sendBeacon) {
      try { nav.sendBeacon(endpoint, new Blob([json], { type: 'text/plain' })); } catch (e) {}
    }
  }

  function remember(res) {
    if (!cookieless || res.status !== 202) return;
    return res.json().then(function (j) {
      if (j && j.vid && (j.vid !== mem.vid || j.sid !== mem.sid)) { mem = { vid: j.vid, sid: j.sid }; tagCheckoutLinks(); }
    });
  }

  // ---- engaged time (only while the tab is visible) and scroll depth, both for the page they happened on
  var visibleSince = d.visibilityState === 'visible' ? Date.now() : 0;
  var pending = 0, pings = 0, pageUrl = null, maxScroll = 0, sentScroll = 0;
  function scrollDepth() {
    var el = d.documentElement, body = d.body;
    var h = Math.max(el.scrollHeight, body ? body.scrollHeight : 0);
    var seen = (w.scrollY || el.scrollTop || 0) + (w.innerHeight || el.clientHeight || 0);
    return h > 0 ? Math.min(100, Math.round((seen / h) * 100)) : 100;
  }
  var scrollQueued = false;
  w.addEventListener('scroll', function () {
    if (scrollQueued) return;
    scrollQueued = true;
    setTimeout(function () { scrollQueued = false; var s = scrollDepth(); if (s > maxScroll) maxScroll = s; }, 200);
  }, { passive: true });
  function flushTime(beacon) {
    if (!pageUrl) return;
    if (visibleSince) { pending += Date.now() - visibleSince; visibleSince = d.visibilityState === 'visible' ? Date.now() : 0; }
    var s = scrollDepth();
    if (s > maxScroll) maxScroll = s;
    if (pending >= 1000 || maxScroll > sentScroll) {
      send('ping', { d: Math.round(pending), sd: maxScroll, u: pageUrl }, beacon);
      pending = 0;
      sentScroll = maxScroll;
    }
  }
  d.addEventListener('visibilitychange', function () {
    if (d.visibilityState === 'visible') visibleSince = Date.now();
    else flushTime(true);
  });
  w.addEventListener('pagehide', function () { flushTime(true); abandonForms(); flushGoals(true); });
  setInterval(function () {
    if (d.visibilityState === 'visible' && pings < 30) { pings++; flushTime(false); }
  }, 60000);

  // ---- did the visitor act on this page? A real click, tap or key press since the page was shown. Goals sent
  // after one carry a: 1. Goals a page sends on load ("shown", "viewed") don't: headless browsers and AI agents
  // trigger those too, so they don't prove a person is there (the server's datacenter filter relies on this).
  var acted = false;
  function act(e) { if (e.isTrusted !== false) acted = true; }
  d.addEventListener('pointerdown', act, { capture: true, passive: true });
  d.addEventListener('keydown', act, { capture: true, passive: true });

  // ---- pageviews (including single-page-app navigation)
  var lastPage = null, firstView = true, inflight = null, held = [];
  function pageview() {
    var page = loc.pathname + loc.search;
    if (page === lastPage) return;
    if (lastPage !== null) { flushTime(false); abandonForms(true); }
    lastPage = page;
    acted = false;
    pageUrl = cleanUrl(loc.href);
    maxScroll = 0; sentScroll = 0; perPage = {};
    pings = 0;
    // Goals sent while this pageview is on its way wait for it (see goal()).
    var sent = (inflight = send('pageview', { r: firstView ? d.referrer : '' }));
    // A slow or stuck request holds goals 3 s at most.
    function release() { if (inflight === sent) { inflight = null; flushGoals(false); } }
    if (sent) { sent.then(release); setTimeout(release, 3000); }
    firstView = false;
  }
  var hist = w.history;
  if (hist && hist.pushState) {
    ['pushState', 'replaceState'].forEach(function (fn) {
      var orig = hist[fn];
      hist[fn] = function () { var r = orig.apply(this, arguments); setTimeout(pageview, 0); return r; };
    });
    w.addEventListener('popstate', pageview);
  }
  // Back/forward restores the page from the browser's cache without rerunning this script, so a visitor
  // who went to a checkout and pressed Back would be invisible. Count the return as a pageview.
  w.addEventListener('pageshow', function (e) {
    if (!e.persisted) return;
    flushTime(false);
    lastPage = null;
    if (d.visibilityState === 'visible') visibleSince = Date.now();
    pageview();
  });

  // ---- goals, outbound links, checkout links
  // Events are timed when the server receives them. A goal sent on page load (or right after an
  // app navigation, before the deferred pageview) would race its pageview and land first, so the
  // journey reads goal-then-view and a "page, then goal" funnel misses the visitor. So the page's
  // pageview goes first, and goals wait until the server has stored it. Leaving the page sends any
  // waiting goals at once (keepalive fetch, see send()), so none is lost.
  function goal(name, props) {
    if (!name) return;
    pageview();
    later('goal', { n: String(name).slice(0, 64), p: props || undefined, a: acted ? 1 : undefined });
  }
  // Clicks, forms and errors wait for the pageview the same way (the server drops them without a visit).
  function later(type, payload) {
    payload.u = cleanUrl(loc.href);
    held.push({ t: type, b: payload });
    if (!inflight) flushGoals(true);
  }
  function flushGoals(beacon) {
    var list = held;
    held = [];
    for (var i = 0; i < list.length; i++) send(list[i].t, list[i].b, beacon);
  }

  // ---- interactions: rage and dead clicks, button clicks, forms, errors (capped per page)
  var perPage = {};
  function capped(key, max) { perPage[key] = (perPage[key] || 0) + 1; return perPage[key] > max; }
  var EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/g;
  function labelOf(el) {
    var t = el.getAttribute('aria-label') || el.getAttribute('title') || (el.tagName === 'INPUT' ? el.value : el.textContent) || '';
    // A drawn shape (an svg rect or path in an icon or a tile face) says nothing itself: name it by its nearest labelled parent.
    if (!t.trim() && el.closest) {
      var up = el.closest('[aria-label],[title]');
      if (up && up !== el) t = up.getAttribute('aria-label') || up.getAttribute('title') || '';
    }
    t = t.replace(EMAIL, '[email]').replace(/\s+/g, ' ').trim().slice(0, 64);
    return t || el.tagName.toLowerCase() + (el.id ? '#' + el.id : '');
  }
  function selectorOf(el) {
    var s = el.tagName.toLowerCase();
    if (el.id) return (s + '#' + el.id).slice(0, 100);
    var c = typeof el.className === 'string' ? el.className.trim().split(/\s+/)[0] : '';
    return (c ? s + '.' + c : s).slice(0, 100);
  }
  function interaction(type, kind, name, props) {
    var p = props || {};
    later(type, { k: kind, n: name, p: p });
  }
  var CLICKABLE = 'button, a[href], [role="button"], [role="link"], [role="tab"], [role="menuitem"], input[type="submit"], input[type="button"], summary, [onclick], [data-ml-goal]';
  var clicks = [], raged = 0;
  // A keypad where quick repeat taps are the point (three taps on "5" make three 5s) opts out with data-ml-repeat.
  function onRage(e) {
    if (e.target.closest && e.target.closest('[data-ml-repeat],[data-ml-ignore]')) return;
    var now = Date.now();
    clicks.push({ t: now, x: e.clientX, y: e.clientY });
    while (clicks.length && now - clicks[0].t > 800) clicks.shift();
    var near = 0;
    for (var i = 0; i < clicks.length; i++) if (Math.abs(clicks[i].x - e.clientX) < 30 && Math.abs(clicks[i].y - e.clientY) < 30) near++;
    // Once per burst: a burst ends after 800ms without a click.
    if (near >= 3 && now - raged > 800 && !capped('rage', 5)) {
      var el = e.target.closest ? (e.target.closest(CLICKABLE) || e.target) : e.target;
      interaction('click', 'rage', labelOf(el), { s: selectorOf(el) });
    }
    if (near >= 3) raged = now;
  }
  // What the page looked like when the press began. Many controls act on press, before the click event: tabs that
  // switch on focus (focus moves on mousedown), menus on pointerdown. Measured from the click alone, their change has
  // already happened, so a working tab read as a dead click. A click within 2s of its press counts the page changes
  // and the address from the press. Focus still counts from the click: a button takes focus on mousedown in Chrome,
  // which alone is no sign it worked.
  var press = null;
  function onPressStart() {
    if (!w.MutationObserver) return;
    if (press) press.mo.disconnect();
    var p = { t: Date.now(), href: loc.href, changed: false, mo: null };
    p.mo = new MutationObserver(function () { p.changed = true; });
    p.mo.observe(d.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
    press = p;
    setTimeout(function () { p.mo.disconnect(); if (press === p) press = null; }, 2000);
  }
  // A click that only scrolls the page (a "back to the card" button, a skip link, an editor brought into view) or
  // opens the print dialog changed nothing in the DOM, yet it worked.
  var scrolledAt = 0, printedAt = 0;
  w.addEventListener('scroll', function () { scrolledAt = Date.now(); }, { capture: true, passive: true });
  w.addEventListener('beforeprint', function () { printedAt = Date.now(); });
  // Tapping the option that is already chosen (a selected tab, radio, toggle or current item) doing nothing is right.
  var CHOSEN = '[aria-pressed="true"],[aria-checked="true"],[aria-selected="true"],[aria-current]:not([aria-current="false"]),[data-checked],[data-selected]';
  var watching = [];
  function watchDead(el) {
    if (el.matches && el.matches(CHOSEN)) return;
    var at = Date.now();
    // One check per element at a time: a burst of clicks on a broken button is one dead click (and a rage click).
    if (!w.MutationObserver || watching.indexOf(el) >= 0 || capped('deadwatch', 50)) return;
    watching.push(el);
    var href = loc.href, focus = d.activeElement, changed = false;
    var p = press && Date.now() - press.t < 2000 ? press : null;
    if (p) { href = p.href; changed = p.changed; }
    var mo = new MutationObserver(function () { changed = true; });
    mo.observe(d.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
    setTimeout(function () {
      mo.disconnect();
      watching.splice(watching.indexOf(el), 1);
      if (p && p.changed) changed = true;
      if (changed || loc.href !== href || d.activeElement !== focus || d.visibilityState !== 'visible' || scrolledAt >= at || printedAt >= at) return;
      if (!capped('dead', 10)) interaction('click', 'dead', labelOf(el), { s: selectorOf(el) });
    }, 1000);
  }
  function onAutoClick(e, a, external) {
    var el = e.target.closest(CLICKABLE);
    if (!el || el.closest('[data-ml-goal]') || el.closest('[data-ml-ignore]') || external) return;
    if (!capped('click', 30)) interaction('click', 'auto', labelOf(el), { s: selectorOf(el) });
    // Links to other pages are left out: a slow page load would look like a click that did nothing.
    if (!a || (a.getAttribute('href') || '').charAt(0) === '#') watchDead(el);
  }
  var forms = [];
  function formName(f) {
    var n = f.getAttribute('name') || f.id || f.getAttribute('data-ml-form');
    if (!n) { try { n = new URL(f.action || loc.href).pathname; } catch (e) { n = 'form'; } }
    return String(n).slice(0, 120);
  }
  function formState(f) {
    for (var i = 0; i < forms.length; i++) if (forms[i].f === f) return forms[i];
    var st = { f: f, name: formName(f), started: false, done: false, field: null, url: cleanUrl(loc.href) };
    forms.push(st);
    return st;
  }
  // At page exit every started form; on an app navigation only forms no longer on the page (then they're forgotten).
  function abandonForms(gone) {
    for (var i = 0; i < forms.length; i++) {
      var st = forms[i];
      if (gone && d.documentElement.contains(st.f)) continue;
      if (st.started && !st.done) {
        st.done = true;
        // Field name only (never what was typed), to see where people gave up.
        held.push({ t: 'form', b: { k: 'abandon', n: st.name, p: st.field ? { f: st.field } : {}, u: st.url } });
      }
    }
    if (gone) forms = forms.filter(function (x) { return d.documentElement.contains(x.f); });
  }
  if (tracks('forms')) {
    d.addEventListener('focusin', function (e) {
      var el = e.target;
      if (!el || !el.form || !/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) || /^(hidden|submit|button)$/.test(el.type)) return;
      var st = formState(el.form);
      st.field = (el.getAttribute('name') || el.id || el.type || '').slice(0, 64) || null;
      if (!st.started) { st.started = true; interaction('form', 'start', st.name); }
    }, true);
    d.addEventListener('submit', function (e) {
      var st = e.target && e.target.tagName === 'FORM' ? formState(e.target) : null;
      if (!st || st.done) return;
      st.done = true;
      interaction('form', 'submit', st.name);
      flushGoals(true);
    }, true);
  }
  if (tracks('errors')) {
    var seenErr = {};
    var onErr = function (msg, src, line) {
      msg = String(msg || 'Error').replace(EMAIL, '[email]').slice(0, 200);
      if (seenErr[msg] || capped('error', 5)) return;
      seenErr[msg] = 1;
      var file = '';
      try { file = src ? new URL(src, loc.href).pathname.slice(0, 200) : ''; } catch (e) {}
      interaction('error', 'js', msg, { src: file || undefined, l: line || undefined });
    };
    w.addEventListener('error', function (e) { if (e && e.message) onErr(e.message, e.filename, e.lineno); });
    w.addEventListener('unhandledrejection', function (e) {
      var r = e && e.reason;
      onErr('Unhandled rejection: ' + (r && r.message ? r.message : String(r)), r && r.fileName, r && r.lineNumber);
    });
  }
  function attribution() {
    var id = ids();
    if (!id.vid) return {}; // cookieless, before the first pageview is recorded
    return { ml_visitor_id: id.vid, ml_session_id: id.sid };
  }
  // Checkout links carry the visitor. Keep the merchant's own reference ID if it already exists.
  // Links are tagged as soon as they appear on the
  // page, not just on click, because other scripts (e.g. Umami's click tracking) may copy the href and
  // navigate before our click handler runs.
  function tagCheckoutLink(a) {
    try {
      var u = new URL(a.href);
      var att = attribution();
      if (!att.ml_visitor_id) return;
      var q = u.searchParams;
      if (/(^|\.)dodopayments\.com$/.test(u.hostname)) {
        q.set('metadata_ml_visitor_id', att.ml_visitor_id);
        q.set('metadata_ml_session_id', att.ml_session_id);
      } else if (u.hostname === 'buy.stripe.com') {
        var ref = q.get('client_reference_id');
        if (ref && ref.indexOf('ml_') !== 0) return;
        q.set('client_reference_id', 'ml_' + att.ml_visitor_id + '__' + att.ml_session_id);
      } else if ((u.hostname === 'buy.polar.sh' || u.hostname === 'sandbox.polar.sh') && /^\/polar_cl_/.test(u.pathname)) {
        var polarRef = q.get('reference_id');
        var prefix = 'ml_polar_' + siteId + '__';
        if (polarRef && polarRef.indexOf(prefix) !== 0) return;
        q.set('reference_id', prefix + att.ml_visitor_id + '__' + att.ml_session_id);
      } else return;
      var next = u.toString();
      if (a.href !== next) a.href = next;
    } catch (e) {}
  }
  function tagCheckoutLinks() {
    var links = d.querySelectorAll('a[href*="dodopayments.com"], a[href*="buy.stripe.com"], a[href*="polar.sh"]');
    for (var i = 0; i < links.length; i++) tagCheckoutLink(links[i]);
  }
  var tagQueued = false;
  function queueTag() {
    if (tagQueued) return;
    tagQueued = true;
    setTimeout(function () { tagQueued = false; tagCheckoutLinks(); }, 50);
  }
  if (w.MutationObserver) {
    new MutationObserver(queueTag).observe(d.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });
  }
  if (d.readyState === 'loading') d.addEventListener('DOMContentLoaded', tagCheckoutLinks);
  else tagCheckoutLinks();
  // Refresh right before a click starts, in case the session id rotated while the page sat idle.
  function onPress(e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (a) tagCheckoutLink(a);
  }
  d.addEventListener('pointerdown', onPress, true);
  if (tracks('clicks')) d.addEventListener('pointerdown', onPressStart, true);
  d.addEventListener('keydown', function (e) { if (e.key === 'Enter') onPress(e); }, true);
  function onClick(e) {
    var el = e.target && e.target.closest ? e.target : null;
    if (!el) return;
    if (e.type === 'click') {
      onRage(e);
      if (tracks('clicks')) {
        var la = el.closest('a[href]'), ext = false;
        if (la) { try { var lu = new URL(la.href, loc.href); ext = lu.hostname !== loc.hostname; } catch (er) {} }
        onAutoClick(e, la, ext);
      }
    }
    var g = el.closest('[data-ml-goal]');
    if (g) {
      var props = {};
      for (var i = 0; i < g.attributes.length; i++) {
        var at = g.attributes[i];
        if (at.name.indexOf('data-ml-goal-') === 0) props[at.name.slice(13)] = at.value.slice(0, 255);
      }
      goal(g.getAttribute('data-ml-goal'), Object.keys(props).length ? props : undefined);
    }
    var a = el.closest('a[href]');
    if (a) {
      tagCheckoutLink(a);
      try {
        var u = new URL(a.href, loc.href);
        if (/^https?:$/.test(u.protocol) && u.hostname !== loc.hostname && !(domain && u.hostname.slice(-domain.length) === domain)) {
          send('outbound', { n: u.origin + u.pathname }, true);
        }
      } catch (err) {}
    }
  }
  d.addEventListener('click', onClick, true);
  d.addEventListener('auxclick', onClick, true);

  // ---- public API
  function api(cmd, a, b) {
    if (cmd === 'goal' || cmd === 'track') goal(a, b);
    else if (cmd === 'identify' && a) send('identify', { p: { user_id: a.user_id || a.id, email: a.email, name: a.name } });
    else if (cmd === 'pageview') { flushTime(false); lastPage = null; pageview(); }
  }
  api.attribution = attribution;
  w.minilytics = api;

  pageview();
  for (var q = 0; q < queued.length; q++) api.apply(null, queued[q]);
})();
