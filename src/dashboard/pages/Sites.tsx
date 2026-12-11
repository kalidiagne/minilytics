import { useEffect, useMemo, useRef, useState } from 'react';
import { navigate, useMe } from '../App';
import { ConnectAI } from '../components/ConnectAI';
import { Favicon } from '../components/Icons';
import { AppHeader } from '../components/AppHeader';
import { Modal } from '../components/Modal';
import { CurrencySelect, TimezoneSelect } from '../components/SiteFields';
import { Area, Bar, ComposedChart, ResponsiveContainer, YAxis } from 'recharts';
import { currencyDecimals } from '../../shared/currency';
import { api, type Site, type SiteSpark } from '../lib/api';
import { fmtMoney, fmtNumber } from '../lib/format';
import { usePref } from '../lib/prefs';
import { useApi } from '../lib/useApi';

const PERIODS = [
  { value: '24h', label: '24h' },
  { value: '7d', label: '7d' },
  { value: '30d', label: '30d' },
  { value: '90d', label: '90d' },
];
const AUTO_REFRESH_MS = 60_000;
const VIEWS = [
  { id: 'table', label: 'Table view', icon: <path d="M4 6h16M4 12h16M4 18h16" /> },
  {
    id: 'cards',
    label: 'Card view',
    icon: (
      <>
        <rect x="4" y="4" width="7" height="7" rx="1.5" />
        <rect x="13" y="4" width="7" height="7" rx="1.5" />
        <rect x="4" y="13" width="7" height="7" rx="1.5" />
        <rect x="13" y="13" width="7" height="7" rx="1.5" />
      </>
    ),
  },
] as const;

