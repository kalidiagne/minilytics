-- A third reason in sessions.bot (see 0011_session_bot.sql):
--   'scanner': sent from Meta's network (AS32934, src/worker/lib/networks.ts), the link scanners behind Facebook,
--              Instagram and Threads posts. They run the page's JavaScript and fire page-load goals, so unlike
--              'datacenter' they are never counted as people, goals or not. Set at ingest from this release on.
--
-- Not a migration: it rewrites live rows, so it runs once by hand, after the owner's OK and a backup (AGENTS.md):
--   npx wrangler d1 export overview --remote --output ../minilytics-backups/overview-$(date +%Y%m%d-%H%M).sql
--   npx wrangler d1 execute minilytics --remote --file scripts/backfill-meta-scanners.sql
-- Undo: UPDATE sessions SET bot = NULL WHERE bot = 'scanner' (a session that was 'burst' before stays unflagged).
--
-- Backfill. The network was not stored before, so older Meta visits are found by what they leave behind: a city
-- where Cloudflare places Meta's data centers, an arrival from a Meta app (its referrer or a fb-/ig-/threads- ref),
-- and gone within 10 seconds. A real visitor from one of these towns who came from Facebook and read for 10s+ stays.
UPDATE sessions SET bot = 'scanner'
WHERE (bot IS NULL OR bot = 'burst') -- a burst session counts again once it isn't blank
  AND duration < 10000
  AND city IN ('Prineville', 'Forest City', 'Altoona', 'Fort Worth', 'Gallatin', 'Luleå', 'Clonee', 'Odense',
               'Los Lunas', 'Papillion', 'Henrico', 'New Albany', 'Eagle Mountain', 'Stanton Springs', 'DeKalb')
  AND (source IN ('Facebook', 'Instagram', 'Threads') OR ref LIKE 'fb-%' OR ref LIKE 'ig-%' OR ref LIKE 'threads-%');
