import type { ReactNode } from 'react';
import type { Dir } from '../lib/sort';

/** A table header cell that sorts its column. */
export function SortTh({
  label,
  col,
  sort,
  onSort,
  text,
  align = 'right',
  className = '',
}: {
  label: ReactNode;
  col: string;
  sort: { key: string; dir: Dir };
  onSort: (col: string, text?: boolean) => void;
  /** Text column: starts A-Z instead of biggest first. */
  text?: boolean;
  align?: 'left' | 'right';
  className?: string;
}) {
  const active = sort.key === col;
  return (
    <th
      scope="col"
      className={`font-medium ${align === 'right' ? 'text-right' : 'text-left'} ${className}`}
      aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
    >
      <button
        type="button"
        className={`inline-flex items-center gap-1 whitespace-nowrap transition-colors hover:text-stone-900 ${active ? 'text-stone-800' : ''}`}
        onClick={() => onSort(col, text)}
      >
        {label}
        <span className={`text-[10px] ${active ? '' : 'text-stone-300'}`} aria-hidden="true">
          {active ? (sort.dir === 'asc' ? '▲' : '▼') : '↕'}
        </span>
      </button>
    </th>
  );
}
