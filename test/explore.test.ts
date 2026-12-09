import { describe, expect, it } from 'vitest';
import { ingest, type Geo } from '../src/worker/collect';
import type { Site } from '../src/worker/env';
import { csvCell, csvStream, exportPager } from '../src/worker/export';
import { breakdown, ctxFor, flows, visitors } from '../src/worker/stats';
import { parseCsv, readAll, sqliteD1 } from './helpers/d1';

// Sorting, CSV export, time-spent buckets, per-page engagement, interactions and paths, run against SQLite with
// every migration applied (see helpers/d1.ts).

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36';
const GEO: Geo = { country: 'FR', region: null, city: 'Paris', lat: null, lon: null };
const T0 = Date.now() - 36 * 3_600_000;

function setup() {
  const { db, raw, stats } = sqliteD1();
  const site: Site = { id: 'site1', name: 'S', domain: 'example.com', timezone: 'UTC', currency: 'USD', api_key: 'k', dodo_webhook_secret: null, created_at: T0 - 86_400_000 };
  raw.prepare('INSERT INTO sites (id, name, domain, timezone, currency, api_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(site.id, site.name, site.domain, 'UTC', 'USD', 'k', site.created_at);
  const send = (sid: string, at: number, t: string, path: string, extra: Record<string, unknown> = {}, vid = 'v-' + sid) =>
    ingest(db, site, { w: site.id, t, u: `https://example.com${path}`, vid, sid, r: extra.r as string, ...extra } as any, new URL(`https://example.com${path}`), UA, GEO, at);
  const ctx = () => ctxFor(db, site, { period: 'all' });
  return { db, raw, stats, site, send, ctx };
}

describe('csv cells', () => {
  it('quotes commas, quotes and newlines (RFC 4180)', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('line\nbreak')).toBe('"line\nbreak"');
    expect(csvCell(null)).toBe('');
    expect(csvCell(12.5)).toBe('12.5');
  });
  it('defuses spreadsheet formulas coming from visitors', () => {
    expect(csvCell('=HYPERLINK("http://evil")')).toBe(`"'=HYPERLINK(""http://evil"")"`);
    expect(csvCell('+1')).toBe("'+1");
    expect(csvCell('-cmd')).toBe("'-cmd");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    // Numbers are data, not formulas.
    expect(csvCell(-3)).toBe('-3');
  });
});

describe('engaged time and scroll per page', () => {
  it('adds pings to the latest view of the same path in the visit', async () => {
    const { send, raw } = setup();
    await send('s1', T0, 'pageview', '/');
    await send('s1', T0 + 1000, 'pageview', '/pricing');
    await send('s1', T0 + 2000, 'ping', '/', { d: 4000, sd: 40 }); // late ping for the home page (SPA navigation)
    await send('s1', T0 + 3000, 'ping', '/pricing', { d: 2500, sd: 80 });
    await send('s1', T0 + 4000, 'ping', '/pricing', { d: 1500, sd: 60 }); // scroll never goes down
    await send('s1', T0 + 5000, 'ping', '/pricing', { d: 999999999 }); // capped at 10 minutes, scroll untouched
    const rows = raw.prepare("SELECT path, engaged_ms, scroll FROM events WHERE type = 'pageview' ORDER BY id").all();
    expect(rows).toEqual([
      { path: '/', engaged_ms: 4000, scroll: 40 },
      { path: '/pricing', engaged_ms: 2500 + 1500 + 600_000, scroll: 80 },
    ]);
    expect(raw.prepare('SELECT duration FROM sessions').get()).toEqual({ duration: 4000 + 2500 + 1500 + 600_000 });
  });

  it('a reload credits the newer view only', async () => {
    const { send, raw } = setup();
    await send('s1', T0, 'pageview', '/a');
    await send('s1', T0 + 1000, 'pageview', '/a');
    await send('s1', T0 + 2000, 'ping', '/a', { d: 3000, sd: 10 });
    expect(raw.prepare("SELECT engaged_ms FROM events ORDER BY id").all().map((r: any) => r.engaged_ms)).toEqual([null, 3000]);
  });

  it('old trackers (no sd) leave scroll empty', async () => {
    const { send, raw } = setup();
    await send('s1', T0, 'pageview', '/a');
    await send('s1', T0 + 1000, 'ping', '/a', { d: 3000 });
    expect(raw.prepare('SELECT engaged_ms, scroll FROM events').get()).toEqual({ engaged_ms: 3000, scroll: null });
  });
});

