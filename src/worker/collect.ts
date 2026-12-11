import type { Context } from 'hono';
import { classify } from '../shared/sources';
import { polarCheckoutId } from '../shared/polar';
import { razorpayPaymentId } from '../shared/razorpay';
import { ipBucket, siteOwnerActive } from './auth';
import { getSite, type AppEnv, type Site } from './env';
import { cookielessIds, type VisitHints } from './cookieless';
import { clientIp, isOwnerVisit } from './owner';
import { isDatacenter, isScanner } from './lib/networks';
import { isBot, parseUA } from './lib/ua';
import { FLAG_BURST_SQL } from './stats';
import { creditedSessionSql, dodoProductOfLink, learnDodoProducts } from './payments';

const TYPES = new Set(['pageview', 'goal', 'outbound', 'ping', 'identify', 'click', 'form', 'error']);
const MAX_PING_MS = 10 * 60_000;
/** Interactions the tracker reports when the site opts in (data-track="clicks forms errors"); rage clicks always. */
const INTERACTIONS: Record<string, Set<string>> = {
  click: new Set(['auto', 'rage', 'dead']),
  form: new Set(['start', 'submit', 'abandon']),
  error: new Set(['js']),
};

interface Payload {
  w: string;
  t: string;
  u: string;
  r?: string;
  vid: string;
  sid: string;
  /** Cookieless mode: the tracker sends no ids, the server derives them (see cookieless.ts). */
  ck?: number;
  sw?: number;
  n?: string;
  p?: Record<string, unknown>;
  d?: number;
  /** Goals only: 1 when the visitor clicked, tapped or typed on the page before the goal (see the tracker). */
  a?: number;
  /** Ping: deepest scroll reached on the page, 0-100. */
  sd?: number;
  /** Click / form / error: which kind (see INTERACTIONS). */
  k?: string;
}

const clip = (s: unknown, n = 255): string | null =>
  typeof s === 'string' && s.trim() ? s.trim().slice(0, n) : null;

const isId = (s: unknown): s is string => typeof s === 'string' && /^[\w-]{8,64}$/.test(s);

export function normalizePath(pathname: string): string {
  let p = pathname || '/';
  try {
    p = decodeURI(p);
  } catch {}
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p.slice(0, 500);
}

function stripWww(h: string) {
  return h.replace(/^www\./, '').toLowerCase();
}

/** Is `hostname` the site's domain or one of its subdomains? */
export function belongsTo(hostname: string, domain: string): boolean {
  const h = stripWww(hostname);
  const d = stripWww(domain);
  return h === d || h.endsWith('.' + d);
}

const MAX_BODY = 8192;

/** Binds: engaged ms, scroll (0-100 or NULL to leave it), site id, session id, path. */
export const PING_EVENT_SQL = `UPDATE events SET engaged_ms = COALESCE(engaged_ms, 0) + ?1,
    scroll = CASE WHEN ?2 IS NULL THEN scroll ELSE MAX(COALESCE(scroll, 0), ?2) END
  WHERE id = (SELECT MAX(id) FROM events WHERE site_id = ?3 AND session_id = ?4 AND type = 'pageview' AND path = ?5)`;
// MAX(id), not ORDER BY ts: ordering by time makes SQLite walk the whole site's (site_id, ts) index instead of this visit's
// few rows (events_session). Ids only grow, so the highest is the latest view.

