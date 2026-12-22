'use client';

import { useEffect, useMemo, useState } from 'react';
import { Event, Filters } from '@/types/event';
import { formatEventDate } from '@/lib/format';
import { addDaysISO, holidayName, todayISO } from '@/lib/schedule';
import EventFilters, { NO_FILTERS } from './EventFilters';
import EventRow from './EventRow';
import HappyHourList from './HappyHourList';
import SubmitEventCTA from './SubmitEventCTA';

// An event counts as "paid" only if it lists a dollar amount greater than zero
// (so "Free", "$0", "Donation", and blank all survive Tara Mode).
function eventIsPaid(cost: string | null): boolean {
  const m = (cost ?? '').match(/\$\s*(\d+(?:\.\d+)?)/);
  return !!m && parseFloat(m[1]) > 0;
}

function matches(event: Event, filters: Filters): boolean {
  if (filters.town !== 'All' && event.town !== filters.town) return false;
  if (filters.category !== 'All' && event.category !== filters.category) return false;
  if (filters.freeOnly && eventIsPaid(event.cost)) return false;
  if (filters.search) {
    const q = filters.search.toLowerCase();
    const haystack = [event.name, event.venue, event.town, event.description ?? '', event.tags.join(' ')]
      .join(' ')
      .toLowerCase();
    if (!haystack.includes(q)) return false;
  }
  return true;
}

interface Props {
  dated: Event[];      // this area's dated events, soonest first
  ongoing: Event[];    // repeating events with no specific days
  happyHours: Event[];
  today: string;       // YYYY-MM-DD (Eastern) when the page was built
  submitHref?: string;
  areaName?: string;
  children?: React.ReactNode; // shown after the first day (the subscribe prompt)
}

type Tab = 'events' | 'happy-hour';

const FIRST_DAYS = 7;  // today + the next 7 days
const MORE_DAYS = 14;  // each "show more" adds two weeks

