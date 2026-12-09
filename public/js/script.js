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
    if (beacon && nav.sendBeacon) {
      try { if (nav.sendBeacon(endpoint, new Blob([json], { type: 'text/plain' }))) return; } catch (e) {}
    }
    try {
      return fetch(endpoint, { method: 'POST', body: json, keepalive: true, credentials: 'omit', headers: { 'Content-Type': 'text/plain' } })
        .then(remember).catch(noop);
    } catch (e) {}
  }

  function remember(res) {
    if (!cookieless || res.status !== 202) return;
    return res.json().then(function (j) {
      if (j && j.vid && (j.vid !== mem.vid || j.sid !== mem.sid)) { mem = { vid: j.vid, sid: j.sid }; tagCheckoutLinks(); }
    });
  }

  // ---- engaged time (only while the tab is visible)
  var visibleSince = d.visibilityState === 'visible' ? Date.now() : 0;
  var pending = 0, pings = 0;
  function flushTime(beacon) {
    if (visibleSince) { pending += Date.now() - visibleSince; visibleSince = d.visibilityState === 'visible' ? Date.now() : 0; }
    if (pending >= 1000) { send('ping', { d: Math.round(pending) }, beacon); pending = 0; }
  }
  d.addEventListener('visibilitychange', function () {
    if (d.visibilityState === 'visible') visibleSince = Date.now();
    else flushTime(true);
  });
  w.addEventListener('pagehide', function () { flushTime(true); flushGoals(true); });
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
    if (lastPage !== null) flushTime(false);
    lastPage = page;
    acted = false;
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
    lastPage = null;
    if (d.visibilityState === 'visible') visibleSince = Date.now();
    pageview();
  });

  // ---- goals, outbound links, Dodo / Stripe checkout links
  // Events are timed when the server receives them. A goal sent on page load (or right after an
  // app navigation, before the deferred pageview) would race its pageview and land first, so the
  // journey reads goal-then-view and a "page, then goal" funnel misses the visitor. So the page's
  // pageview goes first, and goals wait until the server has stored it. Leaving the page sends any
  // waiting goals at once by beacon, so none is lost.
  function goal(name, props) {
    if (!name) return;
    pageview();
    held.push({ n: String(name).slice(0, 64), p: props || undefined, u: cleanUrl(loc.href), a: acted ? 1 : undefined });
    if (!inflight) flushGoals(true);
  }
  function flushGoals(beacon) {
    var list = held;
    held = [];
    for (var i = 0; i < list.length; i++) send('goal', list[i], beacon);
  }
  function attribution() {
    var id = ids();
    if (!id.vid) return {}; // cookieless, before the first pageview is recorded
    return { ml_visitor_id: id.vid, ml_session_id: id.sid };
  }
  // Checkout links carry the visitor: Dodo links as metadata, Stripe payment links (buy.stripe.com) in
  // client_reference_id, unless the site already sets its own. They're tagged as soon as they appear on the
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
      } else return;
      var next = u.toString();
      if (a.href !== next) a.href = next;
    } catch (e) {}
  }
  function tagCheckoutLinks() {
    var links = d.querySelectorAll('a[href*="dodopayments.com"], a[href*="buy.stripe.com"]');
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
  d.addEventListener('keydown', function (e) { if (e.key === 'Enter') onPress(e); }, true);
  function onClick(e) {
    var el = e.target && e.target.closest ? e.target : null;
    if (!el) return;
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
    else if (cmd === 'pageview') { lastPage = null; pageview(); }
  }
  api.attribution = attribution;
  w.minilytics = api;

  pageview();
  for (var q = 0; q < queued.length; q++) api.apply(null, queued[q]);
})();