describe('interactions', () => {
  it('stores clicks, forms and errors with their kind; never opens a visit', async () => {
    const { send, raw } = setup();
    await send('s1', T0, 'pageview', '/');
    await send('s1', T0 + 10, 'click', '/', { k: 'rage', n: 'Buy now', p: { s: 'button#buy' } });
    await send('s1', T0 + 20, 'form', '/', { k: 'abandon', n: 'signup', p: { f: 'email' } });
    await send('s1', T0 + 30, 'error', '/', { k: 'js', n: 'TypeError: x is undefined' });
    await send('s1', T0 + 40, 'click', '/', { k: 'bogus', n: 'x' }); // unknown kind
    await send('s1', T0 + 50, 'click', '/', { k: 'auto' }); // no label
    await send('nosession', T0, 'click', '/', { k: 'auto', n: 'Orphan' });
    const evs = raw.prepare("SELECT type, name, props FROM events WHERE type != 'pageview' ORDER BY id").all() as any[];
    expect(evs.map((e) => [e.type, e.name, JSON.parse(e.props).k])).toEqual([
      ['click', 'Buy now', 'rage'],
      ['form', 'signup', 'abandon'],
      ['error', 'TypeError: x is undefined', 'js'],
    ]);
    expect(raw.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 1 });
    // Interactions are not goals.
    expect(raw.prepare('SELECT goals, pageviews FROM sessions').get()).toEqual({ goals: 0, pageviews: 1 });
  });

  it('breaks interactions down by label and kind', async () => {
    const { send, ctx } = setup();
    for (const s of ['a', 'b', 'c']) {
      await send(s, T0, 'pageview', '/');
      // Engaged time, or three blank visits in a minute would be set aside as a bot burst.
      await send(s, T0 + 5, 'ping', '/', { d: 5000 });
      await send(s, T0 + 10, 'click', '/', { k: 'auto', n: 'Pricing' });
    }
    await send('a', T0 + 20, 'click', '/', { k: 'dead', n: 'Pricing' });
    const rows = await breakdown(ctx(), 'click');
    expect(rows.map((r) => [r.label, r.kind, r.visitors, r.pageviews, r.extra])).toEqual([
      ['Pricing', 'auto', 3, 3, '/'],
      ['Pricing', 'dead', 1, 1, '/'],
    ]);
  });
});

describe('time spent buckets and page engagement', () => {
  it('groups visits by engaged time', async () => {
    const { send, ctx } = setup();
    const visits: [string, number][] = [['a', 2000], ['b', 15_000], ['c', 45_000], ['d', 120_000], ['e', 400_000], ['f', 900_000], ['g', 3000]];
    for (const [s, ms] of visits) {
      await send(s, T0, 'pageview', '/');
      // Pings are capped at 10 min each, like the tracker's.
      for (let left = ms; left > 0; left -= 600_000) await send(s, T0 + 1, 'ping', '/', { d: Math.min(left, 600_000) });
    }
    const rows = await breakdown(ctx(), 'duration');
    const by = Object.fromEntries(rows.map((r) => [r.label, r.visitors]));
    expect(by).toEqual({ '0-10s': 2, '10-30s': 1, '30s-1m': 1, '1-3m': 1, '3-10m': 1, '10m+': 1 });
  });

  it('averages engaged time and scroll per page over views that reported them', async () => {
    const { send, ctx } = setup();
    await send('a', T0, 'pageview', '/p');
    await send('a', T0 + 1, 'ping', '/p', { d: 10_000, sd: 50 });
    await send('b', T0, 'pageview', '/p');
    await send('b', T0 + 1, 'ping', '/p', { d: 20_000, sd: 100 });
    await send('c', T0, 'pageview', '/p'); // no ping (left at once, or an old tracker): not in the average
    const p = (await breakdown(ctx(), 'page')).find((r) => r.label === '/p')!;
    expect([p.visitors, p.pageviews, p.engaged, p.scroll]).toEqual([3, 3, 15_000, 75]);
  });
});

describe('visitor sorting', () => {
  it('sorts the users list on the server, including by lifetime spend', async () => {
    const { send, raw, ctx } = setup();
    await send('a', T0, 'pageview', '/');
    await send('a', T0 + 1, 'ping', '/', { d: 50_000 });
    await send('b', T0 + 100, 'pageview', '/');
    await send('b', T0 + 101, 'ping', '/', { d: 5_000 });
    await send('c', T0 + 200, 'pageview', '/');
    raw.prepare("INSERT INTO payments (id, site_id, provider, ts, amount, currency, visitor_id) VALUES ('p1', 'site1', 'api', ?, 900, 'USD', 'v-c')").run(T0 + 300);
    raw.prepare("INSERT INTO payments (id, site_id, provider, ts, amount, currency, visitor_id) VALUES ('p2', 'site1', 'api', ?, 100, 'USD', 'v-b')").run(T0 + 300);
    const ids = async (sort: string, dir = 'desc') => (await visitors(ctx(), sort, dir)).map((r: any) => r.visitor_id);
    expect(await ids('last_seen')).toEqual(['v-c', 'v-b', 'v-a']);
    expect(await ids('duration')).toEqual(['v-a', 'v-b', 'v-c']);
    expect(await ids('duration', 'asc')).toEqual(['v-c', 'v-b', 'v-a']);
    expect(await ids('spent')).toEqual(['v-c', 'v-b', 'v-a']);
    expect((await visitors(ctx(), 'duration')).map((r: any) => r.spent)).toEqual([0, 100, 900]);
    // Anything else falls back to the default instead of reaching the SQL.
    expect(await ids('last_seen; DROP TABLE sessions')).toEqual(['v-c', 'v-b', 'v-a']);
    expect(await ids('pageviews', 'sideways')).toHaveLength(3);
  });
});

