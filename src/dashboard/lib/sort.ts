import { useMemo, useState } from 'react';

export type Dir = 'asc' | 'desc';

/** Compare for a table column: numbers by value, text alphabetically (case-insensitive), empty cells always last. */
export function compareValues(a: unknown, b: unknown, dir: Dir): number {
  const ea = a === null || a === undefined || a === '';
  const eb = b === null || b === undefined || b === '';
  if (ea || eb) return ea && eb ? 0 : ea ? 1 : -1;
  const r = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), undefined, { sensitivity: 'base', numeric: true });
  return dir === 'asc' ? r : -r;
}

/** Sorts rows on the client by a column picked from the table header. Clicking the active column flips the direction;
 * a new column starts descending for numbers (biggest first) and ascending for text. */
export function useSort<T>(rows: T[], initial: { key: string; dir: Dir }, value: (row: T, key: string) => unknown = (r, k) => (r as any)[k]) {
  const [sort, setSort] = useState(initial);
  const sorted = useMemo(() => {
    const idx = rows.map((r, i) => [r, i] as const);
    // Stable: equal values keep the server's order.
    idx.sort((x, y) => compareValues(value(x[0], sort.key), value(y[0], sort.key), sort.dir) || x[1] - y[1]);
    return idx.map((x) => x[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, sort.key, sort.dir]);
  const toggle = (key: string, text = false) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: text ? 'asc' : 'desc' }));
  return { sorted, sort, toggle, setSort };
}
