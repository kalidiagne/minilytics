import { describe, it, expect } from 'vitest';
import { pruneBotRequests, BOT_RAW_RETENTION_MS } from '../src/worker/bots';

/** Minimal D1 stand-in: one table of { id, site_id, ts } rows, understanding only the two statements pruneBotRequests runs. */
function fakeDb(rows: { id: number; site_id: string; ts: number }[], sites: string[]) {
  return {
    rows,
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind: (...a: unknown[]) => ((args = a), stmt),
        all: async () => ({ results: sites.map((id) => ({ id })) }),
        run: async () => {
          expect(sql).toContain('DELETE FROM bot_requests');
          const [site, cutoff, limit] = args as [string, number, number];
          const doomed = new Set(rows.filter((r) => r.site_id === site && r.ts < cutoff).slice(0, limit).map((r) => r.id));
          for (let i = rows.length - 1; i >= 0; i--) if (doomed.has(rows[i].id)) rows.splice(i, 1);
          return { meta: { changes: doomed.size } };
        },
      };
      return stmt;
    },
  };
}

describe('bot_requests retention', () => {
  it('deletes only raw rows older than 90 days, for every site, in batches', async () => {
    const now = Date.UTC(2026, 11, 8);
    const old = now - BOT_RAW_RETENTION_MS - 1;
    const rows = [
      ...Array.from({ length: 12_000 }, (_, i) => ({ id: i, site_id: 'a', ts: old - i })),
      { id: 20_000, site_id: 'a', ts: now - BOT_RAW_RETENTION_MS },
      { id: 20_001, site_id: 'b', ts: old },
      { id: 20_002, site_id: 'b', ts: now },
    ];
    const db = fakeDb(rows, ['a', 'b']);
    expect(await pruneBotRequests(db as unknown as D1Database, now)).toBe(12_001);
    expect(db.rows.map((r) => r.id).sort()).toEqual([20_000, 20_002]);
  });
});
