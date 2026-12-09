import { Hono, type Context, type Next } from 'hono';
import { cors } from 'hono/cors';
import { bodyLimit } from 'hono/body-limit';
import { handleEvent } from './collect';
import { forgetSite, type AppEnv, type Env, type Site } from './env';
import {
  clearSession,
  crossSiteRequest,
  currentUser,
  googleCallback,
  googleStart,
  isHosted,
  passwordLogin,
  requireUser,
  siteAccessSql,
} from './auth';
import { billingWebhook, checkout, planInfo } from './billing';
import { randomId } from './lib/crypto';
import { handleDodoWebhook, handleGoalApi, handlePaymentApi, handleStripeWebhook, learnDodoProducts, rematchPayments } from './payments';
import { rememberOwnerDevice } from './owner';
import { mcpOther, mcpPost } from './mcp';
import { authorizePage, authorizeSubmit, authServerMetadata, protectedResourceMetadata, registerClient, revoke, token } from './oauth';
import { createPersonalToken, listTokens, revokeGrant } from './tokens';
import { convertForeignPayments } from './fx';
import { handleClearDatafastImport, handleImportBatch } from './importer';
import { breakdown, customers, flows, funnel, makeCtx, notBot, overview, realtime, sparklines, visitorProfile, visitors, type FunnelStep } from './stats';
import { csvStream, EXPORT_KINDS, exportPager } from './export';

import { collectBot, botStats, pruneBotRequests } from './bots';

const app = new Hono<AppEnv>();

// Basic hardening for everything the Worker answers (API and app pages). Static files get the same
// headers from public/_headers. The tracking script and endpoint stay embeddable on customers' sites.
app.use('*', async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  // Browsers only ever reach the dashboard over HTTPS after the first visit (no downgrade to plain HTTP).
  c.header('Strict-Transport-Security', 'max-age=31536000');
  if (c.req.path.startsWith('/api/') || c.req.path === '/mcp' || c.req.path.startsWith('/oauth/')) {
    // Stats, settings and secrets must never sit in a shared or browser cache.
    if (c.req.path !== '/api/event' && !c.res.headers.has('Cache-Control')) c.header('Cache-Control', 'no-store');
  } else {
    // The dashboard can't be framed by another site (clickjacking), can't be scripted by a page that opened it,
    // and has no use for the camera, microphone or location.
    c.header('X-Frame-Options', 'DENY');
    c.header('Content-Security-Policy', "frame-ancestors 'none'; object-src 'none'; base-uri 'self'");
    c.header('Cross-Origin-Opener-Policy', 'same-origin');
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  }
});

// Endpoints that other sites and servers call on purpose. Everything else under /api is the dashboard's own,
// and a signed-in browser must not be made to call it from another page (cross-site request forgery).
const PUBLIC_API = /^\/api\/(event$|webhooks\/|v1\/|billing\/webhook$)/;
app.use('/api/*', async (c, next) => {
  if (!PUBLIC_API.test(c.req.path) && crossSiteRequest(c.req.method, c.req.url, c.req.raw.headers)) {
    return c.json({ error: 'cross-site request blocked' }, 403);
  }
  await next();
});

// ---------- public: tracking, webhooks, server-side API

app.use('/api/event', cors({ origin: '*', allowMethods: ['POST', 'OPTIONS'], maxAge: 86400 }));
app.post('/api/event', handleEvent);
app.post('/api/webhooks/dodo/:siteId', handleDodoWebhook);
app.post('/api/webhooks/stripe/:siteId', handleStripeWebhook);
app.post('/api/v1/payments', handlePaymentApi);
app.post('/api/v1/goals', handleGoalApi);
app.post('/api/v1/bots', bodyLimit({ maxSize: 4096, onError: c => c.json({ error: 'Payload too large' }, 413) }), collectBot);

// ---------- AI assistants: MCP server + the OAuth flow that hands out its tokens
// Bearer tokens only (no cookies), so any origin may call these: browser-based MCP clients need CORS.

const aiCors = cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Authorization', 'Content-Type', 'Mcp-Protocol-Version', 'Mcp-Session-Id', 'Last-Event-ID'],
  exposeHeaders: ['WWW-Authenticate', 'Mcp-Session-Id', 'Mcp-Protocol-Version'],
  maxAge: 86400,
});
app.use('/mcp', aiCors);
app.use('/.well-known/*', aiCors);
for (const p of ['/oauth/token', '/oauth/register', '/oauth/revoke']) app.use(p, aiCors);

