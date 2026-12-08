-- Crawler counts rolled up into 30-minute slots, so the Crawlers panel reads a few thousand rows instead of every raw request.
-- bot_requests keeps the raw rows (the "recent requests" list still reads it); collectBot writes all three tables.
-- 30 minutes keeps half-hour timezones (India, parts of Australia) exact at day boundaries.

-- Per crawler: totals, crawler list and traffic chart when no page filter is set.
CREATE TABLE IF NOT EXISTS bot_slots (
  site_id TEXT NOT NULL,
  slot INTEGER NOT NULL,
  bot TEXT NOT NULL,
  category TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, slot, bot, category)
) WITHOUT ROWID;

-- Per crawler and page: the pages list, page chart, and anything filtered by page.
CREATE TABLE IF NOT EXISTS bot_page_slots (
  site_id TEXT NOT NULL,
  slot INTEGER NOT NULL,
  bot TEXT NOT NULL,
  category TEXT NOT NULL,
  hostname TEXT NOT NULL,
  path TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, slot, path, hostname, bot, category)
) WITHOUT ROWID;

-- Backfill from the raw rows. Additive only: bot_requests is not changed.
INSERT OR IGNORE INTO bot_slots (site_id, slot, bot, category, n)
  SELECT site_id, ts - ts % 1800000, bot, category, COUNT(*) FROM bot_requests GROUP BY 1, 2, 3, 4;
INSERT OR IGNORE INTO bot_page_slots (site_id, slot, bot, category, hostname, path, n)
  SELECT site_id, ts - ts % 1800000, bot, category, hostname, path, COUNT(*) FROM bot_requests GROUP BY 1, 2, 3, 4, 5, 6;