export async function handleEvent(c: Context<AppEnv>) {
  // Turn big bodies away before reading them into memory.
  if (Number(c.req.header('content-length')) > MAX_BODY) return c.body(null, 413);
  const raw = await c.req.text();
  if (raw.length > MAX_BODY) return c.body(null, 413);
  let body: Payload;
  try {
    body = JSON.parse(raw);
  } catch {
    return c.body(null, 400);
  }
  if (!body || !isId(body.w) || !TYPES.has(body.t)) return c.body(null, 400);
  const cookieless = body.ck === 1;
  if (!cookieless && (!isId(body.vid) || !isId(body.sid))) return c.body(null, 400);

  const ua = c.req.header('user-agent') ?? '';
  if (isBot(ua)) return c.body(null, 202);
  // Optional Workers rate limit (see wrangler.jsonc): one address flooding a site with fake events can't fill
  // its stats with junk or use up the database's daily write quota. A real visitor sends a few events a minute.
  if (c.env.EVENT_LIMITER && !(await c.env.EVENT_LIMITER.limit({ key: `${body.w}:${ipBucket(clientIp(c))}` })).success) {
    return c.body(null, 429);
  }

  const site = await getSite(c.env.DB, body.w);
  if (!site) return c.body(null, 404);
  // Hosted mode: stop recording when the owner's plan has ended (quietly, so their site never shows errors).
  if (!siteOwnerActive(c.env, site)) return c.body(null, 202);

  let url: URL;
  try {
    url = new URL(body.u);
  } catch {
    return c.body(null, 400);
  }
  // Only accept data for the site's own domain, so nobody can pollute your stats from elsewhere.
  if (!belongsTo(url.hostname, site.domain)) return c.body(null, 403);
  // Owners checking their own site would otherwise show up as visitors and "online".
  if (await isOwnerVisit(c, site)) return c.body(null, 202);

  const now = Date.now();
  const geo = geoOf(c);
  if (cookieless) {
    // The visitor id always comes from the daily hash; ids sent along only count if they match an open session.
    Object.assign(body, await cookielessIds(c.env.DB, site.id, clientIp(c), ua, now, visitHints(body, site, ua, geo)));
  }
  await ingest(c.env.DB, site, body, url, ua, geo, now, botReason(c));
  // The tracker keeps these in memory only, to tag checkouts (window.minilytics.attribution()).
  if (cookieless) return c.json({ vid: body.vid, sid: body.sid }, 202);
  return c.body(null, 202);
}

/**
 * Is the tracker proxied through the site's own domain (to dodge ad blockers)? Then the request comes from the
 * proxy's server, so its network says nothing about the visitor.
 */
function isProxied(c: Context<AppEnv>): boolean {
  if (c.req.header('x-vercel-ip-country')) return true;
  const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
  return !!forwarded && forwarded !== c.req.header('cf-connecting-ip');
}

/** Why a session looks like a bot when it arrives (see migrations/0011_session_bot.sql and scripts/backfill-meta-scanners.sql). */
type BotReason = 'datacenter' | 'scanner' | null;

/** People rarely browse from cloud and hosting networks; scrapers, headless browsers and link scanners usually do. */
function botReason(c: Context<AppEnv>): BotReason {
  if (isProxied(c)) return null;
  const asn = (c.req.raw as { cf?: IncomingRequestCfProperties }).cf?.asn as number | undefined;
  return isScanner(asn) ? 'scanner' : isDatacenter(asn) ? 'datacenter' : null;
}

/** What cookieless mode can use to keep a visit together when the IP changes (see cookieless.ts). */
function visitHints(body: Payload, site: Site, ua: string, geo: Geo): VisitHints {
  const hints: VisitHints = { sid: isId(body.sid) ? body.sid : undefined };
  if (body.t === 'pageview' && body.r) {
    try {
      const r = new URL(body.r);
      if (/^https?:$/.test(r.protocol) && belongsTo(r.hostname, site.domain)) {
        const { browser, os, device } = parseUA(ua, Number(body.sw) || undefined);
        hints.from = { path: normalizePath(r.pathname), browser, os, device, country: geo.country, city: geo.city };
      }
    } catch {}
  }
  return hints;
}

export interface Geo {
  country: string | null;
  region: string | null;
  city: string | null;
  lat: number | null;
  lon: number | null;
}

/** City-level coordinates, rounded to 2 decimals (~1 km) so no precise location is ever stored. */
function coord(v: unknown, max: number): number | null {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
  return Number.isFinite(n) && Math.abs(n) <= max ? Math.round(n * 100) / 100 : null;
}

