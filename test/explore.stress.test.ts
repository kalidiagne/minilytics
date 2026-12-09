import { describe, expect, it } from 'vitest';
import { ingest, PING_EVENT_SQL, type Geo } from '../src/worker/collect';
import type { Site } from '../src/worker/env';
import { csvStream, exportPager, MAX_EXPORT_ROWS } from '../src/worker/export';
import { breakdown, ctxFor, flows, visitors } from '../src/worker/stats';
import { sqliteD1 } from './helpers/d1';

// Load test for sorting, exports, time-spent buckets, engagement, interactions and paths on a busy site.
// Off by default (it takes a while): STRESS=1 npx vitest run test/explore.stress.test.ts
// SESSIONS=200000 for a bigger run.

const N = Number(process.env.SESSIONS) || 50_000;
const DAY = 86_400_000;
const NOW = Date.now();
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36';
const GEO: Geo = { country: 'DE', region: null, city: 'Berlin', lat: null, lon: null };
const PAGES = ['/', '/pricing', '/blog', '/blog/post-1', '/blog/post-2', '/docs', '/docs/install', '/signup', '/login', '/changelog', ...Array.from({ length: 190 }, (_, i) => `/p/${i}`)];

// Deterministic pseudo-random, so runs compare.
let seed = 42;
const rnd = () => {
  // mulberry32
  seed = (seed + 0x6d2b79f5) | 0;
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
};
const pick = <T>(a: T[]) => a[Math.floor(rnd() ** 2 * a.length)];

async function time<T>(label: string, fn: () => Promise<T>, out: Record<string, number>) {
  const t = performance.now();
  const r = await fn();
  out[label] = Math.round(performance.now() - t);
  return r;
}

