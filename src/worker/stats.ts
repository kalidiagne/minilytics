import type { Context } from 'hono';
import type { AppEnv, Site } from './env';
import { bucketLabels, bucketSql, resolveRange, tzOffset, type Range } from './lib/time';
import { currencyDecimals } from './payments';

/** Filters that live on the session row (clicking a row in the dashboard adds one of these). */
const SESSION_FILTERS = [
  'channel',
  'source',
  'referrer_domain',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'ref',
  'country',
  'region',
  'city',
  'browser',
  'os',
  'device',
  'entry_page',
  'exit_page',
  'hostname',
] as const;

/** Filters on what happened during the visit (an event of that type and name) rather than on the visit's own columns. */
const EVENT_FILTERS = ['page', 'goal', 'click', 'form', 'error'] as const;

/**
 * Paying customers' visits: `paid` keeps only visits that started once the visitor had paid, `none` leaves those out
 * (people who never paid, and buyers' visits up to and including the one they paid in). Use `none` to read new
 * visitors' funnels without a regular customer's visits in every chart; a purchase made in the period still counts.
 */
export const CUSTOMER_FILTERS = ['none', 'paid'] as const;
export type CustomerFilter = (typeof CUSTOMER_FILTERS)[number];

export type Filters = Partial<Record<(typeof SESSION_FILTERS)[number] | (typeof EVENT_FILTERS)[number] | 'duration', string>> & {
  customer?: CustomerFilter;
};

export function parseFilters(raw: string | undefined): Filters {
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw);
    const out: Filters = {};
    for (const k of [...SESSION_FILTERS, ...EVENT_FILTERS, 'duration'] as const) {
      if (typeof obj[k] === 'string') out[k] = obj[k].slice(0, 500);
    }
    if ((CUSTOMER_FILTERS as readonly unknown[]).includes(obj.customer)) out.customer = obj.customer;
    return out;
  } catch {
    return {};
  }
}

/**
 * Ids of the site's visits made by someone who had already paid: every visit that started at or after the first payment
 * of the customer the visitor belongs to. A customer's visitor ids are all the ids that share a key with one of their
 * payments: the visitor id on the payment, the same payment provider customer id (one Stripe customer buying from two
 * devices) or email on another payment, or a visitor identify()'d with that email or with the paying visitor's email or
 * user id. Not correlated with the outer query, so SQLite builds the list once per statement: it reads the site's
 * payments, the identified visitors and the customers' own sessions (CROSS JOIN keeps the few customers as the outer
 * loop, and the unary + keeps SQLite on the sessions_visitor index rather than reading every session since the first
 * payment). Binds the site id CUSTOMER_SESSIONS_BINDS times.
 */
const CUSTOMER_SESSIONS = `SELECT cs.id FROM (
    SELECT link.vid, MIN(first_paid.ts) AS since FROM (
      SELECT 'v:' || visitor_id AS k, visitor_id AS vid FROM payments WHERE site_id = ? AND visitor_id IS NOT NULL
      UNION SELECT 'c:' || customer_id, visitor_id FROM payments WHERE site_id = ? AND visitor_id IS NOT NULL AND customer_id IS NOT NULL
      UNION SELECT 'e:' || email, visitor_id FROM payments WHERE site_id = ? AND visitor_id IS NOT NULL AND email IS NOT NULL
      UNION SELECT 'e:' || email, id FROM visitors WHERE site_id = ? AND email IS NOT NULL
      UNION SELECT 'u:' || user_id, id FROM visitors WHERE site_id = ? AND user_id IS NOT NULL
    ) link JOIN (
      SELECT 'v:' || visitor_id AS k, MIN(ts) AS ts FROM payments WHERE site_id = ? AND kind = 'payment' AND visitor_id IS NOT NULL GROUP BY visitor_id
      UNION ALL SELECT 'c:' || customer_id, MIN(ts) FROM payments WHERE site_id = ? AND kind = 'payment' AND customer_id IS NOT NULL GROUP BY customer_id
      UNION ALL SELECT 'e:' || email, MIN(ts) FROM payments WHERE site_id = ? AND kind = 'payment' AND email IS NOT NULL GROUP BY email
      UNION ALL SELECT 'e:' || v.email, MIN(p.ts) FROM payments p JOIN visitors v ON v.site_id = p.site_id AND v.id = p.visitor_id
        WHERE p.site_id = ? AND p.kind = 'payment' AND v.email IS NOT NULL GROUP BY v.email
      UNION ALL SELECT 'u:' || v.user_id, MIN(p.ts) FROM payments p JOIN visitors v ON v.site_id = p.site_id AND v.id = p.visitor_id
        WHERE p.site_id = ? AND p.kind = 'payment' AND v.user_id IS NOT NULL GROUP BY v.user_id
    ) first_paid ON first_paid.k = link.k
    GROUP BY link.vid
  ) c CROSS JOIN sessions cs
  WHERE cs.site_id = ? AND cs.visitor_id = c.vid AND +cs.started_at >= c.since`;
const CUSTOMER_SESSIONS_BINDS = 11;

/** SQL + params restricting sessions `s` of the site by the dashboard filters (not by time). */
export function filterSql(f: Filters, siteId: string): { sql: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  for (const k of SESSION_FILTERS) {
    const v = f[k];
    if (v === undefined) continue;
    if (v === '') parts.push(`s.${k} IS NULL`);
    else {
      parts.push(`s.${k} = ?`);
      params.push(v);
    }
  }
  for (const k of EVENT_FILTERS) {
    const v = f[k];
    if (!v) continue;
    const [type, col] = k === 'page' ? ['pageview', 'path'] : [k, 'name'];
    parts.push(`EXISTS (SELECT 1 FROM events fe WHERE fe.site_id = s.site_id AND fe.session_id = s.id AND fe.type = '${type}' AND fe.${col} = ?)`);
    params.push(v);
  }
  // Time-spent bucket (the "Time spent" tab), one of DURATION_BUCKETS.
  if (f.duration) {
    parts.push(`${DURATION_BUCKET('s')} = ?`);
    params.push(f.duration);
  }
  if (f.customer) {
    parts.push(`s.id ${f.customer === 'none' ? 'NOT ' : ''}IN (${CUSTOMER_SESSIONS})`);
    params.push(...Array<string>(CUSTOMER_SESSIONS_BINDS).fill(siteId));
  }
  return { sql: parts.length ? ' AND ' + parts.join(' AND ') : '', params };
}