export function Sites() {
  const { me } = useMe();
  const [adding, setAdding] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [period, setPeriod] = usePref('ml_sites_period', '30d');
  const [view, setView] = usePref<'table' | 'cards'>('ml_sites_view', 'table');
  const [reloadKey, setReloadKey] = useState(0);
  // The minute-by-minute refresh skips the previous period (it barely moves, and reading it again costs as much as
  // the current one): the change shown keeps the figures from the last full load.
  const [auto, setAuto] = useState(false);
  const { data: sites, loading: loadingSites } = useApi<Site[]>('/api/sites', reloadKey);
  const { data: raw, loading: loadingSparks } = useApi<RawSpark[]>(`/api/sites-overview?period=${period}${auto ? '&prev=0' : ''}`, reloadKey);
  const lastPrev = useRef(new Map<string, Pick<SiteSpark, 'prevVisitors' | 'prevRevenue'>>());
  const sparks = useMemo<SiteSpark[] | null>(() => {
    if (!raw) return null;
    if (raw.every((s) => s.prevVisitors !== undefined)) {
      lastPrev.current = new Map(raw.map((s) => [s.id, { prevVisitors: s.prevVisitors!, prevRevenue: s.prevRevenue! }]));
      return raw as SiteSpark[];
    }
    return raw.map((s) => ({ ...s, ...(lastPrev.current.get(s.id) ?? { prevVisitors: 0, prevRevenue: 0 }) }));
  }, [raw]);
  const loading = loadingSites || loadingSparks;
  const reload = () => (setAuto(false), setReloadKey((k) => k + 1));

  // Arranging the cards: moved with the arrows, saved on Done. Sites come back from the server in the saved order.
  const [arranging, setArranging] = useState(false);
  const [order, setOrder] = useState<string[] | null>(null);
  const [orderError, setOrderError] = useState<string | null>(null);
  const shown = useMemo(() => {
    if (!sites || !order) return sites;
    const rank = new Map(order.map((id, i) => [id, i]));
    return [...sites].sort((a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9));
  }, [sites, order]);
  async function saveOrder() {
    if (!order) return setArranging(false);
    setOrderError(null);
    try {
      await api('/api/sites-order', { method: 'PUT', json: { ids: order } });
      setArranging(false);
    } catch (e) {
      setOrderError(`Couldn't save the order: ${(e as Error).message}`);
    }
  }

  useEffect(() => {
    if (sites && !sites.length) setAdding(true);
  }, [sites]);

  // Keep the numbers fresh while the page sits open.
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      setAuto(true);
      setReloadKey((k) => k + 1);
    }, AUTO_REFRESH_MS);
    return () => clearInterval(t);
  }, []);

  async function logout() {
    await api('/api/auth/logout', { method: 'POST' });
    window.dispatchEvent(new Event('ml:logout'));
  }

  const bySite = new Map(sparks?.map((s) => [s.id, s]));

  return (
    <div className="mx-auto max-w-6xl px-4 py-8 sm:py-12">
      <AppHeader>
        {me.hosted && me.user && (
          <button className="hidden items-center gap-2 rounded-xl px-2 py-1 text-sm text-stone-600 hover:bg-stone-100 sm:flex" onClick={() => navigate('/billing')} title="Plan & billing">
            {me.user.avatar ? <img src={me.user.avatar} alt="" className="h-7 w-7 rounded-full" referrerPolicy="no-referrer" /> : null}
            {me.user.email}
          </button>
        )}
        <button className="btn max-sm:h-10 max-sm:w-10 max-sm:px-0" onClick={() => navigate('/account')} title="Account: name, password, notifications">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="8" r="4" />
            <path d="M4 21a8 8 0 0 1 16 0" />
          </svg>
          <span className="max-sm:sr-only">Account</span>
        </button>
        <button className="btn max-sm:h-10 max-sm:w-10 max-sm:px-0" onClick={logout} title="Log out">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="sm:hidden" aria-hidden="true">
            <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
          </svg>
          <span className="max-sm:sr-only">Log out</span>
        </button>
        <button className="btn max-sm:h-10" onClick={() => setConnecting(true)} title="Ask Claude, ChatGPT or Cursor about your analytics">
          ✦ <span className="max-sm:hidden">Connect </span>AI
        </button>
        <button className="btn-dark max-sm:h-10" onClick={() => setAdding(true)}>
          + Add<span className="max-sm:hidden"> website</span>
        </button>
      </AppHeader>

      {sites && sites.length > 1 && <SummaryStrip sites={sites} sparks={sparks} />}

      <div className="mt-10 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">Your websites</h1>
        <div className="flex flex-wrap items-center gap-2">
          <div className="tabs">
            {PERIODS.map((p) => (
              <button key={p.value} className={`tab ${period === p.value ? 'tab-active' : ''}`} onClick={() => (setAuto(false), setPeriod(p.value))}>
                {p.label}
              </button>
            ))}
          </div>
          {/* Layout switch: icons, so it doesn't read as part of the period picker next to it. */}
          <div className="tabs" role="group" aria-label="Layout">
            {VIEWS.map((v) => (
              <button
                key={v.id}
                className={`tab flex h-8 w-9 items-center justify-center px-0 ${view === v.id ? 'tab-active' : ''}`}
                onClick={() => setView(v.id)}
                aria-label={v.label}
                aria-pressed={view === v.id}
                title={v.label}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  {v.icon}
                </svg>
              </button>
            ))}
          </div>
          {view === 'cards' && sites && sites.length > 1 && !arranging && (
            <button
              className="btn h-10 px-3"
              onClick={() => {
                setOrder(shown?.map((s) => s.id) ?? null);
                setOrderError(null);
                setArranging(true);
              }}
              title="Put the cards in the order you want"
            >
              Arrange
            </button>
          )}
          <button className="btn h-10 w-10 px-0" onClick={reload} aria-label="Refresh" title="Refresh (also every minute)">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={loading ? 'animate-spin' : ''}>
              <path d="M21 12a9 9 0 1 1-3-6.7L21 8" />
              <path d="M21 3v5h-5" />
            </svg>
          </button>
        </div>
      </div>

      {arranging && (
        <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-stone-200 bg-surface px-4 py-3">
          <p className="text-sm text-stone-600">Use the arrows on each card to move it. The table view always sorts by visitors.</p>
          <div className="flex items-center gap-2">
            <button className="btn" onClick={() => (setOrder(null), setArranging(false))}>
              Cancel
            </button>
            <button className="btn-dark" onClick={saveOrder}>
              Done
            </button>
          </div>
          {orderError && (
            <p role="alert" className="w-full text-sm text-red-600">
              {orderError}
            </p>
          )}
        </div>
      )}

      {view === 'table' && sites && sites.length > 0 && <SitesTable sites={sites} bySite={bySite} />}

      <div className={`mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-3 ${view === 'table' && sites?.length ? 'hidden' : ''}`}>
        {shown?.map((s, i) => {
          const spark = bySite.get(s.id);
          return (
            <div
              key={s.id}
              role="link"
              tabIndex={0}
              onClick={() => !arranging && navigate(`/site/${s.id}`)}
              onKeyDown={(e) => e.key === 'Enter' && !arranging && navigate(`/site/${s.id}`)}
              className={`card min-w-0 p-5 text-left transition ${arranging ? '' : 'cursor-pointer hover:border-stone-300 hover:shadow-md'}`}
            >
              <div className="flex items-center gap-3">
                <Favicon domain={s.domain} size={22} />
                <div className="min-w-0 flex-1 truncate text-sm font-semibold">{s.name}</div>
                {!!spark?.online && <Online n={spark.online} />}
                {arranging && (
                  <span className="flex shrink-0 items-center gap-0.5 text-stone-500">
                    <ArrangeArrow dir="left" label={`Move ${s.name} earlier`} disabled={i === 0} onClick={() => setOrder((o) => o && moveId(o, s.id, i - 1))} />
                    <ArrangeArrow dir="right" label={`Move ${s.name} later`} disabled={i === shown.length - 1} onClick={() => setOrder((o) => o && moveId(o, s.id, i + 1))} />
                  </span>
                )}
              </div>
              <Sparkline series={spark?.series} />
              <Totals visitors={spark?.visitors} revenue={spark ? [{ currency: s.currency, amount: spark.revenue }] : undefined} />
              {spark && <Delta cur={spark.visitors} prev={spark.prevVisitors} what="visitors" />}
            </div>
          );
        })}
        {sites && !sites.length && (
          <div className="card col-span-full p-10 text-center text-stone-500">No websites yet. Add your first one to get a tracking snippet.</div>
        )}
      </div>
      <AddSite open={adding} onClose={() => setAdding(false)} />
      <ConnectAI open={connecting} onClose={() => setConnecting(false)} />
    </div>
  );
}

