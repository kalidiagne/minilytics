-- Recompute the crawler rollups (bot_slots, bot_page_slots) from raw bot_requests for the last 6 hours.
-- Safe to re-run: each slot's count is replaced by the raw count, never added to.
-- Use it after deploying migrations/0012_bot_rollups.sql, to pick up hits the previous worker wrote between the
-- migration's backfill and the new worker going live. Widen the window (21600000 ms) if that gap was longer.
--   npx wrangler d1 execute minilytics --remote --file scripts/rebuild-bot-rollups.sql
INSERT INTO bot_slots (site_id, slot, bot, category, n)
  SELECT site_id, ts - ts % 1800000, bot, category, COUNT(*) FROM bot_requests
  WHERE ts >= (CAST(strftime('%s', 'now') AS INTEGER) * 1000 - 21600000) / 1800000 * 1800000
  GROUP BY 1, 2, 3, 4
  ON CONFLICT DO UPDATE SET n = excluded.n;
INSERT INTO bot_page_slots (site_id, slot, bot, category, hostname, path, n)
  SELECT site_id, ts - ts % 1800000, bot, category, hostname, path, COUNT(*) FROM bot_requests
  WHERE ts >= (CAST(strftime('%s', 'now') AS INTEGER) * 1000 - 21600000) / 1800000 * 1800000
  GROUP BY 1, 2, 3, 4, 5, 6
  ON CONFLICT DO UPDATE SET n = excluded.n;