const hasFilters = (f: Filters) => Object.keys(f).length > 0;

// A bounce with no time on page, no referrer, no UTM and no goal: what a headless bot leaves behind.
export const BLANK = (a: string) =>
  `${a}.pageviews = 1 AND ${a}.duration = 0 AND ${a}.referrer IS NULL AND ${a}.utm_source IS NULL AND ${a}.goals = 0`;
export const BURST_WINDOW_MS = 60_000;
export const BURST_MIN = 3;

/** Run when a session starts: if 3+ blank sessions started on the site in the last minute, flag them all as a burst.
 * One blank session on its own is a real (if quick) visitor and stays. Binds: site id, now. */
export const FLAG_BURST_SQL = `UPDATE sessions SET bot = 'burst'
  WHERE site_id = ?1 AND started_at BETWEEN ?2 - ${BURST_WINDOW_MS} AND ?2 AND bot IS NULL AND ${BLANK('sessions')}
    AND (SELECT COUNT(*) FROM sessions bb
         WHERE bb.site_id = ?1 AND bb.started_at BETWEEN ?2 - ${BURST_WINDOW_MS} AND ?2 AND ${BLANK('bb')}) >= ${BURST_MIN}`;

/** Leaves out likely bots (see migrations/0011_session_bot.sql and the scripts/backfill-*.sql files): a burst session while it
 * stays blank, a datacenter session unless it acted (a goal right after a real click, tap or key press, or a server-side goal;
 * see migrations/0016_session_actions.sql), and every scanner or headless session. Goals fired on page load and engaged time
 * don't count for datacenter visits: a headless browser's tab is always visible and it triggers every page-load goal. */
export const notBot = (a = 's') =>
  `(${a}.bot IS NULL OR (${a}.bot = 'burst' AND NOT (${BLANK(a)})) OR (${a}.bot = 'datacenter' AND ${a}.actions > 0))`;
export const EVENT_SESSION = `JOIN sessions s ON s.site_id = e.site_id AND s.id = e.session_id`;

export interface Ctx {
  db: D1Database;
  site: Site;
  range: Range;
  filters: Filters;
  offset: number;
}

export function makeCtx(c: Context<AppEnv>): Ctx {
  return ctxFor(c.env.DB, c.get('site'), c.req.query());
}

/** Same as makeCtx, for callers that aren't a dashboard request (the MCP server). */
export function ctxFor(
  db: D1Database,
  site: Site,
  q: { period?: string; from?: string; to?: string; granularity?: string; filters?: string },
): Ctx {
  const range = resolveRange(q, site.timezone, site.created_at);
  return { db, site, range, filters: parseFilters(q.filters), offset: tzOffset(site.timezone, range.to) };
}

export function sessionsWhere(ctx: Ctx, from = ctx.range.from, to = ctx.range.to, bots = false) {
  const f = filterSql(ctx.filters, ctx.site.id);
  return {
    sql: `s.site_id = ? AND s.started_at >= ? AND s.started_at < ? AND ${bots ? 'NOT ' : ''}${notBot()}${f.sql}`,
    params: [ctx.site.id, from, to, ...f.params],
  };
}

/** Payments in the period; with filters, only those credited to a matching visit. */
function paymentsFrom(ctx: Ctx, from = ctx.range.from, to = ctx.range.to) {
  if (!hasFilters(ctx.filters)) {
    return { sql: `payments p WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ?`, params: [ctx.site.id, from, to] };
  }
  const f = filterSql(ctx.filters, ctx.site.id);
  return {
    sql: `payments p JOIN sessions s ON s.site_id = p.site_id AND s.id = p.session_id
          WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ?${f.sql}`,
    params: [ctx.site.id, from, to, ...f.params],
  };
}

const KPI_SQL = (where: string) => `
  SELECT COUNT(DISTINCT s.visitor_id) AS visitors, COUNT(*) AS sessions, COALESCE(SUM(s.pageviews), 0) AS pageviews,
         COALESCE(SUM(CASE WHEN s.pageviews <= 1 AND s.goals = 0 THEN 1 ELSE 0 END), 0) AS bounces,
         COALESCE(AVG(s.duration), 0) AS avg_duration
  FROM sessions s WHERE ${where}`;

const REVENUE_SQL = (from: string) => `
  SELECT COALESCE(SUM(p.amount), 0) AS revenue,
         COUNT(DISTINCT CASE WHEN p.kind = 'payment' AND p.renewal = 0 THEN COALESCE(p.visitor_id, p.id) END) AS customers,
         COALESCE(SUM(CASE WHEN p.kind = 'payment' THEN 1 ELSE 0 END), 0) AS payments
  FROM ${from}`;

interface KpiRow {
  visitors: number;
  sessions: number;
  pageviews: number;
  bounces: number;
  avg_duration: number;
}
interface RevRow {
  revenue: number;
  customers: number;
  payments: number;
}

function kpis(k: KpiRow, r: RevRow) {
  return {
    visitors: k.visitors,
    sessions: k.sessions,
    pageviews: k.pageviews,
    bounceRate: k.sessions ? k.bounces / k.sessions : 0,
    avgDuration: Math.round(k.avg_duration),
    revenue: r.revenue,
    payments: r.payments,
    customers: r.customers,
    conversionRate: k.visitors ? r.customers / k.visitors : 0,
    revenuePerVisitor: k.visitors ? r.revenue / k.visitors : 0,
  };
}

export interface ChartCustomer {
  /** Visitor id when the payment is linked to a visit, else the payment id (only used to pick an avatar). */
  id: string;
  visitor: string | null;
  name: string | null;
  amount: number;
}

/** Most customers listed per chart bucket; the rest are only counted. */
const CUSTOMERS_PER_BUCKET = 5;

