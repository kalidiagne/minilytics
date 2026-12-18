import { describe, expect, it } from 'vitest';
import { ingest, type Geo } from '../src/worker/collect';
import type { Site } from '../src/worker/env';
import { csvStream, exportPager } from '../src/worker/export';
import { shareRoutes } from '../src/worker/share';
import { ctxFor, funnel, overview, parseFilters, visitors } from '../src/worker/stats';
import { parseCsv, readAll, sqliteD1 } from './helpers/d1';

// The customer filter (hide or keep only paying customers' visits, across all their devices) and the visit source
// columns of the events export, run against SQLite with every migration applied (see helpers/d1.ts).

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36';
const GEO: Geo = { country: 'FR', region: null, city: 'Paris', lat: null, lon: null };
const DAY = 86_400_000;
const T0 = Date.now() - 10 * DAY;

function setup() {
  const { db, raw } = sqliteD1();
  const site: Site = { id: 'site1', name: 'S', domain: 'example.com', timezone: 'UTC', currency: 'USD', api_key: 'k', dodo_webhook_secret: null, created_at: T0 - DAY };
  raw
    .prepare('INSERT INTO sites (id, name, domain, timezone, currency, api_key, created_at, share_token) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(site.id, site.name, site.domain, 'UTC', 'USD', 'k', site.created_at, 'sharetoken0000000001');
  const send = (vid: string, sid: string, at: number, t: string, path: string, extra: Record<string, unknown> = {}) =>
    ingest(db, site, { w: site.id, t, u: `https://example.com${path}`, vid, sid, r: extra.r as string, ...extra } as any, new URL(`https://example.com${path}`), UA, GEO, at);
  /** A visit: one pageview per path, with some engaged time so it never looks like a bot. */
  const visit = async (vid: string, sid: string, at: number, paths: string[], goal?: string) => {
    for (const [i, p] of paths.entries()) {
      await send(vid, sid, at + i * 1000, 'pageview', p);
      await send(vid, sid, at + i * 1000 + 500, 'ping', p, { d: 5000 });
    }
    if (goal) await send(vid, sid, at + paths.length * 1000, 'goal', paths[paths.length - 1], { n: goal });
  };
  const pay = raw.prepare(
    `INSERT INTO payments (id, site_id, provider, ts, amount, kind, currency, visitor_id, session_id, customer_id, email, renewal)
     VALUES (?, 'site1', 'stripe', ?, ?, ?, 'USD', ?, ?, ?, ?, ?)`,
  );
  const ctx = (filters?: Record<string, string>) => ctxFor(db, site, { period: 'all', filters: filters && JSON.stringify(filters) });
  return { db, raw, site, send, visit, pay, ctx };
}

/**
 * One founding customer on four devices, a later buyer, and two people who never paid:
 *  vA  device 1: visits, pays (Stripe customer cus_1), comes back.
 *  vB  device 2: same Stripe customer, pays again from here later. Every vB visit is after cus_1's first payment.
 *  vC  device 3: identify()'d with the email cus_1 paid with.
 *  vD  device 4: identify()'d with vA's user id.
 *  vL  a new buyer this period: one visit, then pays during it.
 *  vN, vE  never paid (vE identify()'d with an unrelated email).
 */
async function world() {
  const w = setup();
  const { send, visit, pay } = w;
  await send('vA', 'a1', T0 - 1, 'identify', '/', { p: { user_id: 'u1' } });
  await visit('vA', 'a1', T0, ['/', '/pricing'], 'checkout');
  pay.run('p1', T0 + 600_000, 3000, 'payment', 'vA', 'a1', 'cus_1', 'buyer@x.com', 0);
  await visit('vA', 'a2', T0 + DAY, ['/play']);
  await visit('vB', 'b1', T0 + 2 * DAY, ['/play']);
  pay.run('p2', T0 + 3 * DAY, 1000, 'payment', 'vB', 'b1', 'cus_1', 'buyer@x.com', 1);
  await visit('vB', 'b2', T0 + 4 * DAY, ['/play']);
  await send('vC', 'c1', T0 + 5 * DAY - 1, 'identify', '/', { p: { email: 'Buyer@X.com' } });
  await visit('vC', 'c1', T0 + 5 * DAY, ['/play']);
  await send('vD', 'd1', T0 + 5 * DAY - 1, 'identify', '/', { p: { user_id: 'u1' } });
  await visit('vD', 'd1', T0 + 5 * DAY + 3_600_000, ['/play']);
  await visit('vN', 'n1', T0 + 3_600_000, ['/'], 'signup');
  await send('vE', 'e1', T0 + 6 * DAY - 1, 'identify', '/', { p: { email: 'other@x.com', user_id: 'u2' } });
  await visit('vE', 'e1', T0 + 6 * DAY, ['/']);
  await visit('vL', 'l1', T0 + 7 * DAY, ['/pricing'], 'checkout');
  pay.run('p3', T0 + 7 * DAY + 300_000, 5000, 'payment', 'vL', 'l1', 'cus_2', 'late@x.com', 0);
  // A refund alone never makes someone a customer.
  pay.run('r1', T0 + 8 * DAY, -500, 'refund', 'vE', 'e1', null, null, 0);
  return w;
}

const ids = async (w: Awaited<ReturnType<typeof world>>, filters?: Record<string, string>) =>
  (await visitors(w.ctx(filters))).map((r: any) => r.visitor_id).sort();

describe('customer filter', () => {
  it('parses only none and paid', () => {
    expect(parseFilters('{"customer":"none"}')).toEqual({ customer: 'none' });
    expect(parseFilters('{"customer":"paid","country":"FR"}')).toEqual({ customer: 'paid', country: 'FR' });
    expect(parseFilters('{"customer":"yes"}')).toEqual({});
    expect(parseFilters('{"customer":1}')).toEqual({});
  });

  it("splits visits at each customer's first payment, across every device tied to them", async () => {
    const w = await world();
    expect(await ids(w)).toEqual(['vA', 'vB', 'vC', 'vD', 'vE', 'vL', 'vN']);
    // vA's visit before paying stays with the prospects; so does vL's whole visit, payment included.
    expect(await ids(w, { customer: 'none' })).toEqual(['vA', 'vE', 'vL', 'vN']);
    // Same Stripe customer (vB), same email via identify() (vC), same user id as the payer (vD).
    expect(await ids(w, { customer: 'paid' })).toEqual(['vA', 'vB', 'vC', 'vD']);
    // Combines with the other filters.
    expect(await ids(w, { customer: 'none', page: '/pricing' })).toEqual(['vA', 'vL']);
  });

  it('keeps purchases made in the period with the new visitors, repeat purchases with the customers', async () => {
    const w = await world();
    const all = (await overview(w.ctx())).current;
    const none = (await overview(w.ctx({ customer: 'none' }))).current;
    const paid = (await overview(w.ctx({ customer: 'paid' }))).current;
    expect([all.sessions, none.sessions, paid.sessions]).toEqual([9, 4, 5]);
    expect(none.sessions + paid.sessions).toBe(all.sessions);
    // p1 and p3 were paid during a visit that started before paying; the refund is credited to vE's visit.
    expect([none.revenue, none.customers]).toEqual([3000 + 5000 - 500, 2]);
    expect([paid.revenue, paid.customers]).toEqual([1000, 0]);
  });

  it('makes funnels readable without the regular customer', async () => {
    const w = await world();
    const steps = [{ type: 'page' as const, value: '/play' }];
    expect((await funnel(w.ctx(), steps))[0].visitors).toBe(4);
    expect((await funnel(w.ctx({ customer: 'none' }), steps))[0].visitors).toBe(0);
    const checkout = [{ type: 'page' as const, value: '/pricing' }, { type: 'goal' as const, value: 'checkout' }];
    expect((await funnel(w.ctx({ customer: 'none' }), checkout)).map((s) => s.visitors)).toEqual([2, 2]);
  });

  it('applies to the CSV export', async () => {
    const w = await world();
    const rows = parseCsv(await readAll(csvStream(exportPager(w.ctx({ customer: 'paid' }), { kind: 'sessions' })))).slice(1);
    expect(rows.map((r) => r[0]).sort()).toEqual(['a2', 'b1', 'b2', 'c1', 'd1']);
  });

  it('is not offered on public links as "only customers"', async () => {
    const w = await world();
    const get = (f: Record<string, string>) =>
      shareRoutes.request(`/sharetoken0000000001/site?filters=${encodeURIComponent(JSON.stringify(f))}`, undefined, { DB: w.db } as any);
    expect((await get({ customer: 'paid' })).status).toBe(404);
    expect((await get({ customer: 'none' })).status).toBe(200);
  });
});

describe('events export', () => {
  it("appends each event's visit source after the original columns", async () => {
    const { send, raw, ctx } = setup();
    const q = '?utm_source=newsletter&utm_medium=email&utm_campaign=dec&ref=kal';
    await send('v1', 's1', T0, 'pageview', `/${q}`, { r: 'https://news.ycombinator.com/item?id=1' });
    await send('v1', 's1', T0 + 10, 'ping', '/', { d: 4000 });
    await send('v1', 's1', T0 + 20, 'goal', '/', { n: 'signup' });
    const [head, ...rows] = parseCsv(await readAll(csvStream(exportPager(ctx(), { kind: 'events' }))));
    expect(head).toEqual([
      'time', 'session_id', 'visitor_id', 'type', 'name', 'path', 'engaged_s', 'scroll_pct', 'props',
      'channel', 'source', 'referrer', 'utm_source', 'utm_medium', 'utm_campaign', 'country', 'device', 'ref',
    ]);
    const s = raw.prepare('SELECT channel, source, referrer, utm_source, utm_medium, utm_campaign, country, device, ref FROM sessions').get() as any;
    expect(s).toMatchObject({ referrer: 'news.ycombinator.com/item', utm_source: 'newsletter', utm_medium: 'email', utm_campaign: 'dec', country: 'FR', ref: 'kal' });
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.slice(9)).toEqual([s.channel, s.source, s.referrer, s.utm_source, s.utm_medium, s.utm_campaign, s.country, s.device, s.ref]);
    }
    expect(rows.map((r) => [r[3], r[4]])).toEqual([['pageview', ''], ['goal', 'signup']]);
  });
});
