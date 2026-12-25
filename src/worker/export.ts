import { currencyDecimals } from './payments';
import { breakdown, flows, isBreakdownDim, notBot, sessionsWhere, filterSql, type Ctx } from './stats';

/** Stop here so one export can't use up the request's query budget or run for minutes. Narrow the dates for more. */
export const MAX_EXPORT_ROWS = 250_000;
const PAGE = 2_000;

export const EXPORT_KINDS = ['sessions', 'events', 'paths', 'visitors', 'breakdown', 'flows'] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number];

/**
 * One CSV cell (RFC 4180). Text starting with = + - @ (or a tab / carriage return) is prefixed with ' so spreadsheet
 * apps don't run it as a formula: page paths, goal names and click labels all come from visitors' browsers.
 */
export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const csvRow = (cells: unknown[]) => cells.map(csvCell).join(',') + '\r\n';

const iso = (ms: number | null | undefined) => (ms == null ? '' : new Date(ms).toISOString());
const secs = (ms: number | null | undefined) => (ms == null ? null : Math.round(ms / 100) / 10);

type Page = { header?: string[]; rows: unknown[][]; done: boolean };
type Pager = () => Promise<Page>;

const SESSION_COLS = [
  'id', 'visitor_id', 'started_at', 'last_seen_at', 'duration', 'pageviews', 'goals', 'hostname', 'entry_page', 'exit_page',
  'referrer', 'referrer_domain', 'source', 'channel', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'ref', 'country', 'region', 'city', 'browser', 'os', 'device',
] as const;

/** Visits in the period, oldest first, walking (started_at, id) so each page is one indexed range read. */
function sessionsPager(ctx: Ctx): Pager {
  let after: [number, string] | null = null;
  return async () => {
    const w = sessionsWhere(ctx);
    const cursor = after ? ' AND (s.started_at > ? OR (s.started_at = ? AND s.id > ?))' : '';
    const res = await ctx.db
      .prepare(`SELECT ${SESSION_COLS.map((c) => 's.' + c).join(', ')} FROM sessions s WHERE ${w.sql}${cursor} ORDER BY s.started_at, s.id LIMIT ${PAGE}`)
      .bind(...w.params, ...(after ? [after[0], after[0], after[1]] : []))
      .all<any>();
    const rows = res.results;
    if (rows.length) after = [rows[rows.length - 1].started_at, rows[rows.length - 1].id];
    return {
      header: [...SESSION_COLS.map((c) => (c === 'id' ? 'session_id' : c === 'duration' ? 'engaged_s' : c))],
      rows: rows.map((r) =>
        SESSION_COLS.map((c) => (c === 'started_at' || c === 'last_seen_at' ? iso(r[c]) : c === 'duration' ? secs(r[c]) : r[c])),
      ),
      done: rows.length < PAGE,
    };
  };
}

/** Where each event's visit came from, appended after the event's own columns so scripts reading the older layout still work. */
export const EVENT_VISIT_COLS = ['channel', 'source', 'referrer', 'utm_source', 'utm_medium', 'utm_campaign', 'country', 'device', 'ref'] as const;

/** Every recorded event (pageviews, goals, outbound links, clicks, forms, errors), oldest first, each with its visit's
 * source. Walks (ts, id) so each page continues the events_site_time index where the last one stopped instead of
 * re-reading the period. */
function eventsPager(ctx: Ctx): Pager {
  let after: [number, number] | null = null;
  return async () => {
    const f = filterSql(ctx.filters, ctx.site.id);
    const cursor = after ? ' AND (e.ts > ? OR (e.ts = ? AND e.id > ?))' : '';
    const res = await ctx.db
      .prepare(
        `SELECT e.id, e.ts, e.session_id, e.visitor_id, e.type, e.name, e.path, e.engaged_ms, e.scroll, e.props,
                ${EVENT_VISIT_COLS.map((c) => 's.' + c).join(', ')}
         FROM events e JOIN sessions s ON s.site_id = e.site_id AND s.id = e.session_id
         WHERE e.site_id = ? AND e.ts >= ? AND e.ts < ?${cursor} AND ${notBot()}${f.sql}
         ORDER BY e.ts, e.id LIMIT ${PAGE}`,
      )
      .bind(ctx.site.id, ctx.range.from, ctx.range.to, ...(after ? [after[0], after[0], after[1]] : []), ...f.params)
      .all<any>();
    const rows = res.results;
    if (rows.length) after = [rows[rows.length - 1].ts, rows[rows.length - 1].id];
    return {
      header: ['time', 'session_id', 'visitor_id', 'type', 'name', 'path', 'engaged_s', 'scroll_pct', 'props', ...EVENT_VISIT_COLS],
      rows: rows.map((r) => [iso(r.ts), r.session_id, r.visitor_id, r.type, r.name, r.path, secs(r.engaged_ms), r.scroll, r.props,
        ...EVENT_VISIT_COLS.map((c) => r[c])]),
      done: rows.length < PAGE,
    };
  };
}