/**
 * Top numbers + chart. `compare` adds the previous period's visitors per bucket; it costs one more scan of the
 * previous period's sessions, so it only runs when the dashboard shows that line.
 */
export async function overview(ctx: Ctx, opts: { compare?: boolean } = {}) {
  const { db, range, site } = ctx;
  const prevFrom = range.from - (range.to - range.from);
  const cur = sessionsWhere(ctx);
  const prev = sessionsWhere(ctx, prevFrom, range.from);
  const curPay = paymentsFrom(ctx);
  const prevPay = paymentsFrom(ctx, prevFrom, range.from);
  const sb = bucketSql('s.started_at', range.granularity, ctx.offset);
  const pb = bucketSql('p.ts', range.granularity, ctx.offset);
  const nb = bucketSql('n.ts', range.granularity, ctx.offset);
  const now = Date.now();
  const bot = sessionsWhere(ctx, range.from, range.to, true);
  const prevSeries = opts.compare
    ? [
        db
          .prepare(`SELECT ${sb} AS b, COUNT(DISTINCT s.visitor_id) AS visitors FROM sessions s WHERE ${prev.sql} GROUP BY b`)
          .bind(...prev.params),
      ]
    : [];

  const [k1, k0, r1, r0, online, ts, tr, bt, bb, bp, cs, ns, ps] = await db.batch([
    db.prepare(KPI_SQL(cur.sql)).bind(...cur.params),
    db.prepare(KPI_SQL(prev.sql)).bind(...prev.params),
    db.prepare(REVENUE_SQL(curPay.sql)).bind(...curPay.params),
    db.prepare(REVENUE_SQL(prevPay.sql)).bind(...prevPay.params),
    db
      .prepare('SELECT COUNT(DISTINCT visitor_id) AS n FROM sessions WHERE site_id = ? AND started_at > ? AND last_seen_at > ?')
      .bind(site.id, now - 6 * 3_600_000, now - 5 * 60_000),
    db
      .prepare(
        `SELECT ${sb} AS b, COUNT(DISTINCT s.visitor_id) AS visitors, COUNT(*) AS sessions, SUM(s.pageviews) AS pageviews
         FROM sessions s WHERE ${cur.sql} GROUP BY b`,
      )
      .bind(...cur.params),
    db
      .prepare(
        `SELECT ${pb} AS b, SUM(p.amount) AS revenue, SUM(CASE WHEN p.kind = 'payment' THEN 1 ELSE 0 END) AS payments
         FROM ${curPay.sql} GROUP BY b`,
      )
      .bind(...curPay.params),
    // Sessions left out as likely bots: totals by reason, per bucket, and the pages they landed on.
    db.prepare(`SELECT s.bot AS reason, COUNT(DISTINCT s.visitor_id) AS n FROM sessions s WHERE ${bot.sql} GROUP BY reason`).bind(...bot.params),
    db.prepare(`SELECT ${sb} AS b, COUNT(DISTINCT s.visitor_id) AS n FROM sessions s WHERE ${bot.sql} GROUP BY b`).bind(...bot.params),
    db
      .prepare(`SELECT s.entry_page AS label, COUNT(*) AS n FROM sessions s WHERE ${bot.sql} GROUP BY label ORDER BY n DESC LIMIT 5`)
      .bind(...bot.params),
    // Who paid in each bucket, for the avatars on the chart. Payments are few next to sessions, so this is cheap.
    db
      .prepare(
        `SELECT ${pb} AS b, p.id, p.visitor_id, p.name, p.email, p.amount
         FROM ${curPay.sql} AND p.kind = 'payment' ORDER BY p.ts DESC LIMIT 2000`,
      )
      .bind(...curPay.params),
    db
      .prepare(`SELECT ${nb} AS b, n.id, n.ts, n.text, n.icon, n.url FROM chart_notes n WHERE n.site_id = ? AND n.ts >= ? AND n.ts < ? ORDER BY n.ts LIMIT 500`)
      .bind(site.id, range.from, range.to),
    ...prevSeries,
  ]);

  const customersBy = new Map<string, { list: ChartCustomer[]; count: number; seen: Set<string> }>();
  for (const r of cs.results as any[]) {
    const key = r.visitor_id ?? r.id;
    let g = customersBy.get(r.b);
    if (!g) customersBy.set(r.b, (g = { list: [], count: 0, seen: new Set() }));
    const known = g.list.find((x) => x.id === key);
    if (known) {
      known.amount += r.amount;
      continue;
    }
    if (g.seen.has(key)) continue;
    g.seen.add(key);
    g.count++;
    if (g.list.length < CUSTOMERS_PER_BUCKET) g.list.push({ id: key, visitor: r.visitor_id ?? null, name: r.name || r.email || null, amount: r.amount });
  }
  const notesBy = new Map<string, { id: string; ts: number; text: string; icon: string | null; url: string | null }[]>();
  for (const r of ns.results as any[]) {
    const list = notesBy.get(r.b) ?? [];
    list.push({ id: r.id, ts: r.ts, text: r.text, icon: r.icon, url: r.url });
    notesBy.set(r.b, list);
  }
  // The previous period lines up with this one bucket by bucket (day 1 with day 1...).
  const prevLabels = ps ? bucketLabels({ ...range, from: prevFrom, to: range.from }, ctx.offset) : [];
  const prevBy = new Map(((ps?.results ?? []) as any[]).map((r) => [r.b, r.visitors as number]));

  const visitorsBy = new Map((ts.results as any[]).map((r) => [r.b, r]));
  const revenueBy = new Map((tr.results as any[]).map((r) => [r.b, r]));
  const botsBy = new Map((bb.results as any[]).map((r) => [r.b, r.n as number]));
  const reasons = Object.fromEntries((bt.results as any[]).map((r) => [r.reason, r.n as number]));
  const labels = bucketLabels(range, ctx.offset);
  const series = labels.map((b, i) => ({
    bucket: b,
    visitors: visitorsBy.get(b)?.visitors ?? 0,
    pageviews: visitorsBy.get(b)?.pageviews ?? 0,
    revenue: revenueBy.get(b)?.revenue ?? 0,
    payments: revenueBy.get(b)?.payments ?? 0,
    bots: botsBy.get(b) ?? 0,
    customers: customersBy.get(b)?.list ?? [],
    customerCount: customersBy.get(b)?.count ?? 0,
    notes: notesBy.get(b) ?? [],
    ...(ps ? { prevBucket: prevLabels[i] ?? null, prevVisitors: prevLabels[i] ? (prevBy.get(prevLabels[i]) ?? 0) : null } : {}),
  }));

  return {
    range,
    currency: site.currency,
    decimals: currencyDecimals(site.currency),
    current: kpis(k1.results[0] as KpiRow, r1.results[0] as RevRow),
    previous: kpis(k0.results[0] as KpiRow, r0.results[0] as RevRow),
    online: (online.results[0] as { n: number }).n,
    series,
    bots: {
      // ponytail: sum of per-reason distinct counts; a visitor flagged for two reasons counts twice.
      visitors: (reasons.burst ?? 0) + (reasons.datacenter ?? 0) + (reasons.scanner ?? 0) + (reasons.headless ?? 0),
      burst: reasons.burst ?? 0,
      datacenter: reasons.datacenter ?? 0,
      scanner: reasons.scanner ?? 0,
      headless: reasons.headless ?? 0,
      pages: (bp.results as any[]).map((r) => ({ label: r.label as string | null, n: r.n as number })),
    },
  };
}

