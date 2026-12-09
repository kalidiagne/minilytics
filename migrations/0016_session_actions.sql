-- Goals a session completed right after the visitor clicked, tapped or typed on that page (the tracker sends a: 1 with them),
-- plus server-side goals (POST /api/v1/goals). A datacenter session counts as a person only when this is above 0: goals a page
-- fires on load ("shown", "viewed") and engaged time are what headless browsers and AI agents leave behind.
-- 0 on sessions recorded before this column, so their datacenter visits stay hidden (no backfill needed).
-- Numbered 0016 because 0014 and 0015 are taken on other branches.
ALTER TABLE sessions ADD COLUMN actions INTEGER NOT NULL DEFAULT 0;
