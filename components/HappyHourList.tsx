'use client';

import { Event } from '@/types/event';
import { formatTime } from '@/lib/events';
import { happyHourDays, groupHappyHours, VenueDeals } from '@/lib/happyHour';

const DAY_LETTERS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

function DayStrip({ days, today }: { days: number[]; today: number }) {
  if (days.length === 0) return null;
  const active = new Set(days);
  return (
    <div className="flex gap-1" aria-label="Days offered">
      {DAY_LETTERS.map((letter, idx) => {
        const on = active.has(idx);
        const isToday = idx === today;
        return (
          <span
            key={idx}
            className="w-6 h-6 flex items-center justify-center text-[11px] font-bold rounded-full"
            style={
              on
                ? {
                    backgroundColor: isToday ? '#1C3D55' : 'rgba(168,200,212,0.45)',
                    color: isToday ? 'white' : '#1C3D55',
                  }
                : { backgroundColor: '#f5f5f4', color: '#d6d3d1' }
            }
          >
            {letter}
          </span>
        );
      })}
    </div>
  );
}

function latestVerified(deals: Event[]): string | null {
  return deals.map(d => d.lastVerified ?? '').sort().pop() || null;
}

function VenueCard({ group, today }: { group: VenueDeals; today: number }) {
  const { venue, deals } = group;
  const first = deals[0];
  const allDays = Array.from(new Set(deals.flatMap(d => happyHourDays(d)))).sort((x, y) => x - y);
  const onToday = allDays.includes(today);
  const single = deals.length === 1;
  const source = deals.find(d => d.sourceLink)?.sourceLink;
  const addedBy = deals.find(d => d.submittedBy)?.submittedBy;
  const verified = latestVerified(deals);

  return (
    <article className="bg-white rounded-xl border border-stone-200 p-4 hover:border-teal-300 hover:shadow-sm transition-all">
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <h3 className="text-base font-semibold text-stone-900 leading-snug">{venue}</h3>
        <div className="flex items-center gap-2 shrink-0">
          {onToday && (
            <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-amber-100 text-amber-700">
              On today
            </span>
          )}
          <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-amber-50 text-amber-600 border border-amber-200">
            🍻 Happy Hour
          </span>
        </div>
      </div>

      {first.town && <div className="mt-1 text-sm text-stone-500">{first.town}</div>}

      <ul className={single ? 'mt-1' : 'mt-2 divide-y divide-stone-100'}>
        {deals.map(d => {
          const timeStr = [formatTime(d.startTime), formatTime(d.endTime)].filter(Boolean).join(' – ');
          const showName = !(single && /^happy hour$/i.test(d.name.trim()));
          const dealToday = !single && happyHourDays(d).includes(today);
          return (
            <li key={d.id} className={single ? '' : 'py-2 first:pt-0 last:pb-0'}>
              {showName && (
                <div className="text-sm font-semibold text-stone-800">
                  {d.name}
                  {dealToday && (
                    <span className="ml-2 text-[11px] font-semibold px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-700 align-middle">
                      Today
                    </span>
                  )}
                </div>
              )}
              {(timeStr || d.recurrenceRule) && (
                <div className="text-sm text-stone-500">
                  {timeStr && <span>{timeStr}</span>}
                  {timeStr && d.recurrenceRule && <span className="text-stone-300 mx-1">·</span>}
                  {d.recurrenceRule && <span className="font-medium text-teal-700">{d.recurrenceRule}</span>}
                </div>
              )}
              {d.description && (
                <p className="mt-0.5 text-sm text-stone-600 leading-relaxed">{d.description}</p>
              )}
            </li>
          );
        })}
      </ul>

      <div className="mt-3 flex flex-wrap items-center gap-3">
        <DayStrip days={allDays} today={today} />
        <div className="ml-auto flex items-center gap-3">
          {source && (
            <a
              href={source}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs font-semibold text-teal-600 hover:text-teal-800 transition-colors"
            >
              View source →
            </a>
          )}
        </div>
      </div>

      {(addedBy || verified) && (
        <p className="mt-1.5 text-[11px] text-stone-400">
          {addedBy && <span>Added by {addedBy}</span>}
          {addedBy && verified && <span className="mx-1">·</span>}
          {verified && <span>Verified {verified}</span>}
        </p>
      )}
    </article>
  );
}

interface Props {
  happyHours: Event[];
  submitHref: string;
  areaName?: string;
}

export default function HappyHourList({ happyHours, submitHref, areaName }: Props) {
  const today = new Date().getDay();

  if (happyHours.length === 0) {
    return (
      <div className="text-center py-12 text-stone-400">
        <p className="text-base">
          No happy hours listed{areaName ? ` around ${areaName}` : ''} yet.
        </p>
        <p className="mt-1">
          Know a good one?{' '}
          <a href={submitHref} className="text-teal-600 hover:underline font-medium">
            Submit the spot
          </a>{' '}
          — a link, a photo of the specials board, or just type it out.
        </p>
      </div>
    );
  }

  // One card per venue; venues with something on today first, then A–Z
  const runsToday = (g: VenueDeals) => g.deals.some(d => happyHourDays(d).includes(today));
  const sorted = groupHappyHours(happyHours).sort((a, b) => {
    const aToday = runsToday(a) ? 0 : 1;
    const bToday = runsToday(b) ? 0 : 1;
    if (aToday !== bToday) return aToday - bToday;
    return a.venue.localeCompare(b.venue);
  });

  return (
    <div className="flex flex-col gap-3">
      <p className="text-xs text-stone-400 px-1">
        Happy hours and specials change often — tap the source link to double-check before you go.
      </p>
      {sorted.map(g => (
        <VenueCard key={g.deals[0].id} group={g} today={today} />
      ))}
    </div>
  );
}