/** Engaged-time buckets for a visit. The leading digit keeps them in order when sorted by label. */
export const DURATION_BUCKETS = ['0-10s', '10-30s', '30s-1m', '1-3m', '3-10m', '10m+'] as const;
export const DURATION_BUCKET = (a: string) =>
  `CASE WHEN ${a}.duration < 10000 THEN '0-10s' WHEN ${a}.duration < 30000 THEN '10-30s' WHEN ${a}.duration < 60000 THEN '30s-1m'
        WHEN ${a}.duration < 180000 THEN '1-3m' WHEN ${a}.duration < 600000 THEN '3-10m' ELSE '10m+' END`;

/** Session dimensions, keyed by the name the dashboard asks for. */
const SESSION_DIMS: Record<string, string> = {
  channel: 's.channel',
  source: 's.source',
  campaign: 's.utm_campaign',
  keyword: 's.utm_term',
  utm_source: 's.utm_source',
  utm_medium: 's.utm_medium',
  utm_content: 's.utm_content',
  ref: 's.ref',
  country: 's.country',
  region: 's.region',
  city: 's.city',
  browser: 's.browser',
  os: 's.os',
  device: 's.device',
  entry_page: 's.entry_page',
  exit_page: 's.exit_page',
  hostname: 's.hostname',
  referrer: 's.referrer',
  duration: DURATION_BUCKET('s'),
};

/** Each visitor's payments in the period, summed. Binds: site id, from, to. */
const PAID_BY_VISITOR = `SELECT visitor_id, SUM(amount) AS amount FROM payments
  WHERE site_id = ? AND ts >= ? AND ts < ? AND visitor_id IS NOT NULL GROUP BY visitor_id`;
/** Keeps a breakdown's (label, visitor) pairs to paying visitors. Binds: site id, from, to. */
const PAYING = ` AND e.visitor_id IN (SELECT visitor_id FROM payments WHERE site_id = ? AND ts >= ? AND ts < ? AND visitor_id IS NOT NULL)`;

/** Revenue and customers per label from (label, visitor) pairs and per-visitor totals. Done here, not in SQL: SQLite
 * joins the two by scanning one for every row of the other (15 s on a 50,000-visit month); this is one pass each. */
function revenueByLabel(pairs: { label: string | null; visitor_id: string }[], paid: { visitor_id: string; amount: number }[]) {
  const amount = new Map(paid.map((p) => [p.visitor_id, p.amount]));
  const out = new Map<string | null, { label: string | null; revenue: number; customers: number }>();
  for (const x of pairs) {
    const a = amount.get(x.visitor_id);
    if (a === undefined) continue;
    const row = out.get(x.label) ?? { label: x.label, revenue: 0, customers: 0 };
    row.revenue += a;
    row.customers++;
    out.set(x.label, row);
  }
  return [...out.values()];
}

export interface BreakdownRow {
  label: string | null;
  visitors: number;
  pageviews?: number;
  revenue: number;
  customers: number;
  icon?: string | null;
  extra?: string | null;
  /** Goals only: distinct visitors who completed it in the previous period of the same length. */
  prevVisitors?: number;
  /** Pages only: average engaged time per view (ms) and average deepest scroll (%), over views that reported them. */
  engaged?: number | null;
  scroll?: number | null;
  /** Interactions (clicks, forms, errors): the kind, e.g. rage / dead / auto or start / submit / abandon. */
  kind?: string | null;
}

/** Every dimension breakdown() answers. */
export const isBreakdownDim = (dim: string) =>
  !!SESSION_DIMS[dim] || ['page', 'exit_link', 'goal', 'click', 'form', 'error'].includes(dim);