export default function EventsClient({ dated, ongoing, happyHours, today: builtToday, submitHref = '/submit', areaName, children }: Props) {
  const [tab, setTab] = useState<Tab>('events');
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [extraDays, setExtraDays] = useState(0);

  // The page may have been built a while ago — re-check "today" in the browser
  // so yesterday's events never linger and the Today label is always right.
  const [today, setToday] = useState(builtToday);
  useEffect(() => {
    const now = todayISO();
    if (now > builtToday) setToday(now);
  }, [builtToday]);

  const current = useMemo(() => dated.filter(e => (e.startDate ?? '') >= today), [dated, today]);

  // Town buttons: this area's towns, busiest first
  const towns = useMemo(() => {
    const counts = new Map<string, number>();
    [...current, ...ongoing].forEach(e => {
      const t = e.town.trim();
      if (t) counts.set(t, (counts.get(t) ?? 0) + 1);
    });
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t);
  }, [current, ongoing]);

  const hasActiveFilter =
    filters.town !== 'All' || filters.category !== 'All' || filters.search !== '' || filters.freeOnly;

  const filtered = useMemo(() => current.filter(e => matches(e, filters)), [current, filters]);
  const filteredOngoing = useMemo(() => ongoing.filter(e => matches(e, filters)), [ongoing, filters]);

  // Group by day
  const days = useMemo(() => {
    const map = new Map<string, Event[]>();
    for (const e of filtered) {
      const key = e.startDate as string;
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(e);
    }
    return Array.from(map.entries()).map(([date, events]) => ({ date, events }));
  }, [filtered]);

  // What's on screen: normally the next week (+2 weeks per "show more").
  // With a filter on, show the first days that actually have matches instead,
  // so a search never comes back looking empty when the match is next month.
  const cutoff = addDaysISO(today, FIRST_DAYS + extraDays);
  const visibleDays = hasActiveFilter
    ? days.slice(0, FIRST_DAYS + 1 + extraDays)
    : days.filter(d => d.date <= cutoff);
  const hiddenCount = days.length - visibleDays.length;

  const tomorrow = addDaysISO(today, 1);
  const dayLabel = (date: string) => (date === today ? 'Today' : date === tomorrow ? 'Tomorrow' : null);

  const hasEvents = current.length > 0 || ongoing.length > 0;

  const tabButton = (value: Tab, label: string) => {
    const active = tab === value;
    return (
      <button
        type="button"
        role="tab"
        aria-selected={active}
        onClick={() => setTab(value)}
        className="flex-1 rounded-lg px-4 py-2 text-sm font-semibold transition-colors"
        style={active ? { backgroundColor: '#1C3D55', color: 'white' } : { color: '#1C3D55' }}
      >
        {label}
      </button>
    );
  };

  return (
    <div className="flex flex-col gap-5">
      {/* Events / Happy Hour toggle */}
      <div role="tablist" aria-label="Listing type" className="flex gap-1 p-1 rounded-xl bg-white border border-stone-200">
        {tabButton('events', 'Events')}
        {tabButton('happy-hour', '🍻 Happy Hour')}
      </div>

      {tab === 'happy-hour' ? (
        <HappyHourList happyHours={happyHours} submitHref={submitHref} areaName={areaName} />
      ) : !hasEvents ? (
        <>
          <div className="text-center py-10 px-4 bg-white border border-stone-200 rounded-xl">
            <p className="text-base font-semibold" style={{ color: '#1C3D55' }}>
              Nothing listed{areaName ? ` around ${areaName}` : ''} right now.
            </p>
            <p className="mt-1 text-sm text-stone-500">
              Know a trivia night, a band, a market?{' '}
              <a href={submitHref} className="text-teal-600 hover:underline font-semibold">Add it</a> — a link or a
              photo of the flyer is all it takes.
            </p>
          </div>
          {children}
        </>
      ) : (
        <>
          <EventFilters
            filters={filters}
            onChange={f => { setFilters(f); setExtraDays(0); }}
            totalResults={filtered.length + filteredOngoing.length}
            towns={towns}
          />

          {visibleDays.length === 0 && filteredOngoing.length === 0 && (
            <div className="text-center py-10 text-stone-500 bg-white border border-stone-200 rounded-xl">
              <p>{hasActiveFilter ? 'No events match your filters.' : 'Nothing in the next week.'}</p>
              {hasActiveFilter && (
                <button onClick={() => setFilters(NO_FILTERS)} className="mt-2 text-teal-600 hover:underline text-sm font-semibold">
                  Clear filters
                </button>
              )}
            </div>
          )}

          {visibleDays.map((day, idx) => {
            const label = dayLabel(day.date);
            const holiday = holidayName(day.date);
            return (
              <div key={day.date} className="contents">
                <section aria-label={formatEventDate(day.date).full}>
                  <div className="flex items-baseline gap-2 mb-2 px-0.5">
                    <h2 className="text-lg font-bold tracking-tight" style={{ color: '#1C3D55' }}>
                      {label ?? formatEventDate(day.date).full}
                    </h2>
                    {label && <span className="text-sm text-stone-500">{formatEventDate(day.date).full}</span>}
                    <span className="ml-auto text-xs text-stone-400 tabular-nums">
                      {day.events.length} event{day.events.length === 1 ? '' : 's'}
                    </span>
                  </div>
                  {holiday && (
                    <p className="mb-2 px-3 py-2 text-xs rounded-lg bg-amber-50 border border-amber-200 text-amber-800">
                      {holiday} — weekly events often take the day off. Check with the venue before you go.
                    </p>
                  )}
                  <div className="bg-white border border-stone-200 rounded-xl overflow-hidden">
                    {day.events.map(e => <EventRow key={e.id} event={e} />)}
                  </div>
                </section>
                {idx === 0 && children}
              </div>
            );
          })}

          {hiddenCount > 0 && (
            <button
              type="button"
              onClick={() => setExtraDays(d => d + MORE_DAYS)}
              className="w-full rounded-xl border px-4 py-3 text-sm font-semibold bg-white transition-colors hover:bg-stone-50"
              style={{ color: '#1C3D55', borderColor: '#A8C8D4' }}
            >
              {hasActiveFilter ? 'Show more matches' : 'Show 2 more weeks'}
            </button>
          )}

          {/* Repeating events we can't pin to specific days */}
          {filteredOngoing.length > 0 && (
            <section aria-label="Ongoing">
              <div className="mb-2 px-0.5">
                <h2 className="text-lg font-bold tracking-tight" style={{ color: '#1C3D55' }}>Ongoing</h2>
                <p className="text-sm text-stone-500">Regular events without set days — open one for its schedule.</p>
              </div>
              <div className="bg-white border border-stone-200 rounded-xl overflow-hidden">
                {filteredOngoing.map(e => <EventRow key={e.id} event={e} />)}
              </div>
            </section>
          )}

          {visibleDays.length === 0 && children}
        </>
      )}

      <SubmitEventCTA href={submitHref} areaName={areaName} />
    </div>
  );
}
