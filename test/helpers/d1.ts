import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

/**
 * Just enough of the D1 API over node:sqlite (the same engine D1 runs) to exercise the real queries, with every
 * migration applied in order. `queries` counts statements, to check how many round trips a feature costs.
 */
export function sqliteD1() {
  const raw = new DatabaseSync(':memory:');
  for (const f of readdirSync('migrations').filter((f) => f.endsWith('.sql')).sort()) raw.exec(readFileSync(`migrations/${f}`, 'utf8'));
  const stats = { queries: 0 };
  const norm = (v: unknown) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v);
  function stmt(sql: string, args: unknown[] = []): any {
    const s = {
      sql,
      args,
      bind: (...a: unknown[]) => stmt(sql, a.map(norm)),
      all: async <T>() => {
        stats.queries++;
        const st = raw.prepare(sql);
        if (/^\s*(SELECT|WITH)/i.test(sql) || /RETURNING/i.test(sql)) return { results: st.all(...(args as any[])) as T[], success: true, meta: {} };
        const r = st.run(...(args as any[]));
        return { results: [] as T[], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
      },
      first: async <T>(col?: string) => {
        const r = (await s.all<any>()).results[0] ?? null;
        return (col && r ? r[col] : r) as T;
      },
      run: async () => s.all(),
      raw: async () => (await s.all<any>()).results.map((r: any) => Object.values(r)),
    };
    return s;
  }
  const db = {
    prepare: (sql: string) => stmt(sql),
    batch: async (list: any[]) => {
      raw.exec('BEGIN');
      try {
        const out = [];
        for (const s of list) out.push(await s.all());
        raw.exec('COMMIT');
        return out;
      } catch (e) {
        raw.exec('ROLLBACK');
        throw e;
      }
    },
    exec: async (sql: string) => raw.exec(sql),
  } as unknown as D1Database;
  return { db, raw, stats };
}

export async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text();
}

/** Minimal RFC 4180 parser, to check exports round-trip. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  const t = text.replace(/^﻿/, '');
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      if (c === '"' && t[i + 1] === '"') (cell += '"'), i++;
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') row.push(cell), (cell = '');
    else if (c === '\r' && t[i + 1] === '\n') {
      row.push(cell), rows.push(row), (row = []), (cell = ''), i++;
    } else cell += c;
  }
  if (cell || row.length) row.push(cell), rows.push(row);
  return rows;
}