export async function breakdown(ctx: Ctx, dim: string, limit = 100): Promise<BreakdownRow[]> {
  const { db } = ctx;
  const lim = Math.max(1, Math.min(500, limit));

  if (SESSION_DIMS[dim]) {
    const col = SESSION_DIMS[dim];
    const w = sessionsWhere(ctx);
    const pay = paymentsFrom(ctx);
    // Payments need the session columns even without filters.
    const payJoin = hasFilters(ctx.filters)
      ? pay
      : {
          sql: `payments p JOIN sessions s ON s.site_id = p.site_id AND s.id = p.session_id WHERE p.site_id = ? AND p.ts >= ? AND p.ts < ?`,
          params: pay.params,
        };
    const extraCol =
      dim === 'source' ? 'MAX(s.referrer_domain)' : dim === 'region' || dim === 'city' ? 'MAX(s.country)' : 'NULL';
    const [v, r] = await db.batch([
      db
        .prepare(
          `SELECT ${col} AS label, COUNT(DISTINCT s.visitor_id) AS visitors, SUM(s.pageviews) AS pageviews, ${extraCol} AS extra
           FROM sessions s WHERE ${w.sql} GROUP BY label ORDER BY visitors DESC LIMIT ${lim}`,
        )
        .bind(...w.params),
      db
        .prepare(
          `SELECT ${col} AS label, SUM(p.amount) AS revenue,
                  COUNT(DISTINCT CASE WHEN p.kind = 'payment' THEN COALESCE(p.visitor_id, p.id) END) AS customers
           FROM ${payJoin.sql} GROUP BY label`,
        )
        .bind(...payJoin.params),
    ]);
    return merge(v.results as any[], r.results as any[]);
  }

  if (dim === 'page') {
    const f = filterSql(ctx.filters, ctx.site.id);
    const params = [ctx.site.id, ctx.range.from, ctx.range.to, ...f.params];
    const base = `FROM events e ${EVENT_SESSION} WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ? AND e.ts < ? AND ${notBot()}${f.sql}`;
    const [v, pairs, paid] = await db.batch([
      db
        .prepare(
          `SELECT e.path AS label, COUNT(DISTINCT e.visitor_id) AS visitors, COUNT(*) AS pageviews,
                  AVG(e.engaged_ms) AS engaged, AVG(e.scroll) AS scroll ${base}
           GROUP BY label ORDER BY visitors DESC LIMIT ${lim}`,
        )
        .bind(...params),
      // Revenue from customers who viewed the page during the period.
      db.prepare(`SELECT DISTINCT e.path AS label, e.visitor_id ${base}${PAYING}`).bind(...params, ctx.site.id, ctx.range.from, ctx.range.to),
      db.prepare(PAID_BY_VISITOR).bind(ctx.site.id, ctx.range.from, ctx.range.to),
    ]);
    const rows = merge(v.results as any[], revenueByLabel(pairs.results as any[], paid.results as any[]));
    const eng = new Map((v.results as any[]).map((x) => [x.label, x]));
    for (const row of rows) {
      const x = eng.get(row.label);
      row.engaged = x?.engaged == null ? null : Math.round(x.engaged);
      row.scroll = x?.scroll == null ? null : Math.round(x.scroll);
    }
    return rows;
  }

  // Interactions: which buttons get clicked (and which get rage or dead clicks), forms, JavaScript errors.
  if (dim === 'click' || dim === 'form' || dim === 'error') {
    const f = filterSql(ctx.filters, ctx.site.id);
    const res = await db
      .prepare(
        `SELECT e.name AS label, json_extract(e.props, '$.k') AS kind, COUNT(DISTINCT e.visitor_id) AS visitors, COUNT(*) AS pageviews,
                MAX(e.path) AS extra
         FROM events e ${EVENT_SESSION}
         WHERE e.site_id = ? AND e.type = ? AND e.ts >= ? AND e.ts < ? AND ${notBot()}${f.sql}
         GROUP BY label, kind ORDER BY visitors DESC LIMIT ${lim}`,
      )
      .bind(ctx.site.id, dim, ctx.range.from, ctx.range.to, ...f.params)
      .all<any>();
    return res.results.map((x) => ({
      label: x.label,
      kind: x.kind,
      visitors: x.visitors,
      pageviews: x.pageviews,
      extra: x.extra,
      revenue: 0,
      customers: 0,
    }));
  }

  if (dim === 'exit_link' || dim === 'goal') {
    const type = dim === 'goal' ? 'goal' : 'outbound';
    const f = filterSql(ctx.filters, ctx.site.id);
    const params = [ctx.site.id, type, ctx.range.from, ctx.range.to, ...f.params];
    const base = `FROM events e ${EVENT_SESSION} WHERE e.site_id = ? AND e.type = ? AND e.ts >= ? AND e.ts < ? AND ${notBot()}${f.sql}`;
    // Goals also get the previous period of the same length, so the table can show the change.
    const span = ctx.range.to - ctx.range.from;
    const prevParams = [ctx.site.id, type, ctx.range.from - span, ctx.range.from, ...f.params];
    const [v, pairs, paid, pv] = await db.batch([
      db
        .prepare(
          `SELECT e.name AS label, COUNT(DISTINCT e.visitor_id) AS visitors, COUNT(*) AS pageviews ${base}
           GROUP BY label ORDER BY visitors DESC LIMIT ${lim}`,
        )
        .bind(...params),
      db.prepare(`SELECT DISTINCT e.name AS label, e.visitor_id ${base}${PAYING}`).bind(...params, ctx.site.id, ctx.range.from, ctx.range.to),
      db.prepare(PAID_BY_VISITOR).bind(ctx.site.id, ctx.range.from, ctx.range.to),
      db
        .prepare(dim === 'goal' ? `SELECT e.name AS label, COUNT(DISTINCT e.visitor_id) AS visitors ${base} GROUP BY label` : 'SELECT NULL AS label, 0 AS visitors WHERE 0')
        .bind(...(dim === 'goal' ? prevParams : [])),
    ]);
    const rows = merge(v.results as any[], revenueByLabel(pairs.results as any[], paid.results as any[]));
    if (dim === 'goal') {
      const prev = new Map((pv.results as any[]).map((x) => [x.label, x.visitors as number]));
      for (const row of rows) row.prevVisitors = prev.get(row.label) ?? 0;
    }
    return rows;
  }

  throw new Error(`unknown dimension ${dim}`);
}

function merge(visits: any[], revenue: any[]): BreakdownRow[] {
  const rev = new Map(revenue.map((r) => [r.label, r]));
  const rows: BreakdownRow[] = visits.map((v) => ({
    label: v.label,
    visitors: v.visitors,
    pageviews: v.pageviews ?? undefined,
    revenue: rev.get(v.label)?.revenue ?? 0,
    customers: rev.get(v.label)?.customers ?? 0,
    extra: v.extra ?? null,
  }));
  // Sources that made money but had no visits in this period (paid later) still show up.
  const seen = new Set(visits.map((v) => v.label));
  for (const r of revenue) if (!seen.has(r.label)) rows.push({ label: r.label, visitors: 0, revenue: r.revenue, customers: r.customers });
  return rows;
}