describe('paths', () => {
  it('counts the most common sequences, collapsing reloads', async () => {
    const { send, ctx } = setup();
    let t = T0;
    const visit = async (sid: string, pages: string[]) => {
      for (const p of pages) await send(sid, (t += 1000), 'pageview', p);
    };
    await visit('a', ['/', '/pricing', '/signup']);
    await visit('b', ['/', '/pricing', '/pricing', '/signup', '/done']);
    await visit('c', ['/', '/blog']);
    await visit('d', ['/blog']);
    const f = await flows(ctx(), 3);
    expect(f.total).toBe(4);
    expect(f.flows).toEqual([
      { steps: ['/', '/pricing', '/signup'], sessions: 2 },
      { steps: ['/', '/blog'], sessions: 1 },
      { steps: ['/blog'], sessions: 1 },
    ]);
    const fromBlog = await flows(ctx(), 3, '/blog');
    expect(fromBlog.flows).toEqual([{ steps: ['/blog'], sessions: 1 }]);
  });
});

describe('csv export', () => {
  it('exports user paths, one row per visit, steps in order', async () => {
    const { send, ctx } = setup();
    await send('a', T0, 'pageview', '/', { r: 'https://news.ycombinator.com/item' });
    await send('a', T0 + 10, 'ping', '/', { d: 7000 });
    await send('a', T0 + 1000, 'pageview', '/pricing');
    await send('a', T0 + 1500, 'goal', '/pricing', { n: 'signup' });
    await send('a', T0 + 1600, 'click', '/pricing', { k: 'auto', n: 'Ignored in paths' });
    await send('a', T0 + 2000, 'outbound', '/pricing', { n: 'https://checkout.example.org/x' });
    await send('b', T0 + 5000, 'pageview', '/?utm_campaign==HYPERLINK("http://x")');
    const csv = parseCsv(await readAll(csvStream(exportPager(ctx(), { kind: 'paths' }))));
    const [head, ...rows] = csv;
    const col = (r: string[], name: string) => r[head.indexOf(name)];
    expect(rows).toHaveLength(2);
    expect(col(rows[0], 'path')).toBe('/ (7s) > /pricing > goal:signup > exit:https://checkout.example.org/x');
    expect(col(rows[0], 'steps')).toBe('4');
    expect(col(rows[0], 'source')).toBe('Hacker News');
    // Read back as text, never run as a formula.
    expect(col(rows[1], 'campaign')).toBe(`'=HYPERLINK("http://x")`);
  });

  it('pages through every row, even when many visits start in the same millisecond', async () => {
    const { raw, ctx, stats } = setup();
    const ins = raw.prepare(`INSERT INTO sessions (site_id, id, visitor_id, started_at, last_seen_at, pageviews, source, channel, entry_page)
                             VALUES ('site1', ?, ?, ?, ?, 2, 'Direct/None', 'Direct', '/')`);
    raw.exec('BEGIN');
    // 4,500 visits sharing 3 timestamps: keyset paging must use (started_at, id), not started_at alone.
    for (let i = 0; i < 4500; i++) ins.run(`s${String(i).padStart(5, '0')}`, `v${i % 700}`, T0 + (i % 3), T0 + 10);
    raw.exec('COMMIT');
    stats.queries = 0;
    const rows = parseCsv(await readAll(csvStream(exportPager(ctx(), { kind: 'sessions' })))).slice(1);
    expect(rows).toHaveLength(4500);
    expect(new Set(rows.map((r) => r[0])).size).toBe(4500);
    expect(stats.queries).toBe(3); // 2,000-row pages
    const vis = parseCsv(await readAll(csvStream(exportPager(ctx(), { kind: 'visitors' })))).slice(1);
    expect(vis).toHaveLength(700);
    expect(vis.reduce((n, r) => n + Number(r[7]), 0)).toBe(4500);
    // The row cap stops the stream cleanly.
    const capped = parseCsv(await readAll(csvStream(exportPager(ctx(), { kind: 'sessions' }), 2500))).slice(1);
    expect(capped).toHaveLength(2500);
  });

  it('exports a breakdown and the top paths', async () => {
    const { send, ctx } = setup();
    await send('a', T0, 'pageview', '/x,y');
    const bd = parseCsv(await readAll(csvStream(exportPager(ctx(), { kind: 'breakdown', dim: 'page' }))));
    expect(bd[0].slice(0, 3)).toEqual(['page', 'visitors', 'views_or_events']);
    expect(bd[1].slice(0, 2)).toEqual(['/x,y', '1']);
    const fl = parseCsv(await readAll(csvStream(exportPager(ctx(), { kind: 'flows' }))));
    expect(fl[1]).toEqual(['1', '1', '1', '1', '/x,y']);
    expect(() => exportPager(ctx(), { kind: 'nope' })).toThrow(/unknown export/);
    expect(() => exportPager(ctx(), { kind: 'breakdown', dim: 'nope' })).toThrow(/unknown dimension/);
  });
});

