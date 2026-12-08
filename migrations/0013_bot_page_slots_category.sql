-- Crawler groups (AI answers, Indexing, ...) filter bot_page_slots by category. Without this index a small group, such as
-- AI answers, still reads every page row in the date range. Covering (n included), so the table itself is not read.
CREATE INDEX IF NOT EXISTS bot_page_slots_category ON bot_page_slots (site_id, category, slot, n);