/** Customers in the period, with where they came from (the "Journey" tab). */
export async function customers(ctx: Ctx) {
  const { db, site, range } = ctx;
  const f = filterSql(ctx.filters, ctx.site.id);
  const join = hasFilters(ctx.filters) ? 'JOIN' : 'LEFT JOIN';
  const res = await db
    .prepare(
      `SELECT p.id, p.ts, p.amount, p.currency, p.original_amount, p.original_currency, p.renewal, p.matched_by, p.email AS pay_email, p.name AS pay_name, p.visitor_id, p.session_id,
              v.first_seen, v.name, v.email, v.user_id,
              s.source, s.channel, s.referrer_domain, s.utm_campaign, s.ref, s.country, s.city, s.device, s.os, s.browser, s.entry_page,
              (SELECT COUNT(*) FROM sessions s2 WHERE s2.site_id = p.site_id AND s2.visitor_id = p.visitor_id AND s2.started_at <= p.ts) AS visits
       FROM payments p
       LEFT JOIN visitors v ON v.site_id = p.site_id AND v.id = p.visitor_id
       ${join} sessions s ON s.site_id = p.site_id AND s.id = p.session_id
       WHERE p.site_id = ? AND p.kind = 'payment' AND p.ts >= ? AND p.ts < ?${f.sql}
       ORDER BY p.ts DESC LIMIT 200`,
    )
    .bind(site.id, range.from, range.to, ...f.params)
    .all();
  return res.results;
}

/** What the "Users" tab can be sorted by. Only these ever reach the SQL. */
export const VISITOR_SORTS = ['last_seen', 'sessions', 'pageviews', 'duration', 'spent'] as const;
export type VisitorSort = (typeof VISITOR_SORTS)[number];

/** Visitors in the period (the "Users" tab): the 200 most recent, or the top 200 by another column. */
export async function visitors(ctx: Ctx, sort: string = 'last_seen', dir: string = 'desc', limit = 200) {
  const col: VisitorSort = (VISITOR_SORTS as readonly string[]).includes(sort) ? (sort as VisitorSort) : 'last_seen';
  const order = dir === 'asc' ? 'ASC' : 'DESC';
  const lim = Math.max(1, Math.min(1000, Math.floor(limit) || 200));
  const w = sessionsWhere(ctx);
  // Sorting by spend needs lifetime spend for every visitor before the top rows are picked: join it in once.
  const bySpent = col === 'spent';
  const payJoin = bySpent
    ? `LEFT JOIN (SELECT visitor_id, SUM(amount) AS spent FROM payments WHERE site_id = ? AND visitor_id IS NOT NULL GROUP BY visitor_id) pay
         ON pay.visitor_id = s.visitor_id`
    : '';
  const res = await ctx.db
    .prepare(
      `SELECT t.*, v.name, v.email, v.user_id, v.first_seen
       FROM (
         SELECT s.site_id, s.visitor_id, MAX(s.last_seen_at) AS last_seen, COUNT(*) AS sessions, SUM(s.pageviews) AS pageviews,
                SUM(s.duration) AS duration, s.source, s.referrer_domain, s.country, s.city, s.device, s.os, s.browser,
                ${bySpent ? 'COALESCE(MAX(pay.spent), 0)' : '0'} AS spent
         FROM sessions s ${payJoin} WHERE ${w.sql} GROUP BY s.visitor_id ORDER BY ${col} ${order}, last_seen DESC LIMIT ${lim}
       ) t LEFT JOIN visitors v ON v.site_id = t.site_id AND v.id = t.visitor_id
       ORDER BY t.${col} ${order}, t.last_seen DESC`,
    )
    .bind(...(bySpent ? [ctx.site.id] : []), ...w.params)
    .all<any>();
  const rows = res.results;
  if (col !== 'spent' && rows.length) {
    // Spend for just the rows shown (cheaper than for every visitor in the period).
    const pay = await ctx.db
      .prepare(
        `SELECT p.visitor_id, SUM(p.amount) AS spent FROM payments p
         WHERE p.site_id = ? AND p.visitor_id IN (SELECT value FROM json_each(?)) GROUP BY p.visitor_id`,
      )
      .bind(ctx.site.id, JSON.stringify(rows.map((r) => r.visitor_id)))
      .all<{ visitor_id: string; spent: number }>();
    const by = new Map(pay.results.map((p) => [p.visitor_id, p.spent]));
    for (const r of rows) r.spent = by.get(r.visitor_id) ?? 0;
  }
  return rows;
}

export interface Flow {
  steps: string[];
  sessions: number;
}

/** The most common page sequences visitors follow from the start of a visit (repeat views of a page collapse into one).
 * `entry` keeps only visits that landed on that page. */
export async function flows(ctx: Ctx, depth = 3, entry?: string, limit = 50): Promise<{ total: number; flows: Flow[] }> {
  const d = Math.max(2, Math.min(6, Math.floor(depth) || 3));
  const lim = Math.max(1, Math.min(200, Math.floor(limit) || 50));
  const w = sessionsWhere(ctx);
  const entrySql = entry ? ' AND s.entry_page = ?' : '';
  // char(31) (unit separator) joins steps: no URL path contains it.
  const res = await ctx.db
    .prepare(
      `WITH pv AS (
         SELECT e.session_id, e.path, e.ts, e.id,
                LAG(e.path) OVER (PARTITION BY e.session_id ORDER BY e.ts, e.id) AS prev
         FROM events e JOIN sessions s ON s.site_id = e.site_id AND s.id = e.session_id
         WHERE e.site_id = ? AND e.type = 'pageview' AND e.ts >= ? AND ${w.sql}${entrySql}
       ), steps AS (
         SELECT session_id, path, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY ts, id) AS rn
         FROM pv WHERE prev IS NULL OR prev <> path
       ), seq AS (
         SELECT session_id, group_concat(path, char(31)) AS flow
         FROM (SELECT session_id, path, rn FROM steps WHERE rn <= ? ORDER BY session_id, rn)
         GROUP BY session_id
       )
       SELECT flow, COUNT(*) AS sessions, SUM(COUNT(*)) OVER () AS total FROM seq GROUP BY flow ORDER BY sessions DESC, flow LIMIT ${lim}`,
    )
    .bind(ctx.site.id, ctx.range.from, ...w.params, ...(entry ? [entry] : []), d)
    .all<{ flow: string; sessions: number; total: number }>();
  return {
    total: res.results[0]?.total ?? 0,
    flows: res.results.map((r) => ({ steps: r.flow.split('\x1f'), sessions: r.sessions })),
  };
}

