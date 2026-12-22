import { Event } from '@/types/event';
import { formatTime } from '@/lib/format';
import { googleCalendarUrl } from '@/lib/calendar';

const CATEGORY_STYLES: Record<string, string> = {
  'Trivia': 'bg-blue-100 text-blue-700',
  'Live Music': 'bg-purple-100 text-purple-700',
  'Food/Drink': 'bg-emerald-100 text-emerald-700',
  'Sports/League': 'bg-orange-100 text-orange-700',
  'Market': 'bg-yellow-100 text-yellow-800',
  'Family': 'bg-pink-100 text-pink-700',
  'Comedy': 'bg-indigo-100 text-indigo-700',
  'Arts/Culture': 'bg-red-100 text-red-700',
  'Happy Hour': 'bg-amber-100 text-amber-700',
  'Other': 'bg-stone-100 text-stone-600',
};

function Chip({ children }: { children: React.ReactNode }) {
  return (
    <span className="text-xs bg-stone-50 border border-stone-200 text-stone-600 px-2 py-0.5 rounded-full">
      {children}
    </span>
  );
}

/**
 * One event = one row, always in the same shape:
 *   time · name / venue · town · category
 * Tap the row to open the details (description, cost, calendar, source).
 */
export default function EventRow({ event }: { event: Event }) {
  const start = formatTime(event.startTime);
  const end = formatTime(event.endTime);
  const where = [event.venue, event.town].filter(Boolean).join(' · ');
  const category = event.category || 'Other';
  const pill = CATEGORY_STYLES[category] ?? CATEGORY_STYLES['Other'];
  const calUrl = googleCalendarUrl(event);
  const repeats = event.isRecurring
    ? event.recurrenceRule || (event.startDate ? 'Repeats weekly' : 'Repeating event')
    : null;

  return (
    <details className="group border-b border-stone-100 last:border-b-0">
      <summary
        className={`flex items-start gap-3 px-3.5 py-3 cursor-pointer list-none [&::-webkit-details-marker]:hidden hover:bg-stone-50 transition-colors border-l-[3px] ${
          event.isRecurring ? 'border-l-transparent' : 'border-l-[#5B9BAE]'
        }`}
      >
        {/* Time */}
        <div className="w-[62px] shrink-0 pt-0.5 text-sm font-semibold tabular-nums" style={{ color: '#1C3D55' }}>
          {start || <span className="font-normal text-stone-300">—</span>}
        </div>

        {/* What + where */}
        <div className="min-w-0 flex-1">
          <h4 className="text-[15px] font-semibold text-stone-900 leading-snug">{event.name}</h4>
          {where && <p className="mt-0.5 text-sm text-stone-500 leading-snug">{where}</p>}
        </div>

        {/* Kind */}
        <div className="shrink-0 flex flex-col items-end gap-1 pt-0.5">
          <span className={`text-[11px] font-medium px-2 py-0.5 rounded-full whitespace-nowrap ${pill}`}>{category}</span>
          <span className="flex items-center gap-1 text-[11px] text-stone-400">
            {event.isRecurring ? 'Weekly' : 'One-time'}
            <svg
              width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
              className="transition-transform group-open:rotate-180"
            >
              <polyline points="6 9 12 15 18 9" />
            </svg>
          </span>
        </div>
      </summary>

      {/* Details */}
      <div className="pl-[90px] pr-3.5 pb-3.5 -mt-1 text-sm">
        {(start || repeats) && (
          <p className="text-stone-500">
            {start && <span>{end ? `${start} – ${end}` : start}</span>}
            {start && repeats && <span className="text-stone-300 mx-1.5">·</span>}
            {repeats && <span className="font-medium text-teal-700">{repeats}</span>}
          </p>
        )}

        {event.description && <p className="mt-1.5 text-stone-600 leading-relaxed">{event.description}</p>}

        {(event.cost || event.outdoor === true || event.ageFriendly === true || event.tags.length > 0) && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {event.cost && <Chip>{event.cost}</Chip>}
            {event.outdoor === true && <Chip>Outdoors</Chip>}
            {event.ageFriendly === true && <Chip>All ages</Chip>}
            {event.tags.map(tag => <Chip key={tag}>{tag}</Chip>)}
          </div>
        )}

        <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1">
          {calUrl && (
            <a href={calUrl} target="_blank" rel="noopener noreferrer"
              className="text-sm font-semibold hover:opacity-70 transition-opacity" style={{ color: '#5B9BAE' }}>
              + Add to calendar
            </a>
          )}
          {event.sourceLink && /^https?:\/\//i.test(event.sourceLink) && (
            <a href={event.sourceLink} target="_blank" rel="noopener noreferrer"
              className="text-sm font-semibold text-teal-600 hover:text-teal-800 transition-colors">
              View source →
            </a>
          )}
        </div>

        {(event.submittedBy || event.lastVerified) && (
          <p className="mt-1.5 text-[11px] text-stone-400">
            {event.submittedBy && <span>Added by {event.submittedBy}</span>}
            {event.submittedBy && event.lastVerified && <span className="mx-1">·</span>}
            {event.lastVerified && <span>Checked {event.lastVerified}</span>}
          </p>
        )}
      </div>
    </details>
  );
}
