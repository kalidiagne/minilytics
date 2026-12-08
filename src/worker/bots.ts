import type { Context } from 'hono';
import { getSite, type AppEnv, type Site } from './env';
import { siteOwnerActive } from './auth';
import { belongsTo, normalizePath } from './collect';
import { isBot } from './lib/ua';
import { bucketLabels, bucketSql, tzOffset, resolveRange } from './lib/time';

/** User-agent claims only; this does not verify crawler ownership.
 * OpenAI: https://developers.openai.com/api/docs/bots
 * Anthropic: https://privacy.claude.com/en/articles/8896518
 */
export function classifyBot(ua: string): { bot: string; category: string } | null {
  const rules: [RegExp, string, string][] = [
    [/ChatGPT-User/i, 'ChatGPT-User', 'AI assistant'],
    [/Claude-User/i, 'Claude-User', 'AI assistant'],
    [/Perplexity-User/i, 'Perplexity-User', 'AI assistant'],
    [/GPTBot/i, 'GPTBot', 'AI training'],
    [/ClaudeBot/i, 'ClaudeBot', 'AI training'],
    [/Bytespider/i, 'Bytespider', 'AI training'],
    [/OAI-SearchBot/i, 'OAI-SearchBot', 'AI search'],
    [/Claude-SearchBot/i, 'Claude-SearchBot', 'AI search'],
    [/PerplexityBot/i, 'PerplexityBot', 'AI search'],
    [/Googlebot/i, 'Googlebot', 'Search engine'],
    [/bingbot/i, 'Bingbot', 'Search engine'],
    [/DuckDuckBot/i, 'DuckDuckBot', 'Search engine'],
    [/Baiduspider/i, 'Baiduspider', 'Search engine'],
    [/YandexBot/i, 'YandexBot', 'Search engine'],
    [/facebookexternalhit|Twitterbot|LinkedInBot|Slackbot|Discordbot|TelegramBot|WhatsApp/i, 'Link preview', 'Preview'],
    [/AhrefsBot|SemrushBot|MJ12bot|DotBot/i, 'SEO crawler', 'SEO'],
  ];
  const rule = rules.find(([re]) => re.test(ua));
  if (rule) return { bot: rule[1], category: rule[2] };
  return ua && isBot(ua) ? { bot: 'Other bot', category: 'Other' } : null;
}

/** Paths that are not pages: API calls, build assets, images and fonts. Bots probe them, but they
 * crowd the Pages view. robots.txt, sitemaps, feeds, llms.txt and /.well-known stay: they show what crawlers read.
 * ponytail: fixed list; make it a per-site setting if a site wants its API crawls counted. */
const NOISE_PATH = /^\/(api|_next|static|assets)\/|\.(js|mjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf)$/i;
export function isNoisePath(path: string): boolean {
  return NOISE_PATH.test(path);
}