/** Everything one visitor did: visits, pages, clicks, payments. */
export async function visitorProfile(db: D1Database, site: Site, vid: string) {
  const [v, s, e, p] = await db.batch([
    db.prepare('SELECT * FROM visitors WHERE site_id = ? AND id = ?').bind(site.id, vid),
    db.prepare('SELECT * FROM sessions WHERE site_id = ? AND visitor_id = ? ORDER BY started_at DESC LIMIT 100').bind(site.id, vid),
    db
      .prepare('SELECT session_id, ts, type, name, path, props, engaged_ms, scroll FROM events WHERE site_id = ? AND visitor_id = ? ORDER BY ts DESC LIMIT 2000')
      .bind(site.id, vid),
    db.prepare('SELECT * FROM payments WHERE site_id = ? AND visitor_id = ? ORDER BY ts DESC').bind(site.id, vid),
  ]);
  return {
    visitor: v.results[0] ?? null,
    sessions: s.results,
    events: e.results,
    payments: p.results,
    currency: site.currency,
    decimals: currencyDecimals(site.currency),
  };
}

export interface FunnelStep {
  type: 'page' | 'goal';
  value: string; // page paths support * wildcards, e.g. /blog/*
  label?: string;
}

/** Visitors who completed each step, in order, within the period. */
export async function funnel(ctx: Ctx, steps: FunnelStep[]) {
  if (!steps.length) return [];
  const f = filterSql(ctx.filters, ctx.site.id);
  const conds: string[] = [];
  const params: unknown[] = [];
  for (const st of steps) {
    if (st.type === 'goal') {
      conds.push(`(e.type = 'goal' AND e.name = ?)`);
      params.push(st.value);
    } else {
      conds.push(`(e.type = 'pageview' AND e.path GLOB ?)`);
      params.push(st.value);
    }
  }
  const rows = (
    await ctx.db
      .prepare(
        `SELECT e.visitor_id AS v, e.ts, e.type, e.name, e.path FROM events e ${EVENT_SESSION}
         WHERE e.site_id = ? AND e.ts >= ? AND e.ts < ? AND (${conds.join(' OR ')}) AND ${notBot()}${f.sql}
         ORDER BY e.ts LIMIT 100000`,
      )
      .bind(ctx.site.id, ctx.range.from, ctx.range.to, ...params, ...f.params)
      .all<{ v: string; ts: number; type: string; name: string | null; path: string }>()
  ).results;

  const matchers = steps.map((st) => {
    if (st.type === 'goal') return (r: (typeof rows)[0]) => r.type === 'goal' && r.name === st.value;
    const re = new RegExp('^' + st.value.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    return (r: (typeof rows)[0]) => r.type === 'pageview' && re.test(r.path);
  });
  const progress = new Map<string, number>();
  for (const r of rows) {
    const at = progress.get(r.v) ?? 0;
    if (at < steps.length && matchers[at](r)) progress.set(r.v, at + 1);
  }
  const counts = steps.map(() => 0);
  for (const reached of progress.values()) for (let i = 0; i < reached; i++) counts[i]++;
  return steps.map((st, i) => ({ ...st, visitors: counts[i] }));
}

/** Everything the live globe needs: who is on the site right now, and what happened in the last 30 minutes. */
export async function realtime(db: D1Database, site: Site, now = Date.now()) {
  const ACTIVE_MS = 5 * 60_000;
  const FEED_MS = 30 * 60_000;
  const [visitors, events, payments] = await db.batch([
    db
      .prepare(
        `SELECT s.visitor_id, s.id AS session_id, s.lat, s.lon, s.country, s.region, s.city, s.device, s.browser, s.os,
                s.source, s.referrer_domain, s.exit_page AS page, s.started_at, s.last_seen_at, s.pageviews,
                v.name, v.email,
                (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.site_id = s.site_id AND p.visitor_id = s.visitor_id) AS spent
         FROM sessions s LEFT JOIN visitors v ON v.site_id = s.site_id AND v.id = s.visitor_id
         WHERE s.site_id = ? AND s.started_at > ? AND s.last_seen_at > ?
         ORDER BY s.last_seen_at DESC LIMIT 500`,
      )
      .bind(site.id, now - 6 * 3_600_000, now - ACTIVE_MS),
    db
      .prepare(
        `SELECT e.id, e.ts, e.type, e.name, e.path, e.visitor_id, s.country, s.lat, s.lon, v.name AS vname, v.email AS vemail
         FROM events e
         LEFT JOIN sessions s ON s.site_id = e.site_id AND s.id = e.session_id
         LEFT JOIN visitors v ON v.site_id = e.site_id AND v.id = e.visitor_id
         WHERE e.site_id = ? AND e.ts > ? AND e.type IN ('pageview', 'goal')
         ORDER BY e.ts DESC LIMIT 100`,
      )
      .bind(site.id, now - FEED_MS),
    db
      .prepare(
        `SELECT p.id, p.ts, p.amount, p.kind, p.visitor_id, p.name, p.email, s.country, s.lat, s.lon
         FROM payments p LEFT JOIN sessions s ON s.site_id = p.site_id AND s.id = p.session_id
         WHERE p.site_id = ? AND p.ts > ?
         ORDER BY p.ts DESC LIMIT 50`,
      )
      .bind(site.id, now - FEED_MS),
  ]);

  // One marker per visitor (their most recent visit).
  const seen = new Set<string>();
  const active = (visitors.results as any[]).filter((v) => !seen.has(v.visitor_id) && seen.add(v.visitor_id));

  const feed = [
    ...(events.results as any[]).map((e) => ({
      id: `e${e.id}`,
      ts: e.ts,
      type: e.type as 'pageview' | 'goal',
      label: e.type === 'goal' ? e.name : e.path,
      visitor_id: e.visitor_id,
      name: e.vname ?? e.vemail ?? null,
      country: e.country,
      lat: e.lat,
      lon: e.lon,
    })),
    ...(payments.results as any[]).map((p) => ({
      id: `p${p.id}`,
      ts: p.ts,
      type: (p.kind === 'refund' ? 'refund' : 'payment') as 'payment' | 'refund',
      amount: p.amount,
      visitor_id: p.visitor_id,
      name: p.name ?? p.email ?? null,
      country: p.country,
      lat: p.lat,
      lon: p.lon,
    })),
  ].sort((a, b) => b.ts - a.ts);

  return { now, currency: site.currency, decimals: currencyDecimals(site.currency), domain: site.domain, visitors: active, feed };
}

/** Sparkline sizes for the all-websites view: [range, bucket count]. Rolling windows, so no timezone maths. */
const SPARK_PERIODS: Record<string, [number, number]> = {
  '24h': [86_400_000, 24],
  '7d': [7 * 86_400_000, 28],
  '30d': [30 * 86_400_000, 30],
  '90d': [90 * 86_400_000, 45],
};

export interface SiteSpark {
  id: string;
  visitors: number;
  bots: number;
  revenue: number;
  /** The same totals over the equal span just before, for the change shown on the websites page. Left out with `withPrev` false. */
  prevVisitors?: number;
  prevRevenue?: number;
  online: number;
  series: { visitors: number; revenue: number }[];
}

/** Totals and a small visitors/revenue series for every site the user can see, in one round trip. */
/**
 * `withPrev` false skips the previous span (two more scans): the websites page asks for it when it opens or the period
 * changes, and its minute-by-minute refresh keeps the change it already shows.
 */
export async function sparklines(db: D1Database, siteIds: string[], period: string, now = Date.now(), withPrev = true): Promise<SiteSpark[]> {
  if (!siteIds.length) return [];
  // D1 allows 100 bound parameters per statement.
  if (siteIds.length > 90) {
    const chunks = [];
    for (let i = 0; i < siteIds.length; i += 90) chunks.push(sparklines(db, siteIds.slice(i, i + 90), period, now, withPrev));
    return (await Promise.all(chunks)).flat();
  }
  const [span, n] = SPARK_PERIODS[period] ?? SPARK_PERIODS['30d'];
  const width = span / n;
  const from = now - span;
  const ids = siteIds.map(() => '?').join(', ');
  const bucket = (col: string) => `MIN(${n - 1}, CAST((${col} - ${from}) / ${width} AS INTEGER))`;

  const [totals, pay, online, vs, rs, bt, prevTotals, prevPay] = await db.batch([
    db
      .prepare(`SELECT site_id, COUNT(DISTINCT visitor_id) AS v FROM sessions s WHERE site_id IN (${ids}) AND started_at >= ? AND ${notBot()} GROUP BY site_id`)
      .bind(...siteIds, from),
    db.prepare(`SELECT site_id, SUM(amount) AS r FROM payments WHERE site_id IN (${ids}) AND ts >= ? GROUP BY site_id`).bind(...siteIds, from),
    db
      .prepare(
        `SELECT site_id, COUNT(DISTINCT visitor_id) AS n FROM sessions
         WHERE site_id IN (${ids}) AND started_at > ? AND last_seen_at > ? GROUP BY site_id`,
      )
      .bind(...siteIds, now - 6 * 3_600_000, now - 5 * 60_000),
    db
      .prepare(
        `SELECT site_id, ${bucket('started_at')} AS b, COUNT(DISTINCT visitor_id) AS v FROM sessions s
         WHERE site_id IN (${ids}) AND started_at >= ? AND ${notBot()} GROUP BY site_id, b`,
      )
      .bind(...siteIds, from),
    db
      .prepare(`SELECT site_id, ${bucket('ts')} AS b, SUM(amount) AS r FROM payments WHERE site_id IN (${ids}) AND ts >= ? GROUP BY site_id, b`)
      .bind(...siteIds, from),
    db
      .prepare(`SELECT site_id, COUNT(DISTINCT visitor_id) AS n FROM sessions s WHERE site_id IN (${ids}) AND started_at >= ? AND NOT ${notBot()} GROUP BY site_id`)
      .bind(...siteIds, from),
    ...(withPrev
      ? [
          db
            .prepare(`SELECT site_id, COUNT(DISTINCT visitor_id) AS v FROM sessions s WHERE site_id IN (${ids}) AND started_at >= ? AND started_at < ? AND ${notBot()} GROUP BY site_id`)
            .bind(...siteIds, from - span, from),
          db
            .prepare(`SELECT site_id, SUM(amount) AS r FROM payments WHERE site_id IN (${ids}) AND ts >= ? AND ts < ? GROUP BY site_id`)
            .bind(...siteIds, from - span, from),
        ]
      : []),
  ]);

  const byId = (rows: unknown[], field: string) => new Map((rows as any[]).map((r) => [r.site_id, r[field] as number]));
  const v = byId(totals.results, 'v');
  const r = byId(pay.results, 'r');
  const o = byId(online.results, 'n');
  const bots = byId(bt.results, 'n');
  const pv = prevTotals && byId(prevTotals.results, 'v');
  const pr = prevPay && byId(prevPay.results, 'r');
  const out = new Map(
    siteIds.map((id) => [
      id,
      { id, visitors: v.get(id) ?? 0, bots: bots.get(id) ?? 0, revenue: r.get(id) ?? 0, ...(pv && pr && { prevVisitors: pv.get(id) ?? 0, prevRevenue: pr.get(id) ?? 0 }), online: o.get(id) ?? 0, series: Array.from({ length: n }, () => ({ visitors: 0, revenue: 0 })) },
    ]),
  );
  for (const row of vs.results as any[]) out.get(row.site_id)!.series[row.b].visitors = row.v;
  for (const row of rs.results as any[]) out.get(row.site_id)!.series[row.b].revenue = row.r;
  return [...out.values()];
}