describe.skipIf(!process.env.STRESS)(`stress: ${N.toLocaleString()} visits`, () => {
  it('stays fast and complete', { timeout: 600_000 }, async () => {
    const { db, raw, stats } = sqliteD1();
    const site: Site = { id: 'big', name: 'Big', domain: 'big.com', timezone: 'UTC', currency: 'USD', api_key: 'k', dodo_webhook_secret: null, created_at: NOW - 40 * DAY };
    raw.prepare('INSERT INTO sites (id, name, domain, timezone, currency, api_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(site.id, site.name, site.domain, 'UTC', 'USD', 'k', site.created_at);

    // ---- bulk data, shaped like real traffic
    const t: Record<string, number> = {};
    const ses = raw.prepare(`INSERT INTO sessions (site_id, id, visitor_id, started_at, last_seen_at, duration, pageviews, goals, entry_page, exit_page,
      source, channel, country, device, browser, os, referrer, utm_campaign) VALUES ('big', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Hacker News', 'Referral', ?, ?, 'Chrome', 'macOS', ?, ?)`);
    const ev = raw.prepare(`INSERT INTO events (site_id, session_id, visitor_id, ts, type, name, path, props, engaged_ms, scroll) VALUES ('big', ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const pay = raw.prepare(`INSERT INTO payments (id, site_id, provider, ts, amount, currency, visitor_id, session_id) VALUES (?, 'big', 'api', ?, ?, 'USD', ?, ?)`);
    let events = 0;
    const t0 = performance.now();
    raw.exec('BEGIN');
    for (let i = 0; i < N; i++) {
      const sid = `s${i}`;
      const vid = `v${Math.floor(rnd() * N * 0.6)}`;
      const start = NOW - Math.floor(rnd() * 30 * DAY) - 60_000;
      const views = 1 + Math.floor(rnd() ** 2 * 8);
      let at = start;
      let dur = 0;
      let goals = 0;
      let path = pick(PAGES);
      const entry = path;
      for (let v = 0; v < views; v++) {
        const eng = Math.floor(rnd() * 90_000);
        ev.run(sid, vid, at, 'pageview', null, path, null, rnd() < 0.9 ? eng : null, Math.floor(rnd() * 101));
        events++;
        dur += eng;
        if (rnd() < 0.3) (ev.run(sid, vid, at + 500, 'click', pick(['Buy', 'Pricing', 'Docs', 'Menu', 'Close']), path, JSON.stringify({ k: pick(['auto', 'auto', 'auto', 'dead', 'rage']), s: 'button' }), null, null), events++);
        if (rnd() < 0.05) (ev.run(sid, vid, at + 700, 'form', 'signup', path, JSON.stringify({ k: pick(['start', 'submit', 'abandon']) }), null, null), events++);
        if (rnd() < 0.01) (ev.run(sid, vid, at + 900, 'error', 'TypeError: x is undefined', path, JSON.stringify({ k: 'js' }), null, null), events++);
        if (rnd() < 0.05) (ev.run(sid, vid, at + 800, 'goal', 'signup', path, null, null, null), events++, goals++);
        at += eng + 1000;
        path = pick(PAGES);
      }
      ses.run(sid, vid, start, at, dur, views, goals, entry, path, rnd() < 0.5 ? 'news.ycombinator.com/' : null, pick(['US', 'DE', 'FR', 'IN']), pick(['Desktop', 'Mobile']), rnd() < 0.2 ? 'launch' : null);
      if (rnd() < 0.03) pay.run(`pay${i}`, at, 900 + Math.floor(rnd() * 5000), vid, sid);
    }
    raw.exec('COMMIT');
    t.seed = Math.round(performance.now() - t0);
    console.log(`seeded ${N.toLocaleString()} sessions, ${events.toLocaleString()} events in ${t.seed} ms`);

    // ---- query plans: nothing new may scan whole tables
    const plan = (sql: string, ...args: unknown[]) => (raw.prepare('EXPLAIN QUERY PLAN ' + sql).all(...(args as any[])) as any[]).map((r) => r.detail).join(' | ');
    const pingPlan = plan(PING_EVENT_SQL, 1, 1, 'big', 's1', '/');
    console.log('ping update plan:', pingPlan);
    expect(pingPlan).toMatch(/USING INDEX events_session/);
    expect(pingPlan).not.toMatch(/SCAN events(?! USING)/);

    // ---- ingest: pings against a big events table
    const geo = GEO;
    await time('2k pings via ingest', async () => {
      for (let i = 0; i < 2000; i++) {
        const sid = `s${i}`;
        await ingest(db, site, { w: 'big', t: 'ping', u: 'https://big.com/', vid: 'v', sid, d: 1000, sd: 50 } as any, new URL('https://big.com/'), UA, geo, NOW);
      }
    }, t);

    const ctx = ctxFor(db, site, { period: '30d' });

    // ---- dashboard queries
    const dur = await time('breakdown duration', () => breakdown(ctx, 'duration'), t);
    expect(dur.reduce((n, r) => n + r.visitors, 0)).toBeGreaterThan(0);
    const pages = await time('breakdown page (+engaged, scroll)', () => breakdown(ctx, 'page'), t);
    expect(pages[0].engaged).toBeGreaterThan(0);
    expect(pages[0].scroll).toBeGreaterThan(0);
    await time('breakdown click', () => breakdown(ctx, 'click'), t);
    await time('breakdown form', () => breakdown(ctx, 'form'), t);
    await time('breakdown error', () => breakdown(ctx, 'error'), t);
    for (const s of ['last_seen', 'sessions', 'pageviews', 'duration', 'spent']) {
      const rows = await time(`visitors sort=${s}`, () => visitors(ctx, s, 'desc'), t);
      expect(rows).toHaveLength(200);
      const vals = rows.map((r: any) => r[s]);
      expect([...vals].sort((a, b) => b - a)).toEqual(vals);
    }
    const f3 = await time('flows depth 3', () => flows(ctx, 3), t);
    const f6 = await time('flows depth 6', () => flows(ctx, 6), t);
    await time('flows entry=/pricing', () => flows(ctx, 4, '/pricing'), t);
    const inRange = (raw.prepare(`SELECT COUNT(*) AS n FROM sessions s WHERE site_id = 'big' AND started_at >= ? AND started_at < ?`).get(ctx.range.from, ctx.range.to) as any).n;
    expect(f3.total).toBe(inRange);
    expect(f6.total).toBe(inRange);

    // ---- exports: every row, a bounded number of queries, steady memory
    const countRows = async (kind: string, label = kind) => {
      stats.queries = 0;
      const heap0 = process.memoryUsage().heapUsed;
      let lines = 0;
      let bytes = 0;
      let peak = 0;
      await time(`export ${label}`, async () => {
        const reader = csvStream(exportPager(ctx, { kind, dim: 'page' })).getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.length;
          // CSV cells can hold newlines (quoted); counting \r\n is exact since rows end with it and cells never contain \r\n unquoted.
          for (let i = 0; i < value.length; i++) if (value[i] === 10) lines++;
          peak = Math.max(peak, process.memoryUsage().heapUsed - heap0);
        }
      }, t);
      t[`export ${label} queries`] = stats.queries;
      t[`export ${label} MB`] = Math.round(bytes / 1e5) / 10;
      t[`export ${label} peak heap MB`] = Math.round(peak / 1e5) / 10;
      return lines - 1;
    };
    expect(await countRows('sessions')).toBe(inRange);
    expect(await countRows('paths')).toBe(inRange);
    const visitorsInRange = (raw.prepare(`SELECT COUNT(DISTINCT visitor_id) AS n FROM sessions WHERE site_id = 'big' AND started_at >= ? AND started_at < ?`).get(ctx.range.from, ctx.range.to) as any).n;
    expect(await countRows('visitors')).toBe(visitorsInRange);
    const evRows = await countRows('events');
    expect(evRows).toBe(Math.min(MAX_EXPORT_ROWS, (raw.prepare(`SELECT COUNT(*) AS n FROM events e JOIN sessions s ON s.site_id = e.site_id AND s.id = e.session_id WHERE e.site_id = 'big' AND e.ts >= ? AND e.ts < ?`).get(ctx.range.from, ctx.range.to) as any).n));
    await countRows('breakdown', 'breakdown page');
    await countRows('flows');

    console.log(`visitors in range: ${visitorsInRange.toLocaleString()}, events exported: ${evRows.toLocaleString()}`);
    console.table(Object.entries(t).map(([k, v]) => ({ step: k, value: v })));

    // D1 allows 1,000 queries per request (50 on the Workers free plan): exports must stay well under.
    for (const k of ['sessions', 'paths', 'visitors', 'events']) expect(t[`export ${k} queries`]).toBeLessThanOrEqual(2 * Math.ceil(MAX_EXPORT_ROWS / 2000) + 2);
    // Generous ceilings on a laptop; D1 is slower per query but these are the shapes that matter.
    expect(t['flows depth 6']).toBeLessThan(15_000);
    expect(t['visitors sort=spent']).toBeLessThan(10_000);
  });
});