export async function collectBot(c: Context<AppEnv>) {
  const key = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
  if (!key) return c.json({ error: 'Invalid API key' }, 401);
  const keyed = await c.env.DB.prepare('SELECT id FROM sites WHERE api_key = ?').bind(key).first<Pick<Site, 'id'>>();
  if (!keyed) return c.json({ error: 'Invalid API key' }, 401);
  const site = await getSite(c.env.DB, keyed.id);
  if (!site || !siteOwnerActive(c.env, site)) return c.body(null, 202);
  const raw = await c.req.text();
  if (raw.length > 4096) return c.json({ error: 'Payload too large' }, 413);
  let b: { url?: unknown; user_agent?: unknown };
  try { b = JSON.parse(raw); } catch { return c.json({ error: 'Invalid JSON' }, 400); }
  if (!b || typeof b.url !== 'string' || typeof b.user_agent !== 'string' || b.user_agent.length > 1024)
    return c.json({ error: 'Expected url and user_agent strings' }, 400);
  let url: URL;
  try { url = new URL(b.url); } catch { return c.json({ error: 'Invalid URL' }, 400); }
  if (!/^https?:$/.test(url.protocol) || !belongsTo(url.hostname, site.domain))
    return c.json({ error: 'URL must belong to this site' }, 403);
  const bot = classifyBot(b.user_agent);
  if (!bot || isNoisePath(url.pathname)) return c.body(null, 202);
  const ts = Date.now();
  const slot = ts - (ts % BOT_SLOT_MS);
  const path = normalizePath(url.pathname);
  const db = c.env.DB;
  await db.batch([
    db.prepare('INSERT INTO bot_requests (site_id, ts, bot, category, hostname, path) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(site.id, ts, bot.bot, bot.category, url.hostname, path),
    db.prepare('INSERT INTO bot_slots (site_id, slot, bot, category, n) VALUES (?, ?, ?, ?, 1) ON CONFLICT DO UPDATE SET n = n + 1')
      .bind(site.id, slot, bot.bot, bot.category),
    db.prepare(`INSERT INTO bot_page_slots (site_id, slot, bot, category, hostname, path, n) VALUES (?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT DO UPDATE SET n = n + 1`).bind(site.id, slot, bot.bot, bot.category, url.hostname, path),
  ]);
  return c.body(null, 202);
}

/** Size of a rollup slot in bot_slots / bot_page_slots (migrations/0012_bot_rollups.sql). Exact for whole- and half-hour timezones;
 * in a :45 timezone (Asia/Kathmandu, Pacific/Chatham) up to 15 minutes at a bucket edge land in the neighbouring bucket. */
export const BOT_SLOT_MS = 30 * 60_000;
/** How long a crawler stats response is served from the edge cache. Crawler data is not live, and a manual reload bypasses it. */
const BOT_CACHE_S = 60;

export async function botStats(c: Context<AppEnv>) {
  const site = c.get('site');
  // Edge cache, keyed by site, its timezone (bucket labels depend on it) and the full query. Access was already checked for this site.
  const cache = typeof caches !== 'undefined' ? (caches as unknown as { default: Cache }).default : null;
  const key = new Request(`https://bot-stats.cache/${site.id}/${encodeURIComponent(site.timezone)}?${new URL(c.req.url).searchParams}`);
  const hit = await cache?.match(key);
  if (hit) return new Response(hit.body, { headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store', 'x-cache': 'HIT' } });

  const range = resolveRange(c.req.query(), site.timezone, site.created_at);
  // Rollups hold slot starts: a slot is in range if it starts in it, so the first partial slot of a rolling range counts whole.
  const baseParams: (string | number)[] = [site.id, range.from - (range.from % BOT_SLOT_MS), range.to];
  // The crawler group (bot_group) and the bot/page picks (bot_names, page_paths) are kept apart: the page picker lists
  // every page of the group, whatever is picked.
  let groupSql = '';
  const groupParams: string[] = [];
  let pickSql = '';
  const pickParams: string[] = [];
  let byPage = false;
  for (const [query, column] of [['bot_names', 'bot'], ['page_paths', 'path']] as const) {
    const raw = c.req.query(query);
    if (raw === undefined) continue;
    let values: unknown;
    try { values = JSON.parse(raw); } catch { return c.json({ error: 'Invalid bot filters' }, 400); }
    if (!Array.isArray(values) || values.length > 100 || values.some(v => typeof v !== 'string' || v.length > 500))
      return c.json({ error: 'Invalid bot filters' }, 400);
    if (column === 'path') byPage = true;
    if (!values.length) pickSql += ' AND 0';
    else {
      pickSql += ` AND ${column} IN (SELECT value FROM json_each(?))`;
      pickParams.push(JSON.stringify(values));
    }
  }
  const categories: Record<string, string[]> = {
    answers: ['AI assistant'], indexing: ['AI search', 'Search engine'], training: ['AI training'], other: ['Other', 'SEO', 'Preview'],
  };
  const category = c.req.query('bot_group');
  if (category) {
    if (!Object.hasOwn(categories, category)) return c.json({ error: 'Invalid bot category' }, 400);
    groupSql = ` AND category IN (${categories[category].map(() => '?').join(',')})`;
    groupParams.push(...categories[category]);
  }
  const base = 'site_id = ? AND slot >= ? AND slot < ?';
  const where = base + groupSql + pickSql;
  const params = [...baseParams, ...groupParams, ...pickParams];
  // Crawler-level numbers come from the small per-crawler rollup unless a page filter needs the per-page one.
  const counts = byPage ? 'bot_page_slots' : 'bot_slots';
  const db = c.env.DB;
  const totalSql = `SELECT COALESCE(SUM(n), 0) AS requests, COUNT(DISTINCT bot) AS bots FROM ${counts} WHERE ${where}`;
  const botsSql = `SELECT bot, category, SUM(n) AS requests FROM ${counts} WHERE ${where} GROUP BY bot, category ORDER BY requests DESC, bot LIMIT 100`;

  let body: string;
  if (c.req.query('summary')) {
    // Group counts and the crawler picker only: two reads of the small per-crawler rollup.
    const [total, bots] = await db.batch([db.prepare(totalSql).bind(...params), db.prepare(botsSql).bind(...params)]);
    body = JSON.stringify({ range, total: total.results[0], bots: bots.results });
  } else {
    const offset = tzOffset(site.timezone, range.to);
    const bucket = bucketSql('slot', range.granularity, offset);
    const pagesSql = (w: string) => `SELECT path, SUM(n) AS requests FROM bot_page_slots WHERE ${w} GROUP BY path ORDER BY requests DESC, path LIMIT 100`;
    const [total, bots, pages, recent, traffic, groupPages] = await db.batch([
      db.prepare(totalSql).bind(...params),
      db.prepare(botsSql).bind(...params),
      db.prepare(pagesSql(where)).bind(...params),
      // Raw rows, but only from the newest 30 matching slots on: those hold at least 30 requests, so the index range stays short.
      db.prepare(`SELECT ts, bot, category, hostname, path FROM bot_requests
        WHERE site_id = ? AND ts >= ? AND ts < ?${groupSql}${pickSql}
          AND ts >= COALESCE((SELECT MIN(slot) FROM (SELECT slot FROM ${counts} WHERE ${where} ORDER BY slot DESC LIMIT 30)), 0)
        ORDER BY ts DESC, id DESC LIMIT 30`).bind(site.id, range.from, range.to, ...groupParams, ...pickParams, ...params),
      db.prepare(`SELECT ${bucket} AS bucket, bot, category, SUM(n) AS requests FROM ${counts} WHERE ${where} GROUP BY bucket, bot, category ORDER BY bucket`).bind(...params),
      // The page picker's list: the group's top pages, ignoring the picks. Without picks that is the pages query itself.
      pickSql ? db.prepare(pagesSql(base + groupSql)).bind(...baseParams, ...groupParams) : db.prepare('SELECT 1 WHERE 0'),
    ]);
    // The page chart covers the top 100 pages, which the pages query above already found (same order and limit).
    const top = (pages.results as { path: string }[]).map(p => p.path);
    const pageTraffic = top.length
      ? (await db.prepare(`SELECT ${bucket} AS bucket, path, SUM(n) AS requests FROM bot_page_slots
          WHERE ${where} AND path IN (SELECT value FROM json_each(?)) GROUP BY bucket, path ORDER BY bucket`).bind(...params, JSON.stringify(top)).all()).results
      : [];
    body = JSON.stringify({ range, labels: bucketLabels(range, offset), pageTraffic, traffic: traffic.results,
      total: total.results[0], bots: bots.results, pages: pages.results, pageOptions: pickSql ? groupPages.results : pages.results,
      recent: recent.results });
  }
  if (cache) c.executionCtx.waitUntil(cache.put(key, new Response(body, { headers: { 'content-type': 'application/json', 'cache-control': `max-age=${BOT_CACHE_S}` } })));
  return new Response(body, { headers: { 'content-type': 'application/json', 'cache-control': 'private, no-store', 'x-cache': 'MISS' } });
}

/** Raw crawler requests are kept this long. The rollups (bot_slots, bot_page_slots) are kept, so charts and totals for older
 * ranges still work; only the "recent requests" list and scripts/rebuild-bot-rollups.sql read raw rows. */
export const BOT_RAW_RETENTION_MS = 90 * 86_400_000;
const PRUNE_BATCH = 5000;
/** Per site per run, so one cron invocation stays short; a large backlog clears over a few days. */
const PRUNE_MAX_BATCHES = 40;

/** Delete raw bot_requests older than the retention window, site by site so each delete uses the (site_id, ts) index.
 * Runs from the daily cron. Returns how many rows were deleted. */
export async function pruneBotRequests(db: D1Database, now = Date.now()): Promise<number> {
  const cutoff = now - BOT_RAW_RETENTION_MS;
  const sites = (await db.prepare('SELECT id FROM sites').all<{ id: string }>()).results;
  let deleted = 0;
  for (const { id } of sites) {
    for (let i = 0; i < PRUNE_MAX_BATCHES; i++) {
      const r = await db
        .prepare('DELETE FROM bot_requests WHERE id IN (SELECT id FROM bot_requests WHERE site_id = ? AND ts < ? LIMIT ?)')
        .bind(id, cutoff, PRUNE_BATCH)
        .run();
      deleted += r.meta.changes ?? 0;
      if ((r.meta.changes ?? 0) < PRUNE_BATCH) break;
    }
  }
  return deleted;
}