/** Every site added together, above the list. Revenue is only summed within a currency. */
function SummaryStrip({ sites, sparks }: { sites: Site[]; sparks: SiteSpark[] | null }) {
  const currency = new Map(sites.map((s) => [s.id, s.currency]));
  const revenue = new Map<string, number>();
  for (const s of sparks ?? []) {
    const c = currency.get(s.id) ?? 'USD';
    revenue.set(c, (revenue.get(c) ?? 0) + s.revenue);
  }
  const paid = [...revenue].filter(([, a]) => a !== 0);
  const connected = sites.filter((s) => s.dodo_webhook_secret || s.stripe_webhook_secret || s.polar_webhook_secret || s.razorpay_webhook_secret).length;
  const visitors = sparks?.reduce((n, s) => n + s.visitors, 0) ?? 0;
  const bots = sparks?.reduce((n, s) => n + (s.bots ?? 0), 0) ?? 0;
  const top = sparks?.reduce<SiteSpark | null>((a, s) => (!a || s.visitors > a.visitors ? s : a), null);
  const topSite = sites.find((s) => s.id === top?.id);
  const online = sparks?.reduce((n, s) => n + s.online, 0) ?? 0;
  const cell = 'min-w-0 border-stone-100 px-4 py-4 sm:px-5 lg:border-r lg:last:border-r-0 max-lg:odd:border-r max-lg:[&:nth-child(-n+2)]:border-b';
  const big = 'mt-1 truncate text-2xl sm:text-[28px] font-semibold leading-tight tracking-tight';
  return (
    <div className="card mt-8 grid grid-cols-2 overflow-hidden lg:grid-cols-4">
      <div className={cell}>
        <div className="text-sm text-stone-500">Visitors, all sites</div>
        <div className={big}>{sparks ? fmtNumber(visitors) : '—'}</div>
        {sparks && <Delta cur={visitors} prev={sparks.reduce((n, s) => n + s.prevVisitors, 0)} what="visitors" />}
        {!!bots && <div className="text-xs text-stone-500">+{fmtNumber(bots)} bots filtered</div>}
      </div>
      <div className={cell}>
        <div className="text-sm text-stone-500">Revenue</div>
        <div className={big}>
          {paid.length ? paid.map(([c, a]) => fmtMoney(a, c, currencyDecimals(c), true)).join(' + ') : fmtMoney(0, sites[0]?.currency ?? 'USD', 0)}
        </div>
        <div className="text-xs text-stone-500">
          {connected} of {sites.length} sites connected
        </div>
      </div>
      <div className={cell}>
        <div className="text-sm text-stone-500">Top site</div>
        <div className={big} title={topSite?.name}>{topSite?.name ?? '—'}</div>
        {!!visitors && top && <div className="text-xs text-stone-500">{Math.round((top.visitors / visitors) * 100)}% of visitors</div>}
      </div>
      <div className={cell}>
        <div className="flex items-center gap-1.5 text-sm text-stone-500">
          Online now <span className="h-2 w-2 rounded-full bg-green-500" />
        </div>
        <div className={big}>{sparks ? online : '—'}</div>
        <div className="text-xs text-stone-500">across all sites</div>
      </div>
    </div>
  );
}

