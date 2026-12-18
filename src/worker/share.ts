import { Hono, type Context } from 'hono';
import type { AppEnv, Site } from './env';
import { botStats } from './bots';
import { convertForeignPayments } from './fx';
import { keyedHash, randomId } from './lib/crypto';
import { breakdown, funnel, makeCtx, overview, parseFilters, realtime } from './stats';

/**
 * Public, read-only dashboards: /share/<token> in the app, /api/share/<token>/* here.
 * Anyone with the link sees the aggregate stats (chart, breakdowns, goals, funnels, live map, bots), never who the
 * visitors and customers are: names and emails are stripped, and the per-visitor endpoints aren't exposed at all.
 */
export const shareRoutes = new Hono<AppEnv>();

const TOKEN = /^[a-z0-9]{16,64}$/;

export const newShareToken = () => randomId(16);

shareRoutes.use('/:token/*', async (c, next) => {
  const token = c.req.param('token');
  const site = TOKEN.test(token)
    ? await c.env.DB.prepare('SELECT * FROM sites WHERE share_token = ?').bind(token).first<Site>()
    : null;
  if (!site) return c.json({ error: 'This link is not shared, or sharing was turned off.' }, 404);
  // Hiding customers is fine; showing only them would show what one or two known buyers did.
  if (parseFilters(c.req.query('filters')).customer === 'paid') return c.json({ error: 'not shared' }, 404);
  c.set('site', site);
  await next();
});

/** The few site fields a public page needs: never the API key or webhook secrets. */
export const sharedSite = (s: Site) => ({
  id: s.id,
  name: s.name,
  domain: s.domain,
  timezone: s.timezone,
  currency: s.currency,
  created_at: s.created_at,
});

/**
 * Overview without the names and emails shown on the chart's customer avatars. Avatar ids become positions, so they
 * can't be matched with the live map or another request.
 */
export function anonymizeOverview<T extends { series: { customers: { id: string; name: string | null; visitor: string | null }[] }[] }>(o: T): T {
  return {
    ...o,
    series: o.series.map((p, i) => ({ ...p, customers: p.customers.map((x, j) => ({ ...x, id: `c${i}-${j}`, name: null, visitor: null })) })),
  };
}

/** About 10 km: enough for the map, not enough to place a home or office. */
const coarse = (n: unknown) => (typeof n === 'number' ? Math.round(n * 10) / 10 : n);

/**
 * Live map for a public link: no names or emails, no real visitor or session ids (a per-link pseudonym keeps
 * markers stable between polls), no one's lifetime spend, and coarse locations. Payment amounts in the feed stay,
 * as the chart already shows revenue, but can't be tied to a visitor.
 */
export async function anonymizeRealtime<T extends { visitors: Record<string, unknown>[]; feed: Record<string, unknown>[] }>(r: T, salt: string): Promise<T> {
  const ids = new Map<string, string>();
  const pseudo = async (v: unknown) => {
    if (typeof v !== 'string') return null;
    if (!ids.has(v)) ids.set(v, 'x' + (await keyedHash(salt, v)).slice(0, 16));
    return ids.get(v)!;
  };
  const visitors = await Promise.all(
    r.visitors.map(async (v) => ({ ...v, visitor_id: await pseudo(v.visitor_id), session_id: null, spent: 0, name: null, email: null, lat: coarse(v.lat), lon: coarse(v.lon) })),
  );
  const feed = await Promise.all(r.feed.map(async (f) => ({ ...f, visitor_id: await pseudo(f.visitor_id), name: null, lat: coarse(f.lat), lon: coarse(f.lon) })));
  return { ...r, visitors, feed };
}

const site = (c: Context<AppEnv>) => c.get('site');

shareRoutes.get('/:token/site', (c) => c.json(sharedSite(site(c))));

shareRoutes.get('/:token/overview', async (c) => {
  await convertForeignPayments(c.env.DB, site(c)).catch(() => 0);
  const s = site(c);
  const [o, pay] = await Promise.all([
    overview(makeCtx(c), { compare: c.req.query('compare') === '1' }),
    c.env.DB.prepare('SELECT 1 AS x FROM payments WHERE site_id = ? LIMIT 1').bind(s.id).first(),
  ]);
  // Whether revenue means anything here, without saying which provider (the page gets no secrets).
  const hasPayments = !!(s.dodo_webhook_secret || s.stripe_webhook_secret || s.polar_webhook_secret || s.razorpay_webhook_secret || pay);
  return c.json({ ...anonymizeOverview(o), hasPayments });
});

/** Interaction lists stay with the owner: element labels, form names and error messages can carry page content. */
const PRIVATE_DIMS = new Set(['click', 'form', 'error']);

shareRoutes.get('/:token/breakdown', async (c) => {
  const dim = c.req.query('dim') ?? 'source';
  if (PRIVATE_DIMS.has(dim)) return c.json({ error: 'not shared' }, 404);
  try {
    return c.json(await breakdown(makeCtx(c), dim, Number(c.req.query('limit')) || 100));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 400);
  }
});

shareRoutes.get('/:token/realtime', async (c) =>
  c.json(await anonymizeRealtime(await realtime(c.env.DB, site(c)), `${c.env.SESSION_SECRET ?? ''}\nshare-live\n${site(c).id}`)),
);

shareRoutes.get('/:token/bots', botStats);

shareRoutes.get('/:token/funnels', async (c) => {
  const res = await c.env.DB.prepare('SELECT id, name, steps FROM funnels WHERE site_id = ? ORDER BY created_at').bind(site(c).id).all();
  return c.json(res.results.map((f: any) => ({ ...f, steps: JSON.parse(f.steps) })));
});

shareRoutes.get('/:token/funnels/:fid/stats', async (c) => {
  const f = await c.env.DB.prepare('SELECT steps FROM funnels WHERE id = ? AND site_id = ?')
    .bind(c.req.param('fid'), site(c).id)
    .first<{ steps: string }>();
  if (!f) return c.json({ error: 'funnel not found' }, 404);
  return c.json(await funnel(makeCtx(c), JSON.parse(f.steps)));
});

shareRoutes.all('*', (c) => c.json({ error: 'not found' }, 404));
