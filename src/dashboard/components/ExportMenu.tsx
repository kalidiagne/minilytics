import { useEffect, useRef, useState } from 'react';
import { qs, type Query } from '../lib/api';

export interface ExportItem {
  label: string;
  hint?: string;
  params: Record<string, string | number>;
}

/** "Export CSV" button. Each item downloads the matching CSV for the current period and filters. */
export function ExportMenu({ siteId, q, items, className = '' }: { siteId: string; q: Query; items: ExportItem[]; className?: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent) {
        if (e.key !== 'Escape') return;
        setOpen(false);
        button.current?.focus();
      } else if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);
  const href = (p: ExportItem['params']) => `/api/sites/${siteId}/export?${qs(q, p)}`;
  if (items.length === 1) {
    return (
      <a className={`btn py-1.5 text-xs ${className}`} href={href(items[0].params)} download title="Download as CSV (up to 250,000 rows)">
        Export CSV
      </a>
    );
  }
  return (
    <div className={`relative ${className}`} ref={ref}>
      <button ref={button} type="button" className="btn py-1.5 text-xs" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        Export CSV ▾
      </button>
      {open && (
        <div className="absolute right-0 z-30 mt-1 w-64 rounded-xl border border-stone-200 bg-surface p-1 shadow-lg">
          {items.map((it) => (
            <a
              key={it.label}
              className="block rounded-lg px-3 py-2 text-sm hover:bg-stone-50"
              href={href(it.params)}
              download
              onClick={() => setOpen(false)}
            >
              <div className="font-medium">{it.label}</div>
              {it.hint && <div className="text-xs text-stone-500">{it.hint}</div>}
            </a>
          ))}
          <p className="px-3 pb-1 pt-2 text-[11px] text-stone-400">Current period and filters · up to 250,000 rows</p>
        </div>
      )}
    </div>
  );
}