/**
 * Visitor location. When the script is proxied through your own domain (to dodge ad blockers),
 * Cloudflare sees the proxy's location, so trust the proxy's geo headers when present (Vercel sets these).
 */
function geoOf(c: Context<AppEnv>): Geo {
  const h = (n: string) => {
    const v = c.req.header(n);
    try {
      return v ? decodeURIComponent(v) : null;
    } catch {
      return v ?? null;
    }
  };
  if (h('x-vercel-ip-country')) {
    return {
      country: h('x-vercel-ip-country'),
      region: h('x-vercel-ip-country-region'),
      city: h('x-vercel-ip-city'),
      lat: coord(h('x-vercel-ip-latitude'), 90),
      lon: coord(h('x-vercel-ip-longitude'), 180),
    };
  }
  const cf = (c.req.raw as { cf?: IncomingRequestCfProperties }).cf;
  return {
    country: (cf?.country as string) ?? null,
    region: (cf?.region as string) ?? null,
    city: (cf?.city as string) ?? null,
    lat: coord(cf?.latitude, 90),
    lon: coord(cf?.longitude, 180),
  };
}

export async function ingest(
  db: D1Database,
  site: Site,
  body: Payload,
  url: URL,
  ua: string,
  geo: Geo,
  now: number,
  bot: BotReason = null,
) {
  const path = normalizePath(url.pathname);
  const { t, vid, sid } = body;

  if (t === 'ping') {
    const ms = Math.max(0, Math.min(MAX_PING_MS, Math.round(Number(body.d) || 0)));
    const sd = body.sd === undefined || body.sd === null ? null : Number(body.sd);
    const scroll = sd === null || !Number.isFinite(sd) ? null : Math.max(0, Math.min(100, Math.round(sd)));
    await db.batch([
      db.prepare('UPDATE sessions SET duration = duration + ?, last_seen_at = ? WHERE site_id = ? AND id = ?').bind(ms, now, site.id, sid),
      // The same time, and the scroll depth, on the page it was spent on: the latest view of that path in this visit.
      db.prepare(PING_EVENT_SQL).bind(ms, scroll, site.id, sid, path),
    ]);
    return;
  }

  if (INTERACTIONS[t]) {
    const kind = typeof body.k === 'string' ? body.k : '';
    if (!INTERACTIONS[t].has(kind)) return;
    const name = clip(body.n, t === 'error' ? 200 : 120);
    if (!name) return;
    // Only the known fields, each clipped, so the JSON stays whole (cutting the string would break json_extract on it).
    const p = body.p && typeof body.p === 'object' ? body.p : {};
    const line = Number(p.l);
    const props = JSON.stringify({
      k: kind,
      s: clip(p.s, 100) ?? undefined,
      f: clip(p.f, 64) ?? undefined,
      src: clip(p.src, 200) ?? undefined,
      l: Number.isInteger(line) && line > 0 ? line : undefined,
    });
    // Interactions never open a visit on their own: without a pageview first they'd make blank sessions.
    await db.batch([
      db.prepare(`INSERT INTO events (site_id, session_id, visitor_id, ts, type, name, path, props)
                  SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM sessions WHERE site_id = ? AND id = ?)`)
        .bind(site.id, sid, vid, now, t, name, path, props, site.id, sid),
      db.prepare('UPDATE sessions SET last_seen_at = MAX(last_seen_at, ?) WHERE site_id = ? AND id = ?').bind(now, site.id, sid),
    ]);
    return;
  }

  if (t === 'identify') {
    const p = body.p ?? {};
    // Fill-only: the first value stored for each field wins and later identify() calls can't rewrite it.
    // This endpoint is public, and payments are matched to visitors by email, so identity must not be
    // overwritable (payments already fill these same columns the same way).
    await db.batch([
      db.prepare('INSERT OR IGNORE INTO visitors (site_id, id, first_seen) VALUES (?, ?, ?)').bind(site.id, vid, now),
      db
        .prepare(
          'UPDATE visitors SET user_id = COALESCE(user_id, ?), email = COALESCE(email, ?), name = COALESCE(name, ?) WHERE site_id = ? AND id = ?',
        )
        .bind(clip(p.user_id, 128), clip(p.email, 200)?.toLowerCase() ?? null, clip(p.name, 128), site.id, vid),
    ]);
    return;
  }

  const existing = await db
    .prepare('SELECT 1 FROM sessions WHERE site_id = ? AND id = ?')
    .bind(site.id, sid)
    .first();

  const stmts: D1PreparedStatement[] = [];
  if (!existing) {
    stmts.push(...newSession(db, site, body, url, path, ua, geo, now, bot));
  }

  if (t === 'pageview') {
    if (existing) {
      stmts.push(
        db
          .prepare('UPDATE sessions SET pageviews = pageviews + 1, exit_page = ?, last_seen_at = ? WHERE site_id = ? AND id = ?')
          .bind(path, now, site.id, sid),
      );
    }
    stmts.push(insertEvent(db, site.id, sid, vid, now, 'pageview', null, path, null));
    stmts.push(...claimPayment(db, site.id, vid, url, now));
    // Last, so it sees this session's first pageview.
    if (!existing) stmts.push(db.prepare(FLAG_BURST_SQL).bind(site.id, now));
  } else if (t === 'goal') {
    const name = clip(body.n, 64);
    if (!name) return;
    const props = body.p && typeof body.p === 'object' ? JSON.stringify(body.p).slice(0, 1000) : null;
    stmts.push(
      db
        .prepare('UPDATE sessions SET goals = goals + 1, actions = actions + ?, last_seen_at = ? WHERE site_id = ? AND id = ?')
        .bind(body.a === 1 ? 1 : 0, now, site.id, sid),
      insertEvent(db, site.id, sid, vid, now, 'goal', name, path, props),
    );
  } else if (t === 'outbound') {
    const target = clip(body.n, 500);
    if (!target) return;
    stmts.push(
      db.prepare('UPDATE sessions SET last_seen_at = ? WHERE site_id = ? AND id = ?').bind(now, site.id, sid),
      insertEvent(db, site.id, sid, vid, now, 'outbound', target, path, null),
    );
  }
  await db.batch(stmts);

  // A link to a Dodo checkout, or a buyer back on the return page, tells which site a product belongs to.
  const product = t === 'outbound' ? dodoProductOfLink(String(body.n ?? '')) : null;
  const paid = t === 'pageview' ? url.searchParams.get('payment_id') : null;
  if (product || (paid && /^pay_[\w-]{4,64}$/.test(paid))) await learnDodoProducts(db, site, product ? [product] : [], paid);
}

