-- Second relabel, 6 Dec 2026 (owner's OK). Two kinds of bot that ingest let through, both on Make a Fourth only:
--
-- 1. 'scanner': Meta link scanners that arrived with no referrer (scripts/backfill-meta-scanners.sql only matched
--    ones that came from a Meta app). Same Meta data-center towns, gone within 10 s, one page, recorded before
--    ingest started reading the network (AS32934) on 5 Dec. 11 sessions on 26-28 Nov, at the social posts' times.
--
-- 2. 'headless' (new reason, see src/worker/stats.ts): Chrome on desktop Linux, one page, under 10 s. Not from a
--    cloud network Minilytics knows (so not 'datacenter'): residential proxies and headless browsers, often with a
--    Google referrer. They run the page's JavaScript, so they fire page-load goals, and some send engaged_30s with
--    0 s on the clock (timers run fast). On 6 Dec every unflagged Linux desktop session on the site matched (38, none
--    longer than 4 s). Like 'scanner', never counted, goals or not.
--
-- Not a migration: it rewrites live rows, so it runs once by hand after a backup (AGENTS.md):
--   npx wrangler d1 export overview --remote --output ../minilytics-backups/overview-$(date +%Y%m%d-%H%M).sql
--   npx wrangler d1 execute minilytics --remote --file scripts/backfill-headless-and-direct-scanners.sql
-- Backup taken before the 6 Dec run: ../minilytics-backups/overview-20261206-0120.sql
-- Undo: UPDATE sessions SET bot = NULL WHERE site_id = '4b340r272831471s' AND bot = 'headless';
--       (1) can't be told apart from scanners ingest flagged on 5 Dec by a WHERE clause: restore those 11 from the backup.
UPDATE sessions SET bot = 'scanner'
WHERE site_id = '4b340r272831471s' AND bot IS NULL
  AND duration < 10000 AND pageviews <= 1 AND referrer IS NULL
  AND started_at < 1796515200000 -- 6 Dec 00:00 UTC; ingest flags AS32934 itself since 5 Dec
  AND city IN ('Prineville', 'Forest City', 'Altoona', 'Fort Worth', 'Gallatin', 'Luleå', 'Clonee', 'Odense',
               'Los Lunas', 'Papillion', 'Henrico', 'New Albany', 'Eagle Mountain', 'Stanton Springs', 'DeKalb');

UPDATE sessions SET bot = 'headless'
WHERE site_id = '4b340r272831471s' AND bot IS NULL
  AND os = 'Linux' AND device = 'Desktop' AND browser = 'Chrome'
  AND duration < 10000 AND pageviews <= 1;