/** One row per visit with the path it took: "/ > /pricing > goal:signup > /checkout". */
function pathsPager(ctx: Ctx): Pager {
  let after: [number, string] | null = null;
  const size = PAGE;
  return async () => {
    const w = sessionsWhere(ctx);
    const cursor = after ? ' AND (s.started_at > ? OR (s.started_at = ? AND s.id > ?))' : '';
    const params = [...w.params, ...(after ? [after[0], after[0], after[1]] : [])];
    const pageSql = `SELECT s.id FROM sessions s WHERE ${w.sql}${cursor} ORDER BY s.started_at, s.id LIMIT ${size}`;
    const [sess, evs] = await ctx.db.batch<any>([
      ctx.db
        .prepare(
          `SELECT s.id, s.visitor_id, s.started_at, s.duration, s.pageviews, s.goals, s.source, s.channel, s.utm_campaign,
                  s.country, s.device, s.browser, s.entry_page, s.exit_page
           FROM sessions s WHERE ${w.sql}${cursor} ORDER BY s.started_at, s.id LIMIT ${size}`,
        )
        .bind(...params),
      ctx.db
        .prepare(
          `SELECT session_id, type, name, path, engaged_ms FROM events
           WHERE site_id = ? AND session_id IN (${pageSql}) AND type IN ('pageview', 'goal', 'outbound', 'form')
           ORDER BY session_id, ts, id`,
        )
        .bind(ctx.site.id, ...params),
    ]);
    const rows = sess.results;
    if (rows.length) after = [rows[rows.length - 1].started_at, rows[rows.length - 1].id];
    const steps = new Map<string, string[]>();
    const last = new Map<string, { type: string; path: string }>();
    for (const e of evs.results) {
      const list = steps.get(e.session_id) ?? [];
      const label =
        e.type === 'pageview'
          ? e.path + (e.engaged_ms ? ` (${Math.round(e.engaged_ms / 1000)}s)` : '')
          : e.type === 'goal'
            ? `goal:${e.name}`
            : e.type === 'form'
              ? `form:${e.name}`
              : `exit:${e.name}`;
      // A reload of the same page is one step; it keeps the later view's time (pings credit the latest view).
      const prev = last.get(e.session_id);
      if (e.type === 'pageview' && prev && prev.type === 'pageview' && prev.path === e.path) {
        if (e.engaged_ms) list[list.length - 1] = label;
      } else list.push(label);
      last.set(e.session_id, e);
      steps.set(e.session_id, list);
    }
    return {
      header: ['session_id', 'visitor_id', 'started_at', 'engaged_s', 'pageviews', 'goals', 'source', 'channel', 'campaign',
        'country', 'device', 'browser', 'entry_page', 'exit_page', 'steps', 'path'],
      rows: rows.map((r) => {
        const st = steps.get(r.id) ?? [];
        return [r.id, r.visitor_id, iso(r.started_at), secs(r.duration), r.pageviews, r.goals, r.source, r.channel, r.utm_campaign,
          r.country, r.device, r.browser, r.entry_page, r.exit_page, st.length, st.join(' > ')];
      }),
      done: rows.length < size,
    };
  };
}

