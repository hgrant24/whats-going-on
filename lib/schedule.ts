import { Event } from '@/types/event';
import { parseDays } from '@/lib/happyHour';

// ─────────────────────────────────────────────────────────────────────────
// Dates & repeating events.
//
// A weekly event is stored in the sheet ONCE (no start date, Recurring = Yes,
// Recurrence rule = "Every Wednesday"). The site turns that one row into the
// actual upcoming dates here, so the sheet stays small and a weekly event
// never "runs out" of dates.
// ─────────────────────────────────────────────────────────────────────────

const TZ = 'America/New_York'; // every hub is on US Eastern time

/** Today's date in Eastern time, as YYYY-MM-DD (the server itself runs on UTC). */
export function todayISO(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** YYYY-MM-DD plus N days (pure calendar math, no time zones involved). */
export function addDaysISO(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

/** Day of week for a YYYY-MM-DD date (0 = Sunday). */
export function weekdayOf(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** Whole days from a to b (b - a). */
export function daysBetween(a: string, b: string): number {
  const t = (s: string) => {
    const [y, m, d] = s.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((t(b) - t(a)) / 86400000);
}

export interface Schedule {
  days: number[];              // weekdays it runs on (0 = Sunday)
  nth: number[] | null;        // e.g. [1] = first <weekday> of the month, [-1] = last; null = every week
}

const ORDINALS: Array<[RegExp, number]> = [
  [/\b(first|1st)\b/, 1],
  [/\b(second|2nd)\b/, 2],
  [/\b(third|3rd)\b/, 3],
  [/\b(fourth|4th)\b/, 4],
  [/\blast\b/, -1],
];

/**
 * Read a recurrence rule like "Every Wednesday", "Thu–Sat", "First Friday of
 * the month". Returns null when the rule can't be turned into dates (e.g.
 * "every other week", "monthly", or no weekday at all) — those events are
 * listed under "Ongoing" instead of on specific days.
 */
export function parseSchedule(rule: string | null | undefined): Schedule | null {
  const t = (rule ?? '').toLowerCase();
  if (!t.trim()) return null;
  if (/\b(every other|bi-?weekly|alternat|fortnight)/.test(t)) return null;

  const days = parseDays(t);
  if (days.length === 0) return null;

  const nth = ORDINALS.filter(([re]) => re.test(t)).map(([, n]) => n);
  if (nth.length > 0) return { days, nth };
  if (/\bmonthly\b/.test(t)) return null; // "monthly" with no "first/second…" — can't place it
  return { days, nth: null };
}

/** Is this date the nth (or last, n = -1) occurrence of its weekday in its month? */
function isNthWeekday(iso: string, nth: number[]): boolean {
  const day = Number(iso.slice(8, 10));
  const ordinal = Math.ceil(day / 7);
  if (nth.includes(ordinal)) return true;
  if (nth.includes(-1)) return addDaysISO(iso, 7).slice(5, 7) !== iso.slice(5, 7);
  return false;
}

// ── Seasons: "Every Saturday, Jan 30 – Mar 27, 2027", "through November 5" ──
const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};
const MONTH_RE = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?';

export interface DateWindow {
  start: string | null; // first day the event runs (YYYY-MM-DD), or null = already running
  end: string | null;   // last day it runs, or null = no known end
}

const iso = (y: number, m: number, d: number) =>
  `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

/**
 * Read the dates a repeating event is limited to, from its rule text.
 * `ref` is when the rule was written (its "last verified" date) and is used to
 * fill in a missing year. Returns null when the rule names no dates.
 */
export function ruleWindow(rule: string | null | undefined, ref: string): DateWindow | null {
  const t = (rule ?? '').toLowerCase();
  if (!t.trim()) return null;

  // "Month D", "Month D–D", optional ", YYYY"
  const re = new RegExp(
    `\\b${MONTH_RE}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:\\s*[-–—]\\s*(\\d{1,2})(?:st|nd|rd|th)?(?![\\d:]|\\s*(?:am|pm)))?(?:,?\\s*(\\d{4}))?`,
    'g',
  );
  interface Hit { m: number; d: number; y: number | null; pos: number }
  const hits: Hit[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(t))) {
    const m = MONTHS[match[1]];
    const y = match[4] ? Number(match[4]) : null;
    hits.push({ m, d: Number(match[2]), y, pos: match.index });
    if (match[3]) hits.push({ m, d: Number(match[3]), y, pos: match.index });
  }
  if (hits.length === 0) return null;

  // Fill missing years. First borrow from a later date that states its year…
  for (let i = hits.length - 1; i >= 0; i--) {
    if (hits[i].y !== null) continue;
    const later = hits.slice(i + 1).find(h => h.y !== null);
    // "October 27 – June 29, 2027" → October belongs to the year before
    if (later) hits[i].y = hits[i].m > later.m ? (later.y as number) - 1 : (later.y as number);
  }
  // …then, where no year is written at all, pick the year that puts the first
  // date nearest to when the rule was written, and keep later dates in order.
  const refYear = Number(ref.slice(0, 4));
  for (let i = 0; i < hits.length; i++) {
    if (hits[i].y !== null) continue;
    if (i === 0) {
      hits[i].y = [refYear - 1, refYear, refYear + 1].reduce((best, y) =>
        Math.abs(daysBetween(ref, iso(y, hits[i].m, hits[i].d))) < Math.abs(daysBetween(ref, iso(best, hits[i].m, hits[i].d))) ? y : best,
      refYear);
    } else {
      hits[i].y = hits[i - 1].y;
    }
  }
  // An end that lands before its start wraps into the next year
  for (let i = 1; i < hits.length; i++) {
    const a = hits[i - 1];
    const b = hits[i];
    if (iso(b.y as number, b.m, b.d) < iso(a.y as number, a.m, a.d)) b.y = (a.y as number) + 1;
  }

  const first = hits[0];
  const last = hits[hits.length - 1];
  const firstISO = iso(first.y as number, first.m, first.d);
  const lastISO = iso(last.y as number, last.m, last.d);

  if (hits.length >= 2) return { start: firstISO, end: lastISO };

  // One date: which side of the season is it?
  const before = t.slice(0, first.pos);
  if (/\b(through|thru|until|till|til|ends?|ending|to)\s*$/.test(before)) return { start: null, end: firstISO };
  if (/\b(starting|starts?|from|beginning|begins?|since|after)\s*$/.test(before)) return { start: firstISO, end: null };
  return { start: firstISO, end: firstISO }; // a single named date
}

/** Months an event skips: "3rd Saturday of the month, no event in December". */
function skippedMonths(rule: string | null | undefined): number[] {
  const t = (rule ?? '').toLowerCase();
  const out: number[] = [];
  const re = new RegExp(`\\b(?:no|not|except|excluding|skips?)\\b[^.;]{0,40}?\\b${MONTH_RE}`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(t))) out.push(MONTHS[m[1]]);
  return out;
}

/** Is `date` inside the event's season (if its rule names one)? */
export function inSeason(e: Event, date: string, today: string): boolean {
  const ref = e.lastVerified && /^\d{4}-\d{2}-\d{2}/.test(e.lastVerified) ? e.lastVerified.slice(0, 10) : today;
  const w = ruleWindow(e.recurrenceRule, ref);
  if (w) {
    if (w.start && date < w.start) return false;
    if (w.end && date > w.end) return false;
  }
  return !skippedMonths(e.recurrenceRule).includes(Number(date.slice(5, 7)));
}

/** Has the event's season already finished? */
export function seasonOver(e: Event, today: string): boolean {
  const ref = e.lastVerified && /^\d{4}-\d{2}-\d{2}/.test(e.lastVerified) ? e.lastVerified.slice(0, 10) : today;
  const w = ruleWindow(e.recurrenceRule, ref);
  return !!(w && w.end && w.end < today);
}

const FULL_DAY_NAME = /\b(sun|mon|tues|wednes|thurs|fri|satur)days?\b/i;

/**
 * A weekly event is shown only if its source confirmed it recently. Web pages
 * are re-read every 1–5 weeks, so 75 days allows for a missed check or two.
 * Flyers, photos and typed-in notes can't be re-read, so they get longer.
 */
export const RECURRING_FRESH_DAYS = 75;
export const RECURRING_FRESH_DAYS_MANUAL = 120;

function freshDays(e: Event): number {
  const src = (e.sourceLink ?? '').toLowerCase();
  const rereadable = /^https?:\/\//.test(src) && !src.includes('drive.google.com');
  return rereadable ? RECURRING_FRESH_DAYS : RECURRING_FRESH_DAYS_MANUAL;
}
/** Has this weekly / ongoing row gone too long without its source confirming it? */
export function isStale(e: Event, today: string): boolean {
  if (!e.lastVerified || !/^\d{4}-\d{2}-\d{2}/.test(e.lastVerified)) return false;
  return daysBetween(e.lastVerified.slice(0, 10), today) > freshDays(e);
}

/**
 * "Trivia Nights — Recurring (frequency not specified)", "Specials being
 * updated", "See venue for current schedule": the source mentioned something
 * but gave no day, so there is nothing a reader can act on. Only undated rows
 * whose rule names no weekday count. (Same rule as the script's isPlaceholder_.)
 */
const PLACEHOLDER_RE = new RegExp(
  '\\bnot specified\\b|\\bschedule (?:varies|available|not|tbd)\\b|\\bbeing updated\\b|' +
    '\\bsee (?:the |our |their )?(?:venue|website|facebook|instagram)\\b|' +
    '\\b(?:check|visit|call) (?:the |our |their )?(?:venue|website|facebook|instagram)\\b|' +
    '\\b(?:tbd|tba|to be announced|to be determined)\\b',
  'i',
);
export function isPlaceholder(e: Event): boolean {
  if (e.startDate) return false;
  const rule = e.recurrenceRule ?? '';
  return parseDays(rule).length === 0 && PLACEHOLDER_RE.test(rule);
}

/** How far ahead weekly events are turned into dates. */
export const EXPAND_DAYS = 56;

/**
 * Turn undated repeating rows into one event per upcoming date.
 * Returns the dated occurrences plus the rows that couldn't be placed on dates.
 */
/** An event on this many weekdays or more counts as "every day": shown once, not per day. */
export const DAILY_MIN_DAYS = 5;

export function expandRecurring(
  rows: Event[],
  today: string,
  horizonDays: number = EXPAND_DAYS,
): { occurrences: Event[]; unplaced: Event[] } {
  const occurrences: Event[] = [];
  const unplaced: Event[] = [];

  for (const e of rows) {
    // Stale: the source hasn't confirmed this event recently — stop showing it
    if (isStale(e, today)) continue;

    // Its season has ended ("through November 5") — it's over, drop it
    if (seasonOver(e, today)) continue;

    // The rule decides the days; a name only counts if it spells a day out
    // in full ("Food Truck Tuesdays"), so "Sunset Reggae" isn't read as Sunday.
    const schedule =
      parseSchedule(e.recurrenceRule) ?? (FULL_DAY_NAME.test(e.name) ? parseSchedule(e.name) : null);
    if (!schedule) {
      unplaced.push(e);
      continue;
    }

    // Runs most days of the week (daily specials, a holiday light show): list
    // it once under "Ongoing" instead of repeating it on every single day.
    if (schedule.days.length >= DAILY_MIN_DAYS && !schedule.nth) {
      const soon = Array.from({ length: 8 }, (_, i) => addDaysISO(today, i));
      if (soon.some(d => inSeason(e, d, today))) unplaced.push(e);
      continue;
    }

    for (let i = 0; i <= horizonDays; i++) {
      const date = addDaysISO(today, i);
      if (!schedule.days.includes(weekdayOf(date))) continue;
      if (schedule.nth && !isNthWeekday(date, schedule.nth)) continue;
      if (!inSeason(e, date, today)) continue;
      occurrences.push({ ...e, id: `${e.id}-${date}`, startDate: date, isRecurring: true });
    }
  }

  return { occurrences, unplaced };
}

// ── Holidays ──────────────────────────────────────────────────────────────
// Weekly events are often off on major holidays. We can't know for sure, so
// the day gets a gentle note instead of silently listing (or hiding) them.
export function holidayName(iso: string): string | null {
  const [y, m, d] = iso.split('-').map(Number);
  if (m === 1 && d === 1) return "New Year's Day";
  if (m === 7 && d === 4) return 'July 4th';
  if (m === 12 && d === 24) return 'Christmas Eve';
  if (m === 12 && d === 25) return 'Christmas Day';
  if (m === 12 && d === 31) return "New Year's Eve";
  if (m === 11 && weekdayOf(iso) === 4 && Math.ceil(d / 7) === 4) return 'Thanksgiving';
  void y;
  return null;
}
