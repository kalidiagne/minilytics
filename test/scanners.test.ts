import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { isDatacenter, isScanner } from '../src/worker/lib/networks';
import { notBot } from '../src/worker/stats';

it('treats Meta as a link scanner, not a datacenter', () => {
  expect(isScanner(32934)).toBe(true);
  expect(isDatacenter(32934)).toBe(false);
  expect(isScanner(16509)).toBe(false);
  expect(isScanner(undefined)).toBe(false);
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
  db.exec(readFileSync('migrations/0012_meta_scanners.sql', 'utf8'));
  const ids = (sql: string) => db.prepare(sql).all().map((r) => r.id);
  expect(ids(`SELECT id FROM sessions WHERE bot = 'scanner' ORDER BY id`)).toEqual(['fb', 'threads']);
  expect(ids(`SELECT id FROM sessions s WHERE ${notBot()} ORDER BY id`)).toEqual(['google', 'milan', 'reader']);
});
