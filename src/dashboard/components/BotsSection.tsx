import { useEffect, useRef, useState } from 'react';
import type { Overview } from '../lib/api';
import { fmtNumber } from '../lib/format';
import { BotAnalytics } from './BotAnalytics';

/** Everything that isn't a person, in one place: sessions left out of the visitor numbers, and crawler requests. */
export function BotsSection({ bots, ready }: { bots: Overview['bots'] | undefined; ready: boolean }) {
  const [tab, setTab] = useState<'filtered' | 'crawlers' | null>(null);
  const filtered = bots?.visitors ?? 0;
  const active = tab ?? (filtered ? 'filtered' : 'crawlers');
  // The crawler panel is the heaviest query on the page: wait until the overview has picked the tab (or failed),
  // and until the section is near the screen, before loading it.
  const ref = useRef<HTMLElement>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    if (seen || !ref.current) return;
    if (typeof IntersectionObserver === 'undefined') return setSeen(true);
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setSeen(true), { rootMargin: '400px' });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [seen]);

  return (
    <section ref={ref} className="card p-4 sm:px-5" aria-label="Bots">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h3 className="font-semibold">Bots</h3>
          <div className="tabs max-w-full overflow-x-auto">
            <button className={`tab whitespace-nowrap ${active === 'filtered' ? 'tab-active' : ''}`} onClick={() => setTab('filtered')}>
              Filtered from visitors <span className="tabular-nums text-stone-500">{fmtNumber(filtered)}</span>
            </button>
            <button className={`tab ${active === 'crawlers' ? 'tab-active' : ''}`} onClick={() => setTab('crawlers')}>
              Crawlers
            </button>
          </div>
        </div>
        <span className="text-sm text-stone-500">Never counted in visitors, goals or revenue</span>
      </div>

      {active === 'crawlers' &&
        (ready && seen ? <BotAnalytics embedded /> : <p role="status" className="p-12 text-center text-sm text-stone-500">Loading crawler traffic…</p>)}
      {active === 'filtered' &&
        (!filtered ? (
          <p className="rounded-xl bg-stone-50 px-4 py-3 text-sm text-stone-600">No bot visits filtered in this period.</p>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            <Stat label="Burst" value={bots!.burst} note="Blank one-page visits arriving 3+ a minute" />
            <Stat label="Datacenter" value={bots!.datacenter} note="Cloud networks, no click or key press before a goal" />
            <Stat label="Link scanners" value={bots!.scanner} note="Meta checking links posted on Facebook, Instagram, Threads" />
            <Stat label="Headless" value={bots!.headless} note="Desktop Linux Chrome, one page under 10s (relabelled by hand)" />
            <div className="min-w-0 rounded-xl border border-stone-100 p-4">
              <div className="text-sm text-stone-500">Pages they landed on</div>
              <ul className="mt-1 space-y-0.5 text-sm">
                {bots!.pages.map((p) => (
                  <li key={p.label ?? ''} className="flex justify-between gap-3">
                    <span className="min-w-0 truncate" title={p.label ?? undefined}>{p.label ?? '(unknown)'}</span>
                    <span className="font-medium tabular-nums">{fmtNumber(p.n)}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        ))}
    </section>
  );
}

function Stat({ label, value, note }: { label: string; value: number; note: string }) {
  return (
    <div className="rounded-xl border border-stone-100 p-4">
      <div className="text-sm text-stone-500">{label}</div>
      <div className="text-2xl font-semibold tabular-nums">{fmtNumber(value)}</div>
      <div className="mt-1 text-sm text-stone-600">{note}</div>
    </div>
  );
}
