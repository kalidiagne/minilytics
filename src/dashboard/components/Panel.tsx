import { useMemo, useState, type ReactNode } from 'react';
import { useSort } from '../lib/sort';
import { ExportMenu } from './ExportMenu';
import { SortTh } from './SortTh';
import { RowsSkeleton } from './Skeleton';
import { usePref } from '../lib/prefs';
import { qs, type BreakdownRow } from '../lib/api';
import { useDash } from '../lib/context';
import { countryName, fmtDuration, fmtNumber, fmtPct } from '../lib/format';
import { useApi } from '../lib/useApi';
import { BrowserIcon, ChannelIcon, DeviceIcon, Favicon, Flag, OSIcon, SourceIcon } from './Icons';
import { Glyph } from './Glyph';
import { Modal } from './Modal';

// On a phone, focusing the search would pull up the keyboard over the list the modal just opened.
const TOUCH = typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;

export interface TabDef {
  label: string;
  dim: string;
  /** Session filter applied when a row is clicked (omit for non-filterable tabs). */
  filter?: string;
  /** Shown instead of "No data for this period". */
  empty?: ReactNode;
}

/** How each dimension's label and icon are shown. */
export function renderLabel(dim: string, row: Pick<BreakdownRow, 'label' | 'extra' | 'kind'>): ReactNode {
  const l = row.label;
  const text = (s: ReactNode) => <span className="truncate">{s}</span>;
  switch (dim) {
    case 'channel':
      return (
        <>
          <ChannelIcon channel={l} />
          {text(l)}
        </>
      );
    case 'source':
      return (
        <>
          <SourceIcon source={l} domain={row.extra} />
          {text(l ?? 'Direct/None')}
        </>
      );
    case 'country':
      return (
        <>
          <Flag cc={l} />
          {text(countryName(l))}
        </>
      );
    case 'region':
    case 'city':
      return (
        <>
          <Flag cc={row.extra ?? null} />
          {text(l ?? 'Unknown')}
        </>
      );
    case 'browser':
      return (
        <>
          <BrowserIcon name={l} />
          {text(l)}
        </>
      );
    case 'os':
      return (
        <>
          <OSIcon name={l} />
          {text(l)}
        </>
      );
    case 'device':
      return (
        <>
          <DeviceIcon name={l} />
          {text(l)}
        </>
      );
    case 'hostname':
      return (
        <>
          <Favicon domain={l} />
          {text(l)}
        </>
      );
    case 'exit_link': {
      let host: string | null = null;
      try {
        host = l ? new URL(l).hostname : null;
      } catch {}
      return (
        <>
          <Favicon domain={host} />
          {text(l?.replace(/^https?:\/\/(www\.)?/, ''))}
        </>
      );
    }
    case 'click':
    case 'form':
    case 'error':
      return (
        <>
          {row.kind && row.kind !== 'auto' && row.kind !== 'js' && <KindBadge kind={row.kind} />}
          {text(l ?? <span className="text-stone-400">(none)</span>)}
        </>
      );
    default:
      return text(l ?? <span className="text-stone-400">(none)</span>);
  }
}