describe('revenue per page and goal', () => {
  it('credits each paying visitor once per label, with all their payments in the period', async () => {
    const { send, raw, ctx } = setup();
    for (const s of ['a', 'b', 'c']) {
      await send(s, T0, 'pageview', '/pricing');
      await send(s, T0 + 5, 'ping', '/pricing', { d: 5000 });
    }
    await send('a', T0 + 10, 'pageview', '/pricing'); // a second view doesn't double the revenue
    await send('a', T0 + 20, 'goal', '/pricing', { n: 'checkout' });
    const pay = raw.prepare("INSERT INTO payments (id, site_id, provider, ts, amount, currency, visitor_id) VALUES (?, 'site1', 'api', ?, ?, 'USD', ?)");
    pay.run('p1', T0 + 100, 900, 'v-a');
    pay.run('p2', T0 + 200, 900, 'v-a');
    pay.run('p3', T0 + 300, 500, 'v-b');
    pay.run('p4', T0 + 300, 700, null); // unattributed
    const page = (await breakdown(ctx(), 'page')).find((r) => r.label === '/pricing')!;
    expect([page.visitors, page.revenue, page.customers]).toEqual([3, 2300, 2]);
    const goal = (await breakdown(ctx(), 'goal')).find((r) => r.label === 'checkout')!;
    expect([goal.visitors, goal.revenue, goal.customers]).toEqual([1, 1800, 1]);
  });
});

describe('drill-down filters', () => {
  it('filters visits by an interaction or a time-spent bucket', async () => {
    const { send, db, site } = setup();
    for (const [s, ms] of [['a', 5000], ['b', 700_000], ['c', 5000]] as const) {
      await send(s, T0, 'pageview', '/');
      await send(s, T0 + 1, 'ping', '/', { d: Math.min(ms, 600_000) });
      if (ms > 600_000) await send(s, T0 + 2, 'ping', '/', { d: ms - 600_000 });
    }
    await send('a', T0 + 5, 'click', '/', { k: 'rage', n: 'Buy now' });
    const ids = async (filters: Record<string, string>) =>
      (await visitors(ctxFor(db, site, { period: 'all', filters: JSON.stringify(filters) }))).map((r: any) => r.visitor_id).sort();
    expect(await ids({ click: 'Buy now' })).toEqual(['v-a']);
    expect(await ids({ duration: '10m+' })).toEqual(['v-b']);
    expect(await ids({ duration: '0-10s' })).toEqual(['v-a', 'v-c']);
    expect(await ids({ error: 'nope' })).toEqual([]);
  });
});

describe('review fixes', () => {
  it('keeps interaction props valid JSON whatever the tracker sends', async () => {
    const { send, raw, ctx } = setup();
    await send('a', T0, 'pageview', '/');
    await send('a', T0 + 1, 'ping', '/', { d: 5000 });
    await send('a', T0 + 5, 'click', '/', { k: 'auto', n: 'Big', p: { s: 'x'.repeat(5000), junk: 'y'.repeat(5000), l: 'nope' } });
    const props = (raw.prepare("SELECT props FROM events WHERE type = 'click'").get() as any).props;
    expect(JSON.parse(props)).toEqual({ k: 'auto', s: 'x'.repeat(100) });
    expect((await breakdown(ctx(), 'click'))[0]).toMatchObject({ label: 'Big', kind: 'auto' });
  });

  it('a reloaded page keeps its time in the paths export', async () => {
    const { send, ctx } = setup();
    await send('a', T0, 'pageview', '/a');
    await send('a', T0 + 1000, 'pageview', '/a');
    await send('a', T0 + 2000, 'ping', '/a', { d: 30_000 });
    await send('a', T0 + 3000, 'pageview', '/b');
    const [head, row] = parseCsv(await readAll(csvStream(exportPager(ctx(), { kind: 'paths' }))));
    expect(row[head.indexOf('path')]).toBe('/a (30s) > /b');
  });
});