/** Match a checkout to the visitor who lands on the site's tracked success page. */
function claimPayment(db: D1Database, siteId: string, vid: string, url: URL, now: number): D1PreparedStatement[] {
  const q = url.searchParams;
  const legacyId = q.get('payment_id') ?? q.get('subscription_id') ?? q.get('session_id');
  const legacy = legacyId && /^(pay|sub)_[\w-]{4,64}$|^cs_(test|live)_\w{4,200}$/.test(legacyId);
  const razorpay = q.get('razorpay_payment_id');
  const razorpayId = razorpay && /^pay_\w{4,64}$/.test(razorpay) ? razorpayPaymentId(razorpay) : null;
  const paymentId = legacy ? legacyId : razorpayId ?? polarCheckoutId(q.get('checkout_id'));
  if (!paymentId) return [];
  const match = legacy
    ? '? IN (id, subscription_id, checkout_id)'
    : razorpayId
      ? "provider = 'razorpay' AND id = ?"
      : "provider = 'polar' AND checkout_id = ?";
  return [
    db
      .prepare('INSERT OR IGNORE INTO payment_claims (site_id, payment_id, visitor_id, ts) VALUES (?, ?, ?, ?)')
      .bind(siteId, paymentId, vid, now),
    // The webhook usually arrives first; link that payment now if nothing else already did.
    db
      .prepare(
        `UPDATE payments SET visitor_id = ?, matched_by = 'return_page',
           session_id = (${creditedSessionSql()})
         WHERE site_id = ? AND ${match} AND visitor_id IS NULL`,
      )
      .bind(vid, siteId, vid, now + 60_000, siteId, paymentId),
    db
      .prepare(
        `UPDATE visitors SET email = COALESCE(email, (SELECT email FROM payments WHERE site_id = ? AND ${match} LIMIT 1)),
           name = COALESCE(name, (SELECT name FROM payments WHERE site_id = ? AND ${match} LIMIT 1))
         WHERE site_id = ? AND id = ?`,
      )
      .bind(siteId, paymentId, siteId, paymentId, siteId, vid),
  ];
}

