'use client';

import Link from 'next/link';
import { CATEGORIES, Filters, CategoryFilter } from '@/types/event';

interface Props {
  filters: Filters;
  onChange: (f: Filters) => void;
  totalResults: number;
  towns: string[]; // this area's towns, busiest first
}

export const NO_FILTERS: Filters = { town: 'All', category: 'All', search: '', freeOnly: false };

function chipStyle(active: boolean): React.CSSProperties {
  return active
    ? { backgroundColor: '#1C3D55', color: 'white', borderColor: '#1C3D55' }
    : { backgroundColor: 'white', color: '#1C3D55', borderColor: '#d6d3d1' };
}

export default function EventFilters({ filters, onChange, totalResults, towns }: Props) {
  const hasActiveFilters =
    filters.town !== 'All' || filters.category !== 'All' || filters.search !== '' || filters.freeOnly;

  return (
    <div className="flex flex-col gap-2.5">
      {/* Towns — one tap each. Scrolls sideways when there are many. */}
      {towns.length > 1 && (
        <div
          className="-mx-4 px-4 flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          aria-label="Filter by town"
        >
          {['All', ...towns].map(t => {
            const active = filters.town === t;
            return (
              <button
                key={t}
                type="button"
                aria-pressed={active}
                onClick={() => onChange({ ...filters, town: t })}
                className="shrink-0 text-sm font-medium rounded-full px-3.5 py-1.5 border transition-colors"
                style={chipStyle(active)}
              >
                {t === 'All' ? 'All towns' : t}
              </button>
            );
          })}
          <Link
            href="/locations"
            className="shrink-0 text-sm font-medium rounded-full px-3.5 py-1.5 border border-dashed transition-colors hover:bg-white"
            style={{ color: '#5B9BAE', borderColor: '#A8C8D4' }}
          >
            Other areas →
          </Link>
        </div>
      )}

      {/* Search + kind + free */}
      <div className="flex gap-2 flex-wrap">
        <input
          type="search"
          placeholder="Search events, venues…"
          value={filters.search}
          onChange={e => onChange({ ...filters, search: e.target.value })}
          className="flex-1 min-w-[150px] text-sm bg-white border border-stone-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-teal-400 focus:border-transparent placeholder:text-stone-400"
        />

        <select
          value={filters.category}
          onChange={e => onChange({ ...filters, category: e.target.value as CategoryFilter })}
          aria-label="Filter by kind of event"
          className="text-sm border border-stone-300 rounded-lg px-2.5 py-2 bg-white focus:outline-none focus:ring-2 focus:ring-teal-400 text-stone-700"
        >
          {CATEGORIES.map(c => (
            <option key={c} value={c}>{c === 'All' ? 'All kinds' : c}</option>
          ))}
        </select>

        {/* Tara Mode — free events only */}
        <button
          type="button"
          onClick={() => onChange({ ...filters, freeOnly: !filters.freeOnly })}
          aria-pressed={filters.freeOnly}
          title="Show only free events (Tara Mode)"
          className="text-sm rounded-lg px-2.5 py-2 font-medium border transition-colors"
          style={chipStyle(filters.freeOnly)}
        >
          🆓 Free <span className="text-[10px] font-normal opacity-70">(Tara Mode)</span>
        </button>
      </div>

      {hasActiveFilters && (
        <p className="text-xs text-stone-500 px-0.5">
          {totalResults === 0 ? 'No events match.' : `${totalResults} event${totalResults === 1 ? '' : 's'} match.`}{' '}
          <button onClick={() => onChange(NO_FILTERS)} className="font-semibold text-teal-600 hover:text-teal-800">
            Clear filters
          </button>
        </p>
      )}
    </div>
  );
}