/** One row per visitor seen in the period, walking visitor ids in order (the sessions_visitor index). */
function visitorsPager(ctx: Ctx): Pager {
  let after = '';
  return async () => {
    const w = sessionsWhere(ctx);
    const res = await ctx.db
      .prepare(
        `SELECT t.*, v.name, v.email, v.user_id, v.first_seen,
                (SELECT COALESCE(SUM(p.amount), 0) FROM payments p WHERE p.site_id = t.site_id AND p.visitor_id = t.visitor_id) AS spent
         FROM (
           SELECT s.site_id, s.visitor_id, MIN(s.started_at) AS first_visit, MAX(s.last_seen_at) AS last_seen, COUNT(*) AS sessions,
                  SUM(s.pageviews) AS pageviews, SUM(s.duration) AS duration, SUM(s.goals) AS goals,
                  MIN(s.source) AS source, MIN(s.country) AS country, MIN(s.device) AS device
           FROM sessions s WHERE ${w.sql} AND s.visitor_id > ? GROUP BY s.visitor_id ORDER BY s.visitor_id LIMIT ${PAGE}
         ) t LEFT JOIN visitors v ON v.site_id = t.site_id AND v.id = t.visitor_id
         ORDER BY t.visitor_id`,
      )
      .bind(...w.params, after)
      .all<any>();
    const rows = res.results;
    if (rows.length) after = rows[rows.length - 1].visitor_id;
    return {
      header: ['visitor_id', 'name', 'email', 'user_id', 'first_seen', 'first_visit_in_period', 'last_seen', 'sessions', 'pageviews',
        'engaged_s', 'goals', 'spent', 'source', 'country', 'device'],
      rows: rows.map((r) => [r.visitor_id, r.name, r.email, r.user_id, iso(r.first_seen), iso(r.first_visit), iso(r.last_seen),
        r.sessions, r.pageviews, secs(r.duration), r.goals, r.spent / 10 ** currencyDecimals(ctx.site.currency), r.source, r.country, r.device]),
      done: rows.length < PAGE,
    };
  };
}

function onceOnly(load: () => Promise<Omit<Page, 'done'>>): Pager {
  return async () => ({ ...(await load()), done: true });
}

export interface ExportOptions {
  kind: string;
  dim?: string;
  depth?: number;
  entry?: string;
}

/** Where a CSV export comes from. Throws on an unknown kind or dimension. */
export function exportPager(ctx: Ctx, o: ExportOptions): Pager {
  switch (o.kind as ExportKind) {
    case 'sessions':
      return sessionsPager(ctx);
    case 'events':
      return eventsPager(ctx);
    case 'paths':
      return pathsPager(ctx);
    case 'visitors':
      return visitorsPager(ctx);
    case 'breakdown': {
      const dim = o.dim ?? 'source';
      // Checked now, so the request gets a 400 instead of a download that breaks after it started.
      if (!isBreakdownDim(dim)) throw new Error(`unknown dimension ${dim}`);
      return onceOnly(async () => {
        const rows = await breakdown(ctx, dim, 500);
        const money = (n: number) => n / 10 ** currencyDecimals(ctx.site.currency);
        return {
          header: [dim, 'visitors', 'views_or_events', 'revenue', 'customers', 'conversion', 'avg_engaged_s', 'avg_scroll_pct', 'kind', 'extra'],
          rows: rows.map((r) => [r.label, r.visitors, r.pageviews ?? null, money(r.revenue), r.customers,
            r.visitors ? Math.round((r.customers / r.visitors) * 10000) / 10000 : null, secs(r.engaged), r.scroll ?? null, r.kind ?? null, r.extra ?? null]),
        };
      });
    }
    case 'flows':
      return onceOnly(async () => {
        const f = await flows(ctx, o.depth ?? 4, o.entry, 200);
        return {
          header: ['rank', 'sessions', 'share', 'steps', 'path'],
          rows: f.flows.map((x, i) => [i + 1, x.sessions, f.total ? Math.round((x.sessions / f.total) * 10000) / 10000 : 0, x.steps.length, x.steps.join(' > ')]),
        };
      });
    default:
      throw new Error(`unknown export ${o.kind}`);
  }
}

/** The CSV as a stream: one page of rows is read from D1 only when the previous one has been sent. */
export function csvStream(pager: Pager, maxRows = MAX_EXPORT_ROWS): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  let sent = 0;
  let headerDone = false;
  let finished = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished) return controller.close();
      try {
        const page = await pager();
        let out = '';
        // Byte-order mark so Excel opens UTF-8 (accented cities, emoji in labels) correctly.
        if (!headerDone) out += '﻿' + csvRow(page.header ?? []);
        headerDone = true;
        const room = maxRows - sent;
        const rows = page.rows.length > room ? page.rows.slice(0, room) : page.rows;
        for (const r of rows) out += csvRow(r);
        sent += rows.length;
        if (out) controller.enqueue(enc.encode(out));
        if (page.done || sent >= maxRows || !page.rows.length) {
          finished = true;
          controller.close();
        }
      } catch (e) {
        controller.error(e);
      }
    },
  });
}