app.post('/mcp', mcpPost);
app.on(['GET', 'DELETE', 'PUT', 'PATCH'], '/mcp', mcpOther);
// Some clients append the resource path to the well-known URLs (RFC 9728 / RFC 8414 path forms).
app.get('/.well-known/oauth-protected-resource', protectedResourceMetadata);
app.get('/.well-known/oauth-protected-resource/mcp', protectedResourceMetadata);
app.get('/.well-known/oauth-authorization-server', authServerMetadata);
app.get('/.well-known/oauth-authorization-server/mcp', authServerMetadata);
app.get('/.well-known/openid-configuration', authServerMetadata);
app.post('/oauth/register', registerClient);
app.get('/oauth/authorize', authorizePage);
app.post('/oauth/authorize', authorizeSubmit);
app.post('/oauth/token', token);
app.post('/oauth/revoke', revoke);

// Personal tokens and connected apps, managed from the dashboard.
app.use('/api/tokens', requireUser);
app.use('/api/tokens/*', requireUser);
app.get('/api/tokens', listTokens);
app.post('/api/tokens', createPersonalToken);
app.delete('/api/tokens/:id', revokeGrant);

// ---------- login

// Brute-force limits, secret-strength checks and the trusted-device cookie live in auth.ts.
app.post('/api/auth/login', passwordLogin);

app.get('/api/auth/google', googleStart);
app.get('/api/auth/google/callback', googleCallback);

app.post('/api/auth/logout', (c) => {
  clearSession(c);
  return c.json({ ok: true });
});

app.get('/api/auth/me', async (c) => {
  const user = await currentUser(c);
  if (user) c.executionCtx.waitUntil(rememberOwnerDevice(c, user).catch(() => {}));
  return c.json({ loggedIn: !!user, hosted: isHosted(c.env), user });
});

// ---------- billing (hosted mode)

app.get('/api/public/plan', async (c) => c.json(await planInfo(c.env)));
app.post('/api/billing/webhook', billingWebhook);
app.get('/api/billing/checkout', requireUser, checkout);

// ---------- dashboard API (login required)

app.use('/api/sites', requireUser);
app.use('/api/sites/*', requireUser);

const loadSite = async (c: Context<AppEnv>, next: Next) => {
  const access = siteAccessSql(c.env, c.get('user'));
  const site = await c.env.DB.prepare(`SELECT s.* FROM sites s WHERE s.id = ? AND ${access.sql}`)
    .bind(c.req.param('id'), ...access.params)
    .first<Site>();
  if (!site) return c.json({ error: 'site not found' }, 404);
  c.set('site', site);
  await next();
};
app.use('/api/sites/:id', loadSite);
app.use('/api/sites/:id/*', loadSite);