const KIND_STYLE: Record<string, string> = {
  rage: 'bg-red-50 text-red-700',
  dead: 'bg-amber-50 text-amber-800',
  abandon: 'bg-amber-50 text-amber-800',
  submit: 'bg-emerald-50 text-emerald-700',
  start: 'bg-stone-100 text-stone-600',
};
const KIND_HELP: Record<string, string> = {
  rage: 'Clicked 3+ times in a row on the same spot: often something that looks clickable but is slow or broken',
  dead: 'Nothing on the page changed within 1 second of the click',
  abandon: 'Started filling in the form, then left without sending it',
  submit: 'Form sent',
  start: 'Started filling in the form',
};
export function KindBadge({ kind }: { kind: string }) {
  return (
    <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${KIND_STYLE[kind] ?? 'bg-stone-100 text-stone-600'}`} title={KIND_HELP[kind]}>
      {kind}
    </span>
  );
}

/** Same buckets as the server's DURATION_BUCKETS (stats.ts). */
const DURATION_ORDER = ['0-10s', '10-30s', '30s-1m', '1-3m', '3-10m', '10m+'];

/** Dimensions whose rows are interactions, not visits: no revenue, and the count is events. */
const INTERACTION_DIMS = new Set(['click', 'form', 'error']);
const NO_REVENUE_SORT = new Set([...INTERACTION_DIMS, 'duration']);

function Bars({ rows, dim, tab, sort, limit, onPick }: { rows: BreakdownRow[]; dim: string; tab: TabDef; sort: 'visitors' | 'revenue'; limit?: number; onPick?: (r: BreakdownRow) => void }) {
  const { money } = useDash();
  // Time-spent buckets read best in their own order (short to long).
  const sorted = useMemo(
    () =>
      dim === 'duration'
        ? [...rows].sort((a, b) => DURATION_ORDER.indexOf(a.label ?? '') - DURATION_ORDER.indexOf(b.label ?? ''))
        : [...rows].sort((a, b) => (b[sort] ?? 0) - (a[sort] ?? 0) || b.visitors - a.visitors),
    [rows, sort, dim],
  );
  const shown = limit ? sorted.slice(0, limit) : sorted;
  const maxV = Math.max(1, ...rows.map((r) => r.visitors));
  const maxR = Math.max(1, ...rows.map((r) => r.revenue));
  const hasRevenue = rows.some((r) => r.revenue > 0);

  return (
    <div className="space-y-1.5">
      {shown.map((r, i) => {
        const vw = (r.visitors / maxV) * (hasRevenue ? 62 : 100);
        const rw = hasRevenue ? (Math.max(0, r.revenue) / maxR) * 38 : 0;
        return (
          <div
            key={`${r.label}-${i}`}
            className={`group relative flex h-10 items-center rounded-xl transition-colors hover:bg-zinc-100/60 ${tab.filter ? 'cursor-pointer' : ''}`}
            onClick={() => onPick?.(r)}
          >
            {/* The bar grows from the left on first show, one row after the other. */}
            <div className="ml-bar-grow absolute inset-0 flex" style={{ animationDelay: `${i * 35}ms` }}>
              <div className="rounded-l-xl bg-indigo-50/70 transition-all group-hover:bg-indigo-100/70" style={{ width: `${vw}%`, minWidth: r.visitors ? 4 : 0 }} />
              {rw > 0 && <div className="rounded-r-xl bg-emerald-50 transition-all group-hover:bg-emerald-100/70" style={{ width: `${rw}%` }} />}
            </div>
            <div className="relative flex min-w-0 flex-1 items-center gap-2.5 px-3 text-[0.8125rem] font-medium text-zinc-800">{renderLabel(dim, r)}</div>
            <div className="relative flex shrink-0 items-center gap-3 pr-3 text-[0.8125rem] font-semibold tabular-nums text-zinc-900">
              {r.revenue !== 0 && <span className="hidden text-xs font-medium text-emerald-600 group-hover:inline">{money(r.revenue)}</span>}
              {sort === 'revenue' ? money(r.revenue, true) : fmtNumber(r.visitors)}
              {tab.filter && (
                // Slides in on hover: the row filters the dashboard when clicked.
                <span className="-ml-3 flex w-0 shrink-0 justify-end overflow-hidden text-zinc-400 opacity-0 transition-all duration-200 group-hover:ml-0 group-hover:w-3.5 group-hover:opacity-100" aria-hidden>
                  <Glyph name="arrowRight" size={14} className="shrink-0" />
                </span>
              )}
            </div>
            <div className="pointer-events-none absolute left-1/2 top-full z-30 mt-1 hidden w-60 -translate-x-1/2 rounded-xl bg-ink px-3 py-2 text-xs text-paper shadow-lg group-hover:block">
              <div className="mb-1 truncate font-medium">{r.label ?? '(none)'}</div>
              <div className="flex justify-between"><span className="text-stone-400">Visitors</span>{fmtNumber(r.visitors)}</div>
              {r.pageviews !== undefined && dim === 'page' && <div className="flex justify-between"><span className="text-stone-400">Pageviews</span>{fmtNumber(r.pageviews)}</div>}
              {dim === 'page' && r.engaged != null && <div className="flex justify-between"><span className="text-stone-400">Avg time on page</span>{fmtDuration(r.engaged)}</div>}
              {dim === 'page' && r.scroll != null && <div className="flex justify-between"><span className="text-stone-400">Avg scroll</span>{r.scroll}%</div>}
              {INTERACTION_DIMS.has(dim) && r.pageviews !== undefined && <div className="flex justify-between"><span className="text-stone-400">Times</span>{fmtNumber(r.pageviews)}</div>}
              {INTERACTION_DIMS.has(dim) && r.extra && <div className="flex justify-between gap-2"><span className="text-stone-400">Page</span><span className="truncate">{r.extra}</span></div>}
              <div className="flex justify-between"><span className="text-stone-400">Revenue</span>{money(r.revenue)}</div>
              <div className="flex justify-between"><span className="text-stone-400">Customers</span>{r.customers}</div>
              <div className="flex justify-between"><span className="text-stone-400">Conversion</span>{r.visitors ? fmtPct(r.customers / r.visitors, 1) : '—'}</div>
              {tab.filter && <div className="mt-1 text-stone-400">Click to filter</div>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function Panel({ tabs }: { tabs: TabDef[] }) {
  const { site, base, shared, q, reloadKey, addFilter, money } = useDash();
  const [saved, setActive] = usePref(`ml_tab_${tabs[0].dim}`, tabs[0].dim);
  const active = tabs.some((t) => t.dim === saved) ? saved : tabs[0].dim;
  const [sort, setSort] = usePref<'visitors' | 'revenue'>(`ml_sort_${tabs[0].dim}`, 'visitors');
  const [details, setDetails] = useState(false);
  const [search, setSearch] = useState('');
  const tab = tabs.find((t) => t.dim === active)!;
  const { data, loading, error } = useApi<BreakdownRow[]>(`${base}/breakdown?${qs(q, { dim: active })}`, reloadKey);

  const pick = (r: BreakdownRow) => {
    if (!tab.filter) return;
    setDetails(false);
    addFilter(tab.filter, r.label ?? '');
  };

  const filtered = (data ?? []).filter((r) => !search || (r.label ?? '').toLowerCase().includes(search.toLowerCase()));

  return (
    <div className="card flex min-w-0 flex-col p-3 lg:min-h-[560px]">
      <div className="flex items-center justify-between gap-2 pb-3">
        <div className="tabs min-w-0 overflow-x-auto">
          {tabs.map((t) => (
            <button key={t.dim} className={`tab whitespace-nowrap ${t.dim === active ? 'tab-active' : ''}`} onClick={() => setActive(t.dim)}>
              {t.label}
            </button>
          ))}
        </div>
        {/* Interactions earn nothing and time-spent buckets keep their own order: no revenue sort there. */}
        {!NO_REVENUE_SORT.has(active) && (
          <button
            className="flex shrink-0 items-center gap-1.5 px-2 text-xs font-semibold text-zinc-600 hover:text-zinc-900 transition-colors"
            onClick={() => setSort((s) => (s === 'visitors' ? 'revenue' : 'visitors'))}
            title="Sort by visitors or revenue"
          >
            <span>{sort === 'visitors' ? 'Visitors' : 'Revenue'}</span>
            <span className="text-zinc-400">↕</span>
          </button>
        )}
      </div>
      <div className={`flex-1 transition-opacity duration-300 ${loading && data ? 'opacity-50' : ''}`}>
        {error && <p className="p-3 text-xs text-red-600">{error}</p>}
        {!data && !error && <RowsSkeleton rows={7} />}
        {data && data.length === 0 && <p className="p-6 text-center text-xs text-zinc-400">{tab.empty ?? 'No data for this period'}</p>}
        {data && <Bars rows={data} dim={active} tab={tab} sort={NO_REVENUE_SORT.has(active) ? 'visitors' : sort} limit={10} onPick={pick} />}
      </div>
      {data && data.length > 0 && data.length <= 10 && (
        <button className="mx-auto mt-3 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-400 hover:text-zinc-800 transition-colors" onClick={() => setDetails(true)}>
          Details →
        </button>
      )}
      {data && data.length > 10 && (
        <button className="mx-auto mt-4 flex items-center gap-1.5 text-[0.6875rem] font-semibold uppercase tracking-wider text-zinc-400 hover:text-zinc-800 transition-colors" onClick={() => setDetails(true)}>
          Show all ({data.length}) →
        </button>
      )}
      <Modal open={details} onClose={() => setDetails(false)} title={tab.label} width="max-w-3xl">
        <div className="mb-4 flex items-center gap-2">
          <input className="input" placeholder="Search…" value={search} onChange={(e) => setSearch(e.target.value)} autoFocus={!TOUCH} />
          {!shared && <ExportMenu siteId={site.id} q={q} items={[{ label: tab.label, params: { kind: 'breakdown', dim: active } }]} className="shrink-0" />}
        </div>
        <DetailsTable rows={filtered} dim={active} tab={tab} money={money} onPick={pick} />
      </Modal>
    </div>
  );
}

/** The "Show all" table: every column sortable from its header. */
function DetailsTable({
  rows,
  dim,
  tab,
  money,
  onPick,
}: {
  rows: BreakdownRow[];
  dim: string;
  tab: TabDef;
  money: (minor: number, compact?: boolean) => string;
  onPick: (r: BreakdownRow) => void;
}) {
  const interactions = INTERACTION_DIMS.has(dim);
  const page = dim === 'page';
  const { sorted, sort, toggle } = useSort(rows, { key: 'visitors', dir: 'desc' }, (r, k) =>
    k === 'conv' ? (r.visitors ? r.customers / r.visitors : null) : k === 'rpv' ? (r.visitors ? r.revenue / r.visitors : null) : (r as any)[k],
  );
  const th = (label: string, col: string, text?: boolean) => (
    <SortTh label={label} col={col} sort={sort} onSort={toggle} text={text} align={text ? 'left' : 'right'} className="pb-2" />
  );
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead>
          <tr className="border-b border-zinc-100 text-zinc-400">
            {th(tab.label, 'label', true)}
            {interactions && th('Kind', 'kind', true)}
            {th('Visitors', 'visitors')}
            {(page || interactions) && th(interactions ? 'Times' : 'Views', 'pageviews')}
            {page && th('Avg time', 'engaged')}
            {page && th('Scroll', 'scroll')}
            {interactions && th('Page', 'extra', true)}
            {!interactions && th('Revenue', 'revenue')}
            {!interactions && th('Conv.', 'conv')}
            {!interactions && th('Rev/visitor', 'rpv')}
          </tr>
        </thead>
        <tbody>
          {sorted.map((r, i) => (
            <tr key={i} className={`border-b border-zinc-50 transition-colors ${tab.filter ? 'cursor-pointer hover:bg-zinc-50/80' : ''}`} onClick={() => onPick(r)}>
              <td className="max-w-[320px] py-2.5 font-medium text-zinc-800">
                <div className="flex min-w-0 items-center gap-2">{renderLabel(dim, interactions ? { ...r, kind: null } : r)}</div>
              </td>
              {interactions && <td className="py-2.5">{r.kind ? <KindBadge kind={r.kind} /> : null}</td>}
              <td className="py-2.5 text-right font-medium text-zinc-600">{fmtNumber(r.visitors)}</td>
              {(page || interactions) && <td className="py-2.5 text-right text-zinc-500">{fmtNumber(r.pageviews ?? 0)}</td>}
              {page && <td className="py-2.5 text-right text-zinc-500">{r.engaged == null ? '—' : fmtDuration(r.engaged)}</td>}
              {page && <td className="py-2.5 text-right text-zinc-500">{r.scroll == null ? '—' : `${r.scroll}%`}</td>}
              {interactions && <td className="max-w-[200px] truncate py-2.5 text-zinc-500">{r.extra}</td>}
              {!interactions && <td className="py-2.5 text-right font-semibold text-emerald-600">{money(r.revenue)}</td>}
              {!interactions && <td className="py-2.5 text-right text-zinc-500">{r.visitors ? fmtPct(r.customers / r.visitors, 1) : '—'}</td>}
              {!interactions && <td className="py-2.5 text-right text-zinc-500">{r.visitors ? money(r.revenue / r.visitors) : '—'}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
