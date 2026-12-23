import { Event } from '@/types/event';

// ─────────────────────────────────────────────────────────────────────────
// Happy hour helpers — a "happy hour" is any event with category Happy Hour,
// or one whose name/tags say so. They're pulled OUT of the normal event
// timeline and shown on their own tab: one card per venue, listing each of
// that venue's deals (its happy hour plus specials like "Taco Tuesday").
// ─────────────────────────────────────────────────────────────────────────

export function isHappyHour(e: Event): boolean {
  if ((e.category ?? '').trim().toLowerCase() === 'happy hour') return true;
  if (/\bhappy hour\b/i.test(e.name)) return true;
  return e.tags.some(t => /\bhappy hour\b/i.test(t));
}

const DAY_IDX: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

// A real day name or abbreviation — NOT any word that merely starts with one
// ("Sunset", "Monthly", "Friendly", "Wedding" must not count as days).
const DAY =
  '(sun|mon|tue|wed|thu|fri|sat)(?:day|sday|nesday|rsday|urday|s|rs|r)?s?\\.?';

/**
 * Parse the weekdays a happy hour runs from free text like
 * "Mon–Fri 3–6 PM", "Every Thursday", "Daily 4-6", "Weekends".
 * Returns sorted unique day indices (0 = Sunday). Empty = unknown.
 */
export function parseDays(text: string | null | undefined): number[] {
  const t = (text ?? '').toLowerCase();
  if (!t.trim()) return [];
  if (/\b(daily|every ?day|all week|7 days)\b/.test(t)) return [0, 1, 2, 3, 4, 5, 6];

  const days = new Set<number>();
  if (/\bweekdays?\b/.test(t)) [1, 2, 3, 4, 5].forEach(d => days.add(d));
  if (/\bweekends?\b/.test(t)) [0, 6].forEach(d => days.add(d));

  // Ranges: "mon–fri", "thursday through sunday" (ranges may wrap the week)
  const range = new RegExp(`\\b${DAY}\\s*(?:[-–—]|to\\s|through\\s|thru\\s)\\s*${DAY}\\b`, 'g');
  const consumed: Array<[number, number]> = [];
  let m: RegExpExecArray | null;
  while ((m = range.exec(t))) {
    let d = DAY_IDX[m[1]];
    const end = DAY_IDX[m[2]];
    if (d === undefined || end === undefined) continue;
    days.add(d);
    let guard = 0;
    while (d !== end && guard++ < 7) {
      d = (d + 1) % 7;
      days.add(d);
    }
    consumed.push([m.index, m.index + m[0].length]);
  }

  // Single day mentions outside any range
  const single = new RegExp(`\\b${DAY}\\b`, 'g');
  while ((m = single.exec(t))) {
    const pos = m.index;
    if (consumed.some(([s, e]) => pos >= s && pos < e)) continue;
    days.add(DAY_IDX[m[1]]);
  }

  return Array.from(days).sort((a, b) => a - b);
}

/** Days a happy hour runs, checking its fields in order of reliability. */
export function happyHourDays(e: Event): number[] {
  for (const src of [e.recurrenceRule, e.name, e.description, e.notes]) {
    const days = parseDays(src);
    if (days.length > 0) return days;
  }
  return [];
}

/** One venue's card on the Happy Hour tab. */
export interface VenueDeals {
  venue: string;
  deals: Event[]; // the venue's happy hour first, then its specials in week order
}

/** A venue's older deals are hidden once they trail its newest check by this long. */
const DEAL_STALE_GAP_DAYS = 45;

const norm = (v: string | null | undefined) =>
  (v ?? '').toLowerCase().replace(/&/g, ' and ').replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

// "Walt & Whitman Brewing" and "Walt and Whitman Brewing Company" are one venue
const venueKey = (e: Event) =>
  norm(e.venue || e.name).replace(/\b(company|co|inc|llc)\b/g, ' ').replace(/\s+/g, ' ').trim();

const isGenericName = (name: string) => /^(happy hours?|specials?)\b/i.test(name.trim());

const verifiedDay = (e: Event) =>
  e.lastVerified && /^\d{4}-\d{2}-\d{2}/.test(e.lastVerified) ? e.lastVerified.slice(0, 10) : '';

const dayGap = (a: string, b: string) =>
  Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);

/** Group happy-hour rows into one entry per venue, each with all of its deals. */
export function groupHappyHours(events: Event[]): VenueDeals[] {
  const groups = new Map<string, Event[]>();
  for (const e of events) {
    const key = venueKey(e);
    const list = groups.get(key) ?? [];
    if (!groups.has(key)) groups.set(key, list);
    // The same deal read twice → keep the more recently checked copy
    const same = list.findIndex(d => norm(d.name) === norm(e.name));
    if (same === -1) list.push(e);
    else if (verifiedDay(e) > verifiedDay(list[same])) list[same] = e;
  }

  const firstDay = (e: Event) => {
    const d = happyHourDays(e).map(x => (x + 6) % 7); // Monday first
    return d.length ? Math.min(...d) : 7;
  };

  return Array.from(groups.values()).map(list => {
    const newest = list.map(verifiedDay).sort().pop() ?? '';
    const fresh = list.filter(e => {
      const v = verifiedDay(e);
      return !v || !newest || dayGap(v, newest) <= DEAL_STALE_GAP_DAYS;
    });
    const deals = fresh.sort((a, b) => {
      const ga = isGenericName(a.name) ? 0 : 1, gb = isGenericName(b.name) ? 0 : 1;
      if (ga !== gb) return ga - gb;
      return firstDay(a) - firstDay(b) || a.name.localeCompare(b.name);
    });
    return { venue: deals[0].venue || deals[0].name, deals };
  });
}
