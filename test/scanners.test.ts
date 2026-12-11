import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { isDatacenter, isScanner } from '../src/worker/lib/networks';
import { notBot } from '../src/worker/stats';

it('treats Meta as a link scanner, not a datacenter', () => {
  expect(isScanner(32934)).toBe(true);
  // botReason checks scanners first, but a network in both lists would still be a mistake: datacenter visits with a
  // goal count as people, scanner visits never do.
  expect(isDatacenter(32934)).toBe(false);
  expect(isScanner(16509)).toBe(false);
  expect(isScanner(undefined)).toBe(false);
});

it('treats the China cloud networks headless scrapers use as datacenters', () => {
  // Huawei, Alibaba and Tencent each run a mainland and an international network; scrapers came from both.
  for (const asn of [55990, 136907, 45102, 37963, 132203, 45090]) expect(isDatacenter(asn)).toBe(true);
  expect(isScanner(55990)).toBe(false);
});

// Runs the real SQL against SQLite, the engine behind D1.
it('backfills Meta scanner visits and never counts them, goals or not', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE sessions (id TEXT, duration INTEGER, pageviews INTEGER, goals INTEGER, referrer TEXT,
    utm_source TEXT, city TEXT, source TEXT, ref TEXT, bot TEXT)`);
  const add = (id: string, city: string, source: string | null, ref: string | null, duration = 0, goals = 0, bot: string | null = null) =>
    db.prepare('INSERT INTO sessions VALUES (?, ?, 1, ?, NULL, NULL, ?, ?, ?, ?)').run(id, duration, goals, city, source, ref, bot);
  add('fb', 'Prineville', 'Facebook', null, 0, 1); // a scanner that fired a page-load goal
  add('threads', 'Luleå', null, 'threads-q-1128');
  add('reader', 'Fort Worth', 'Facebook', null, 45_000); // a person in a data-center town who read
  add('google', 'Altoona', 'Google', null); // not from a Meta app
  add('milan', 'Milan', 'Facebook', 'fb-q-1129'); // a person who tapped a post
  add('dc', 'Prineville', 'Facebook', null, 0, 0, 'datacenter'); // already flagged: left as is
  add('burst', 'Clonee', 'Facebook', null, 0, 1, 'burst'); // a burst that fired a goal: counted until the backfill
  db.exec(readFileSync('scripts/backfill-meta-scanners.sql', 'utf8'));
  db.exec(readFileSync('migrations/0016_session_actions.sql', 'utf8')); // notBot() reads actions
  const ids = (sql: string) => db.prepare(sql).all().map((r) => r.id);
  expect(ids(`SELECT id FROM sessions WHERE bot = 'scanner' ORDER BY id`)).toEqual(['burst', 'fb', 'threads']);
  expect(ids(`SELECT id FROM sessions s WHERE ${notBot()} ORDER BY id`)).toEqual(['google', 'milan', 'reader']);
});

it('relabels Meta scanners with no referrer and headless Linux visits, and never counts them', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE sessions (id TEXT, site_id TEXT, started_at INTEGER, duration INTEGER, pageviews INTEGER, goals INTEGER,
    referrer TEXT, utm_source TEXT, city TEXT, os TEXT, device TEXT, browser TEXT, bot TEXT)`);
  const SITE = '4b340r272831471s';
  const NOV = 1795800000000; // 28 Nov 2026
  const add = (id: string, o: { site?: string; at?: number; d?: number; pv?: number; g?: number; ref?: string; city?: string; os?: string; device?: string; browser?: string; bot?: string }) =>
    db
      .prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)')
      .run(id, o.site ?? SITE, o.at ?? NOV, o.d ?? 0, o.pv ?? 1, o.g ?? 0, o.ref ?? null, o.city ?? 'Paris', o.os ?? 'Android', o.device ?? 'Mobile', o.browser ?? 'Chrome', o.bot ?? null);
  add('meta', { city: 'Prineville', g: 2 }); // page-load goals, no referrer
  add('meta-late', { city: 'Prineville', at: 1796600000000 }); // after ingest reads the network: left to ingest
  add('worth-reader', { city: 'Fort Worth', d: 40_000, pv: 3 }); // a person in a data-center town
  add('linux', { os: 'Linux', device: 'Desktop', g: 2, ref: 'https://www.google.com/' });
  add('linux-reader', { os: 'Linux', device: 'Desktop', d: 60_000, pv: 4 });
  add('firefox-linux', { os: 'Linux', device: 'Desktop', browser: 'Firefox' });
  add('other-site', { site: 'x', os: 'Linux', device: 'Desktop' });
  add('dc', { os: 'Linux', device: 'Desktop', bot: 'datacenter' }); // already flagged: left as is
  db.exec(readFileSync('scripts/backfill-headless-and-direct-scanners.sql', 'utf8'));
  db.exec(readFileSync('migrations/0016_session_actions.sql', 'utf8')); // notBot() reads actions
  const ids = (sql: string) => db.prepare(sql).all().map((r) => r.id);
  expect(ids(`SELECT id FROM sessions WHERE bot = 'scanner'`)).toEqual(['meta']);
  expect(ids(`SELECT id FROM sessions WHERE bot = 'headless'`)).toEqual(['linux']);
  expect(ids(`SELECT id FROM sessions s WHERE ${notBot()} ORDER BY id`)).toEqual(['firefox-linux', 'linux-reader', 'meta-late', 'other-site', 'worth-reader']);
});