function insertEvent(
  db: D1Database,
  siteId: string,
  sid: string,
  vid: string,
  ts: number,
  type: string,
  name: string | null,
  path: string,
  props: string | null,
) {
  return db
    .prepare('INSERT INTO events (site_id, session_id, visitor_id, ts, type, name, path, props) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(siteId, sid, vid, ts, type, name, path, props);
}

function newSession(
  db: D1Database,
  site: Site,
  body: Payload,
  url: URL,
  path: string,
  ua: string,
  geo: Geo,
  now: number,
  bot: BotReason,
): D1PreparedStatement[] {
  let referrer: string | null = null;
  let referrerDomain: string | null = null;
  if (body.r) {
    try {
      const r = new URL(body.r);
      // Navigation between your own pages/subdomains is not a referral.
      if (/^https?:$/.test(r.protocol) && !belongsTo(r.hostname, site.domain)) {
        referrerDomain = stripWww(r.hostname);
        referrer = (r.hostname + normalizePath(r.pathname)).slice(0, 500);
      }
    } catch {
      // android-app://com.google.android.gm and friends
      const m = /^android-app:\/\/([\w.]+)/.exec(body.r);
      if (m) referrerDomain = m[1];
    }
  }
  const q = url.searchParams;
  const utm = {
    source: clip(q.get('utm_source'), 100),
    medium: clip(q.get('utm_medium'), 100),
    campaign: clip(q.get('utm_campaign'), 200),
    term: clip(q.get('utm_term'), 200),
    content: clip(q.get('utm_content'), 200),
  };
  const ref = clip(q.get('ref') ?? q.get('via'), 100);
  const { source, channel } = classify({ referrerDomain, utmSource: utm.source, utmMedium: utm.medium, ref });
  const { browser, os, device } = parseUA(ua, Number(body.sw) || undefined);
  const pageviews = body.t === 'pageview' ? 1 : 0;

  return [
    db.prepare('INSERT OR IGNORE INTO visitors (site_id, id, first_seen) VALUES (?, ?, ?)').bind(site.id, body.vid, now),
    db
      .prepare(
        `INSERT OR IGNORE INTO sessions (site_id, id, visitor_id, started_at, last_seen_at, pageviews, hostname, entry_page, exit_page,
          referrer, referrer_domain, source, channel, utm_source, utm_medium, utm_campaign, utm_term, utm_content, ref,
          country, region, city, browser, os, device, lat, lon, bot)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        site.id,
        body.sid,
        body.vid,
        now,
        now,
        stripWww(url.hostname),
        path,
        path,
        referrer,
        referrerDomain,
        source,
        channel,
        utm.source,
        utm.medium,
        utm.campaign,
        utm.term,
        utm.content,
        ref,
        geo.country,
        geo.region,
        geo.city,
        browser,
        os,
        device,
        geo.lat,
        geo.lon,
        bot,
      ),
    // Separate statement so concurrent first events (pageview + goal racing) never double count.
    ...(pageviews
      ? [db.prepare('UPDATE sessions SET pageviews = pageviews + 1 WHERE site_id = ? AND id = ?').bind(site.id, body.sid)]
      : []),
  ];
}
