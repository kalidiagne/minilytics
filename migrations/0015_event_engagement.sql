-- Time on each page and how far down it the visitor scrolled. Filled on the pageview row by the tracker's
-- engaged-time pings, so NULL on pageviews recorded before this existed (or by older tracker versions).
ALTER TABLE events ADD COLUMN engaged_ms INTEGER;
-- Deepest scroll reached on that page, 0-100 (% of the page height).
ALTER TABLE events ADD COLUMN scroll INTEGER;

-- Revenue per page / goal / visitor joins payments on the visitor. Without this every visitor re-read the site's payments
-- (a 50,000-visit month took ~15 s for the Pages panel).
CREATE INDEX IF NOT EXISTS payments_visitor ON payments (site_id, visitor_id);