function cleanDomain(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/[/?#].*$/, '');
}

function validTimezone(tz: string) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const mask = (secret: string | null | undefined) => (secret ? '••••••••' : null);
const publicSite = (s: Site) => ({ ...s, dodo_webhook_secret: mask(s.dodo_webhook_secret), stripe_webhook_secret: mask(s.stripe_webhook_secret) });

app.get('/api/sites', async (c) => {
  const now = Date.now();
  const access = siteAccessSql(c.env, c.get('user'));
  const [sites, stats] = await c.env.DB.batch([
    c.env.DB.prepare(`SELECT s.* FROM sites s WHERE ${access.sql} ORDER BY s.created_at`).bind(...access.params),
    c.env.DB.prepare(
      `SELECT site_id, COUNT(DISTINCT visitor_id) AS visitors,
              COUNT(DISTINCT CASE WHEN last_seen_at > ? THEN visitor_id END) AS online
       FROM sessions s WHERE started_at > ? AND ${notBot()} GROUP BY site_id`,
    ).bind(now - 5 * 60_000, now - 86_400_000),
  ]);
  const by = new Map((stats.results as any[]).map((r) => [r.site_id, r]));
  return c.json(
    (sites.results as unknown as Site[]).map((s) => ({
      ...publicSite(s),
      visitors24h: by.get(s.id)?.visitors ?? 0,
      online: by.get(s.id)?.online ?? 0,
    })),
  );
});

// Every site's totals and sparkline for the all-websites view.
app.use('/api/sites-overview', requireUser);
app.get('/api/sites-overview', async (c) => {
  const access = siteAccessSql(c.env, c.get('user'));
  const rows = await c.env.DB.prepare(`SELECT s.id FROM sites s WHERE ${access.sql}`).bind(...access.params).all<{ id: string }>();
  return c.json(await sparklines(c.env.DB, rows.results.map((r) => r.id), c.req.query('period') ?? '30d'));
});

app.post('/api/sites', async (c) => {
  const user = c.get('user');
  if (isHosted(c.env) && !user.paid) return c.json({ error: 'Choose a plan to add websites.' }, 402);
  const b = await c.req.json<Partial<Site>>().catch(() => ({}) as Partial<Site>);
  const domain = cleanDomain(b.domain ?? '');
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return c.json({ error: 'Enter a domain like example.com' }, 400);
  if (b.timezone && !validTimezone(b.timezone)) return c.json({ error: 'Unknown timezone' }, 400);
  const tz = b.timezone || 'UTC';
  const site: Site = {
    id: randomId(8),
    name: (b.name || domain).slice(0, 100),
    domain,
    timezone: tz,
    currency: (b.currency || 'USD').toUpperCase().slice(0, 3),
    api_key: 'ml_' + randomId(16),
    dodo_webhook_secret: null,
    created_at: Date.now(),
  };
  await c.env.DB.prepare(
    'INSERT INTO sites (id, name, domain, timezone, currency, api_key, dodo_webhook_secret, created_at, owner_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(site.id, site.name, site.domain, site.timezone, site.currency, site.api_key, null, site.created_at, isHosted(c.env) ? user.id : null)
    .run();
  return c.json(publicSite(site));
});

app.get('/api/sites/:id', (c) => c.json(publicSite(c.get('site'))));

app.patch('/api/sites/:id', async (c) => {
  const site = c.get('site');
  const b = await c.req.json<Partial<Site>>().catch(() => ({}) as Partial<Site>);
  const next = { ...site };
  if (typeof b.name === 'string' && b.name.trim()) next.name = b.name.trim().slice(0, 100);
  if (typeof b.domain === 'string') {
    const d = cleanDomain(b.domain);
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) return c.json({ error: 'Enter a domain like example.com' }, 400);
    next.domain = d;
  }
  if (typeof b.timezone === 'string') {
    if (!validTimezone(b.timezone)) return c.json({ error: 'Unknown timezone' }, 400);
    next.timezone = b.timezone;
  }
  if (typeof b.currency === 'string' && /^[A-Za-z]{3}$/.test(b.currency)) next.currency = b.currency.toUpperCase();
  if (typeof b.dodo_webhook_secret === 'string' && !b.dodo_webhook_secret.includes('•')) {
    next.dodo_webhook_secret = b.dodo_webhook_secret.trim() || null;
  }
  if (typeof b.stripe_webhook_secret === 'string' && !b.stripe_webhook_secret.includes('•')) {
    next.stripe_webhook_secret = b.stripe_webhook_secret.trim() || null;
  }
  if (typeof b.dodo_product_ids === 'string') {
    const ids = b.dodo_product_ids.split(/[\s,]+/).filter((x) => /^pdt_[\w-]+$/.test(x));
    next.dodo_product_ids = ids.join(',') || null;
  }
  await c.env.DB.prepare(
    'UPDATE sites SET name = ?, domain = ?, timezone = ?, currency = ?, dodo_webhook_secret = ?, dodo_product_ids = ?, stripe_webhook_secret = ? WHERE id = ?',
  )
    .bind(
      next.name,
      next.domain,
      next.timezone,
      next.currency,
      next.dodo_webhook_secret,
      next.dodo_product_ids ?? null,
      next.stripe_webhook_secret ?? null,
      site.id,
    )
    .run();
  forgetSite(site.id);
  // Revenue is stored in the site's currency, so a new currency converts what's already there.
  if (next.currency !== site.currency) c.executionCtx.waitUntil(convertForeignPayments(c.env.DB, next).catch(() => 0));
  return c.json(publicSite(next));
});

app.post('/api/sites/:id/rotate-key', async (c) => {
  const key = 'ml_' + randomId(16);
  await c.env.DB.prepare('UPDATE sites SET api_key = ? WHERE id = ?').bind(key, c.get('site').id).run();
  // Otherwise the cached site keeps serving the old key (and a later settings save shows it again).
  forgetSite(c.get('site').id);
  return c.json({ api_key: key });
});

app.delete('/api/sites/:id', async (c) => {
  const id = c.get('site').id;
  await c.env.DB.batch(
    // Everything stored for the site, including crawler requests and payment routing records.
    ['events', 'sessions', 'visitors', 'payments', 'funnels', 'payment_claims', 'pending_payments', 'dodo_products', 'bot_requests', 'bot_slots', 'bot_page_slots'].map((t) =>
      c.env.DB.prepare(`DELETE FROM ${t} WHERE site_id = ?`).bind(id),
    ).concat(c.env.DB.prepare('DELETE FROM sites WHERE id = ?').bind(id)),
  );
  forgetSite(id);
  return c.json({ ok: true });
});

app.get('/api/sites/:id/bots', botStats);

// What the site has set up, for the Setup checklist in settings. Each check is one indexed lookup.
app.get('/api/sites/:id/setup', async (c) => {
  const site = c.get('site');
  const db = c.env.DB;
  const [first, goal, pay, crawl] = await db.batch([
    db.prepare('SELECT started_at AS t FROM sessions WHERE site_id = ? ORDER BY started_at LIMIT 1').bind(site.id),
    db.prepare(`SELECT name, ts AS t FROM events WHERE site_id = ? AND type = 'goal' ORDER BY ts DESC LIMIT 1`).bind(site.id),
    db.prepare('SELECT 1 AS x FROM payments WHERE site_id = ? LIMIT 1').bind(site.id),
    db.prepare('SELECT ts AS t FROM bot_requests WHERE site_id = ? ORDER BY ts DESC LIMIT 1').bind(site.id),
  ]);
  const g = goal.results[0] as { name: string; t: number } | undefined;
  return c.json({
    firstVisit: (first.results[0] as { t: number } | undefined)?.t ?? null,
    lastGoal: g ? { name: g.name, at: g.t } : null,
    payments: !!(site.dodo_webhook_secret || site.stripe_webhook_secret || pay.results.length),
    crawlers: (crawl.results[0] as { t: number } | undefined)?.t ?? null,
  });
});

// Import historical data (DataFast / Plausible)
app.post('/api/sites/:id/import/datafast', handleImportBatch);
app.delete('/api/sites/:id/import/datafast', handleClearDatafastImport);

// ---------- stats

app.get('/api/sites/:id/overview', async (c) => {
  // Payments recorded before conversion existed, or while exchange rates were unreachable.
  await convertForeignPayments(c.env.DB, c.get('site')).catch(() => 0);
  // Sites sending payments through the API have no webhook secret, so tell the dashboard they're set up.
  const [data, any] = await Promise.all([
    overview(makeCtx(c)),
    c.env.DB.prepare('SELECT 1 FROM payments WHERE site_id = ? LIMIT 1').bind(c.get('site').id).first(),
  ]);
  return c.json({ ...data, hasPayments: !!any });
});

app.get('/api/sites/:id/breakdown', async (c) => {
  try {
    return c.json(await breakdown(makeCtx(c), c.req.query('dim') ?? 'source', Number(c.req.query('limit')) || 100));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

// Dodo payments that couldn't be placed on a site yet, grouped by product.
app.get('/api/sites/:id/pending-payments', async (c) => {
  const r = await c.env.DB.prepare(
    `SELECT product_id, COUNT(*) AS count, SUM(json_extract(payload, '$.amount')) AS amount, MAX(json_extract(payload, '$.currency')) AS currency
     FROM pending_payments WHERE site_id = ? GROUP BY product_id ORDER BY MAX(ts) DESC`,
  )
    .bind(c.get('site').id)
    .all();
  return c.json(r.results);
});
app.post('/api/sites/:id/pending-payments', async (c) => {
  const b = await c.req.json<{ product_id?: string }>().catch(() => ({}) as { product_id?: string });
  if (!b.product_id || !/^pdt_[\w-]+$/.test(b.product_id)) return c.json({ error: 'product_id is required' }, 400);
  await learnDodoProducts(c.env.DB, c.get('site'), [b.product_id]);
  return c.json({ ok: true });
});
app.post('/api/sites/:id/rematch', async (c) => c.json(await rematchPayments(c.env.DB, c.get('site'))));
app.get('/api/sites/:id/realtime', async (c) => c.json(await realtime(c.env.DB, c.get('site'))));
app.get('/api/sites/:id/customers', async (c) => c.json(await customers(makeCtx(c))));
app.get('/api/sites/:id/visitors', async (c) =>
  c.json(await visitors(makeCtx(c), c.req.query('sort'), c.req.query('dir'), Number(c.req.query('limit')) || 200)),
);
app.get('/api/sites/:id/flows', async (c) =>
  c.json(await flows(makeCtx(c), Number(c.req.query('depth')) || 3, c.req.query('entry') || undefined, Number(c.req.query('limit')) || 50)),
);

// CSV downloads of what the dashboard shows (same period and filters), streamed page by page.
app.get('/api/sites/:id/export', async (c) => {
  const kind = c.req.query('kind') ?? '';
  if (!(EXPORT_KINDS as readonly string[]).includes(kind)) return c.json({ error: `kind must be one of ${EXPORT_KINDS.join(', ')}` }, 400);
  const ctx = makeCtx(c);
  const dim = c.req.query('dim') || undefined;
  let pager;
  try {
    pager = exportPager(ctx, { kind, dim, depth: Number(c.req.query('depth')) || undefined, entry: c.req.query('entry') || undefined });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
  const site = c.get('site');
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const name = `${site.domain}-${kind}${kind === 'breakdown' && dim ? '-' + dim : ''}-${day(ctx.range.from)}_${day(ctx.range.to - 1)}.csv`.replace(/[^\w.-]+/g, '_');
  return new Response(csvStream(pager), {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${name}"`,
      'Cache-Control': 'no-store',
    },
  });
});
app.get('/api/sites/:id/visitors/:vid', async (c) =>
  c.json(await visitorProfile(c.env.DB, c.get('site'), c.req.param('vid'))),
);

app.get('/api/sites/:id/funnels', async (c) => {
  const res = await c.env.DB.prepare('SELECT * FROM funnels WHERE site_id = ? ORDER BY created_at').bind(c.get('site').id).all();
  return c.json(res.results.map((f: any) => ({ ...f, steps: JSON.parse(f.steps) })));
});

app.post('/api/sites/:id/funnels', async (c) => {
  const b = await c.req.json<{ name?: string; steps?: FunnelStep[] }>().catch(() => ({}) as { name?: string; steps?: FunnelStep[] });
  const steps = (b.steps ?? [])
    .filter((s) => (s.type === 'page' || s.type === 'goal') && typeof s.value === 'string' && s.value.trim())
    .slice(0, 10)
    .map((s) => ({ type: s.type, value: s.value.trim().slice(0, 200) }));
  if (!b.name?.trim() || steps.length < 2) return c.json({ error: 'A funnel needs a name and at least 2 steps' }, 400);
  const id = randomId(8);
  await c.env.DB.prepare('INSERT INTO funnels (id, site_id, name, steps, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(id, c.get('site').id, b.name.trim().slice(0, 100), JSON.stringify(steps), Date.now())
    .run();
  return c.json({ id, name: b.name.trim(), steps });
});

app.delete('/api/sites/:id/funnels/:fid', async (c) => {
  await c.env.DB.prepare('DELETE FROM funnels WHERE id = ? AND site_id = ?').bind(c.req.param('fid'), c.get('site').id).run();
  return c.json({ ok: true });
});

app.get('/api/sites/:id/funnels/:fid/stats', async (c) => {
  const f = await c.env.DB.prepare('SELECT * FROM funnels WHERE id = ? AND site_id = ?')
    .bind(c.req.param('fid'), c.get('site').id)
    .first<{ steps: string }>();
  if (!f) return c.json({ error: 'funnel not found' }, 404);
  return c.json(await funnel(makeCtx(c), JSON.parse(f.steps)));
});

app.all('/api/*', (c) => c.json({ error: 'not found' }, 404));

// Static files are served before the Worker runs. What reaches here is a client-side route, or a page that doesn't exist.
const PUBLIC_PAGES = /^\/(terms|privacy|refund)\/?$/;
const APP_PAGES = /^\/(billing(\/.*)?|site\/[\w-]+(\/settings)?\/?)$/;

app.all('*', async (c) => {
  const path = new URL(c.req.url).pathname;
  const index = await c.env.ASSETS.fetch(new URL('/', c.req.url));
  const headers = new Headers(index.headers);
  // Signed-in pages are private and unknown paths shouldn't rank: keep both out of search results.
  if (!PUBLIC_PAGES.test(path)) headers.set('X-Robots-Tag', 'noindex');
  const status = PUBLIC_PAGES.test(path) || APP_PAGES.test(path) ? 200 : 404;
  return new Response(index.body, { status, headers });
});

export { app };

export default {
  fetch: app.fetch,
  // Daily cron (wrangler.jsonc triggers): drop raw crawler requests past the retention window.
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      pruneBotRequests(env.DB).then((n) => console.log(`bot_requests retention: deleted ${n} rows`)),
    );
  },
} satisfies ExportedHandler<Env>;