function SitesTable({ sites, bySite }: { sites: Site[]; bySite: Map<string, SiteSpark> }) {
  const rows = [...sites].sort((a, b) => (bySite.get(b.id)?.visitors ?? 0) - (bySite.get(a.id)?.visitors ?? 0));
  return (
    <div className="card mt-5 overflow-x-auto">
      <table className="w-full text-sm sm:min-w-[640px]">
        <thead>
          <tr className="text-left text-stone-500">
            <th className="px-4 py-3 font-medium sm:px-5">Website</th>
            <th className="px-3 py-3 font-medium max-sm:hidden">Trend</th>
            <th className="whitespace-nowrap px-3 py-3 text-right font-medium">Visitors<span aria-hidden="true"> ↓</span></th>
            <th className="px-4 py-3 text-right font-medium sm:px-3">Revenue</th>
            <th className="px-5 py-3 text-right font-medium max-sm:hidden">Online</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((s) => {
            const spark = bySite.get(s.id);
            const connected = !!(s.dodo_webhook_secret || s.stripe_webhook_secret || s.polar_webhook_secret || s.razorpay_webhook_secret || spark?.revenue);
            return (
              <tr key={s.id} className="cursor-pointer border-t border-stone-100 hover:bg-stone-50" onClick={() => navigate(`/site/${s.id}`)}>
                <td className="px-4 py-2.5 sm:px-5">
                  <button
                    className="flex min-w-0 max-w-[44vw] items-center gap-3 text-left text-[15px] font-semibold sm:max-w-none"
                    onClick={(e) => {
                      e.stopPropagation(); // the row navigates too
                      navigate(`/site/${s.id}`);
                    }}
                  >
                    <Favicon domain={s.domain} size={20} />
                    <span className="truncate">{s.name}</span>
                  </button>
                </td>
                <td className="px-3 py-1 max-sm:hidden">
                  <Sparkline series={spark?.series} className="h-9 w-36" />
                </td>
                <td className="px-3 py-2.5 text-right text-[15px] font-semibold tabular-nums">
                  {spark ? fmtNumber(spark.visitors) : '—'}
                  {spark && <Delta cur={spark.visitors} prev={spark.prevVisitors} what="visitors" className="block text-right font-normal" />}
                </td>
                <td className="px-4 py-2.5 text-right tabular-nums text-stone-600 sm:px-3">
                  {!spark ? '—' : connected ? fmtMoney(spark.revenue, s.currency, currencyDecimals(s.currency), true) : (
                    // $0 means connected but no payments yet; this means no payment source at all.
                    <span className="text-stone-500" title="No payment source connected">
                      <span className="max-sm:hidden">Not connected</span>
                      <span className="sm:hidden">—</span>
                    </span>
                  )}
                </td>
                <td className="px-5 py-2.5 text-right max-sm:hidden">{spark?.online ? <Online n={spark.online} /> : <span className="text-stone-500">0</span>}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Online({ n }: { n: number }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-sm text-emerald-800" title={`${n} online now`}>
      <span className="h-2 w-2 animate-pulse rounded-full bg-green-500" />
      {n}
    </span>
  );
}

function Sparkline({ series, className = 'mt-4 h-20' }: { series?: { visitors: number; revenue: number }[]; className?: string }) {
  if (!series) return <div className={`${className} animate-pulse rounded-lg bg-stone-100`} />;
  return (
    <div className={className}>
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={series} margin={{ top: 4, right: 0, bottom: 0, left: 0 }}>
          <defs>
            <linearGradient id="spark-fill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#6366f1" stopOpacity={0.25} />
              <stop offset="100%" stopColor="#6366f1" stopOpacity={0} />
            </linearGradient>
          </defs>
          <YAxis yAxisId="v" hide domain={[0, 'dataMax']} />
          <YAxis yAxisId="r" hide domain={[0, 'dataMax']} />
          <Bar yAxisId="r" dataKey="revenue" fill="#10b981" radius={[2, 2, 0, 0]} maxBarSize={6} isAnimationActive={false} />
          <Area yAxisId="v" type="monotone" dataKey="visitors" stroke="#6366f1" strokeWidth={2} fill="url(#spark-fill)" isAnimationActive={false} />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

function Totals({ visitors, revenue }: { visitors?: number; revenue?: { currency: string; amount: number }[] }) {
  const paid = revenue?.filter((r) => r.amount !== 0) ?? [];
  return (
    <div className="mt-3 text-sm text-stone-500">
      <span className="font-semibold text-ink">{visitors === undefined ? '—' : fmtNumber(visitors)}</span> visitors
      {' · '}
      <span className="font-semibold text-ink">
        {revenue === undefined ? '—' : paid.length ? paid.map((r) => fmtMoney(r.amount, r.currency, currencyDecimals(r.currency), true)).join(' + ') : fmtMoney(0, revenue[0]?.currency ?? 'USD', 0)}
      </span>{' '}
      revenue
    </div>
  );
}

function AddSite({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [domain, setDomain] = useState('');
  const [name, setName] = useState('');
  const [timezone, setTimezone] = useState(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const [currency, setCurrency] = useState('USD');
  const [error, setError] = useState('');

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    try {
      const site = await api<Site>('/api/sites', { method: 'POST', json: { domain, name, timezone, currency } });
      navigate(`/site/${site.id}/settings`);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="Add a website" width="max-w-md">
      <form onSubmit={submit} className="space-y-4">
        <div>
          <label className="label">Domain</label>
          <input className="input" placeholder="example.com" value={domain} onChange={(e) => setDomain(e.target.value)} autoFocus />
          <p className="mt-1 text-xs text-stone-500">Subdomains (app.example.com) are tracked under the same site.</p>
        </div>
        <div>
          <label className="label">Name</label>
          <input className="input" placeholder="My SaaS" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="label">Timezone</label>
            <TimezoneSelect value={timezone} onChange={setTimezone} />
          </div>
          <div>
            <label className="label">Revenue currency</label>
            <CurrencySelect value={currency} onChange={setCurrency} />
          </div>
        </div>
        {error && <p className="text-sm text-red-600">{error}</p>}
        <button className="btn-dark w-full" disabled={!domain}>
          Add website
        </button>
      </form>
    </Modal>
  );
}

type RawSpark = Omit<SiteSpark, 'prevVisitors' | 'prevRevenue'> & Partial<Pick<SiteSpark, 'prevVisitors' | 'prevRevenue'>>;

/** Change against the equal period just before. Nothing when there's nothing to compare against. */
function Delta({ cur, prev, what, className = '' }: { cur: number; prev: number; what: string; className?: string }) {
  if (!prev) return null;
  const pct = Math.round(((cur - prev) / prev) * 100);
  const up = pct >= 0;
  return (
    <span className={`text-xs tabular-nums ${up ? 'text-emerald-700' : 'text-red-600'} ${className}`} title={`${fmtNumber(prev)} ${what} in the previous period`}>
      {up ? '↑' : '↓'} {Math.abs(pct)}%<span className="sr-only"> vs previous period</span>
    </span>
  );
}

function moveId(ids: string[], id: string, to: number) {
  const from = ids.indexOf(id);
  if (from < 0 || to < 0 || to >= ids.length || from === to) return ids;
  const next = ids.filter((x) => x !== id);
  next.splice(to, 0, id);
  return next;
}

function ArrangeArrow({ dir, label, disabled, onClick }: { dir: 'left' | 'right'; label: string; disabled: boolean; onClick: () => void }) {
  return (
    <button
      className="flex h-8 w-8 items-center justify-center rounded-lg hover:bg-stone-100 hover:text-ink disabled:opacity-30 disabled:hover:bg-transparent"
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      disabled={disabled}
      aria-label={label}
      title={label}
    >
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" className={dir === 'left' ? 'rotate-180' : ''}>
        <path d="M5 12h14M13 6l6 6-6 6" />
      </svg>
    </button>
  );
}
