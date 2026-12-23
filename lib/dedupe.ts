import { Event } from '@/types/event';
import { hubForEvent } from '@/lib/locations';

// ─────────────────────────────────────────────────────────────────────────
// Duplicate merging.
//
// The same event often arrives worded slightly differently each time a
// venue's page is read ("Trivia", "Trivia Night", "WEDNESDAYS: Trivia").
// Two listings are treated as the same event when they share an area, a date
// and a venue, their times don't conflict, and their names say the same thing.
// ─────────────────────────────────────────────────────────────────────────

const STOP = new Set([
  'the', 'a', 'an', 'at', 'with', 'and', 'of', 'in', 'on', 'for', 'to', 'by',
  'live', 'weekly', 'every', 'night', 'nights', 'hosted', 'featuring', 'feat', 'ft', 'presents',
  'day', 'days', 'week',
  'sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday',
  'sundays', 'mondays', 'tuesdays', 'wednesdays', 'thursdays', 'fridays', 'saturdays',
]);

function norm(s: string | null | undefined): string {
  return (s ?? '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

/** "WEDNESDAYS: Trivia" → "Trivia" — drop a shouted day-of-week prefix. */
export function cleanName(name: string): string {
  return name.replace(/^\s*(sun|mon|tues?|wed(nes)?|thu(rs)?|fri|sat(ur)?)days?\s*[:\-–—]\s*/i, '').trim() || name.trim();
}

function nameTokens(name: string): Set<string> {
  const all = norm(cleanName(name)).split(' ').filter(Boolean);
  const kept = all.filter(t => !STOP.has(t));
  return new Set(kept.length > 0 ? kept : all);
}

function isSubset(a: Set<string>, b: Set<string>): boolean {
  let all = true;
  a.forEach(t => { if (!b.has(t)) all = false; });
  return all;
}

function namesMatch(a: Event, b: Event): boolean {
  const ta = nameTokens(a.name);
  const tb = nameTokens(b.name);
  const [small, big] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
  if (small.size === 0) return false;

  if (isSubset(small, big)) {
    // A one-word name ("Music") is too vague to merge on its own — it must
    // also be the same kind of event or start at the same minute
    // ("Live Music" ≠ "Music Bingo", but "Brunch" 10 AM = "Brunch & Live Music" 10 AM).
    if (small.size >= 2 || small.size === big.size) return true;
    const sameClock = !!a.startTime && a.startTime === b.startTime;
    return sameClock || norm(a.category) === norm(b.category);
  }

  let shared = 0;
  small.forEach(t => { if (big.has(t)) shared++; });
  const union = ta.size + tb.size - shared;
  return shared / union >= 0.5;
}

// "Walt & Whitman Brewing" = "Walt and Whitman Brewing Company"
function normVenue(v: string | null | undefined): string {
  return norm(v).replace(/\b(and|the)\b/g, ' ').replace(/\s+/g, ' ').trim();
}

function venuesMatch(a: Event, b: Event): boolean {
  const va = normVenue(a.venue);
  const vb = normVenue(b.venue);
  if (!va || !vb) return va === vb;
  return va === vb || va.startsWith(vb + ' ') || vb.startsWith(va + ' ');
}

function timesCompatible(a: Event, b: Event): boolean {
  const ta = (a.startTime ?? '').trim();
  const tb = (b.startTime ?? '').trim();
  return !ta || !tb || ta === tb;
}

function sameEvent(a: Event, b: Event): boolean {
  return venuesMatch(a, b) && timesCompatible(a, b) && namesMatch(a, b);
}

/** Higher = the better listing to keep as the face of a merged group. */
function quality(e: Event): number {
  return (
    (e.startTime ? 4 : 0) +
    (e.description ? 2 : 0) +
    (e.sourceLink ? 1 : 0) +
    (cleanName(e.name) === e.name.trim() ? 1 : 0) +
    Math.min(nameTokens(e.name).size, 4) * 0.1
  );
}

function mergeGroup(group: Event[]): Event {
  const best = group.reduce((a, b) => (quality(b) > quality(a) ? b : a));
  const pick = <K extends keyof Event>(k: K): Event[K] =>
    best[k] || (group.find(e => e[k])?.[k] ?? best[k]);
  return {
    ...best,
    name: cleanName(best.name),
    startTime: pick('startTime'),
    endTime: best.startTime ? best.endTime : pick('endTime'),
    description: pick('description'),
    cost: pick('cost'),
    sourceLink: pick('sourceLink'),
    // If any copy says it repeats, it repeats
    isRecurring: group.some(e => e.isRecurring),
    recurrenceRule: pick('recurrenceRule'),
    // The group is as fresh as its most recently checked copy
    lastVerified: group.map(e => e.lastVerified ?? '').sort().pop() || best.lastVerified,
  };
}

/**
 * Merge duplicate listings. Events are only ever compared within the same
 * area + date, so this stays fast even with thousands of rows.
 */
export function mergeDuplicates(events: Event[]): Event[] {
  const buckets = new Map<string, Event[][]>();
  const order: string[] = [];

  for (const e of events) {
    const key = `${hubForEvent(e).slug}|${e.startDate ?? ''}`;
    let groups = buckets.get(key);
    if (!groups) {
      groups = [];
      buckets.set(key, groups);
      order.push(key);
    }
    const home = groups.find(g => g.some(member => sameEvent(member, e)));
    if (home) home.push(e);
    else groups.push([e]);
  }

  const out: Event[] = [];
  for (const key of order) {
    for (const group of buckets.get(key)!) out.push(group.length === 1 ? { ...group[0], name: cleanName(group[0].name) } : mergeGroup(group));
  }
  return out;
}
