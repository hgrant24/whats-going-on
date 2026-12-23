import Papa from 'papaparse';
import { Event, EventsData, RawSubmission } from '@/types/event';
import { cleanTown, hubForEvent, hubFromTown } from '@/lib/locations';
import { isHappyHour } from '@/lib/happyHour';
import { mergeDuplicates } from '@/lib/dedupe';
import { expandRecurring, inSeason, isPlaceholder, isStale, todayISO } from '@/lib/schedule';

function normalizeKey(key: string): string {
  return key.toLowerCase().trim().replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, '');
}

function parseBoolean(value: string | undefined): boolean | null {
  if (!value) return null;
  const v = value.toLowerCase().trim();
  if (['yes', 'true', 'y', '1'].includes(v)) return true;
  if (['no', 'false', 'n', '0'].includes(v)) return false;
  return null;
}

function parseDate(dateStr: string | undefined | null): string | null {
  if (!dateStr?.trim()) return null;
  const s = dateStr.trim();

  // Already ISO YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;

  // MM/DD/YYYY or M/D/YYYY
  const mdy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (mdy) {
    const [, m, d, y] = mdy;
    return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  }

  // Fallback: let Date constructor try
  const date = new Date(s);
  if (!isNaN(date.getTime())) {
    const y = date.getFullYear();
    const mo = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${mo}-${d}`;
  }

  return null;
}

function parseTags(tagsStr: string | undefined): string[] {
  if (!tagsStr?.trim()) return [];
  return tagsStr.split(',').map(t => t.trim()).filter(Boolean);
}

async function fetchCsv(url: string): Promise<string | null> {
  try {
    // 60s keeps the "new events show up in 2–5 minutes" promise on the submit
    // confirmation honest (extraction takes ~1 min, then the page refreshes).
    const res = await fetch(url, { next: { revalidate: 60 } });
    if (!res.ok) {
      console.error(`CSV fetch failed: ${res.status} ${res.statusText} — ${url}`);
      return null;
    }
    return await res.text();
  } catch (err) {
    console.error('CSV fetch error:', err);
    return null;
  }
}

function parseApprovedRows(rows: Record<string, string>[]): Event[] {
  return rows
    .map((row, idx) => {
      const n: Record<string, string> = {};
      Object.entries(row).forEach(([k, v]) => { n[normalizeKey(k)] = (v ?? '').trim(); });

      const get = (...keys: string[]): string => {
        for (const k of keys) { if (n[k]) return n[k]; }
        return '';
      };

      const name = get('event_name', 'name', 'title', 'event');
      if (!name) return null;

      return {
        id: `event-${idx}`,
        name,
        venue: get('venue', 'place'),
        town: cleanTown(get('town', 'city', 'location_town')),
        category: get('category', 'type', 'event_type') || 'Other',
        startDate: parseDate(get('start_date', 'date', 'event_date', 'start')),
        startTime: padTime(get('start_time', 'time', 'event_time', 'starts')) || null,
        endTime: get('end_time', 'ends', 'end') || null,
        isRecurring: parseBoolean(get('recurring_', 'recurring', 'is_recurring', 'repeats')) ?? false,
        recurrenceRule: get('recurrence_rule', 'recurrence', 'repeat_rule', 'schedule') || null,
        description: get('description', 'details', 'about') || null,
        sourceLink: get('source_link', 'link', 'url', 'website', 'source') || null,
        lastVerified: get('last_verified', 'verified', 'last_updated') || null,
        tags: parseTags(get('tags', 'tag')),
        cost: get('cost', 'price', 'admission', 'fee') || null,
        ageFriendly: parseBoolean(get('age_friendly_', 'age_friendly', 'family_friendly', 'all_ages')) ?? null,
        outdoor: parseBoolean(get('outdoor_', 'outdoor', 'outside')) ?? null,
        imageUrl: get('image_url', 'image', 'photo', 'img') || null,
        notes: get('notes', 'additional_notes', 'extra') || null,
        submittedBy: get('submitted_by', 'submittedby', 'added_by', 'your_name', 'submitter') || null,
        location: get('location', 'hub', 'area') || null,
      } as Event;
    })
    .filter((e): e is Event => e !== null);
}

function parseRawRows(rows: Record<string, string>[]): RawSubmission[] {
  return rows.map((row, idx) => {
    const n: Record<string, string> = {};
    Object.entries(row).forEach(([k, v]) => { n[normalizeKey(k)] = (v ?? '').trim(); });
    return {
      timestamp: n['timestamp'] || `Row ${idx + 1}`,
      link: n['link'] || n['url'] || '',
      notes: n['notes'] || '',
    };
  });
}

// Listings that are scraping leftovers rather than real public events:
// WordPress marks password-protected / private posts with these prefixes.
function isJunk(e: Event): boolean {
  return /^\s*(protected|private)\s*:/i.test(e.name);
}

/**
 * Turn raw sheet rows into what the site shows:
 *  - past dates dropped (including old copies of weekly events)
 *  - weekly events stored once are turned into their upcoming dates
 *  - duplicate listings merged
 */
export function buildEvents(parsed: Event[], today: string): Event[] {
  const clean = tagAreas(parsed.filter(e => !isJunk(e)));

  // Dated rows: upcoming only. A repeating event's old dated copies are also
  // dropped once its season is over ("Every Wednesday, Oct 14 – Nov 18").
  const dated = clean.filter(
    e => e.startDate && e.startDate >= today && (!e.isRecurring || inSeason(e, e.startDate, today)),
  );
  // Undated rows with no day or schedule at all ("frequency not specified") say nothing useful
  const undated = clean.filter(e => !e.startDate && !isPlaceholder(e));
  // A deal the venue's page stopped listing months ago is probably gone — same rule as weekly events
  const happyHours = undated.filter(e => isHappyHour(e) && !isStale(e, today));
  const { occurrences, unplaced } = expandRecurring(undated.filter(e => !isHappyHour(e)), today);

  return mergeDuplicates([...dated, ...occurrences, ...unplaced, ...happyHours]);
}

/**
 * Give every event an area. One venue's calendar belongs to one area, so the
 * decision is made per SOURCE, not per row:
 *  1. If any of a source's rows were filed under an area on purpose (a
 *     Location tag), every row from that source goes there.
 *  2. Otherwise the towns vote, and a clear majority (80%+) wins.
 *  3. Otherwise each row goes by its own town.
 * Step 1 matters because extraction sometimes stamps a venue with the wrong
 * default town — a Hyannis club labeled "Bristol" must not land on Bristol.
 * When a row's town disagrees with the area it ends up in, the town shown is
 * corrected to the one that source's other rows use.
 */
function tagAreas(events: Event[]): Event[] {
  interface Tally { tags: Map<string, number>; towns: Map<string, number>; townNames: Map<string, Map<string, number>> }
  const bySource = new Map<string, Tally>();
  const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);

  for (const e of events) {
    if (!e.sourceLink) continue;
    let t = bySource.get(e.sourceLink);
    if (!t) {
      t = { tags: new Map(), towns: new Map(), townNames: new Map() };
      bySource.set(e.sourceLink, t);
    }
    if (e.location) bump(t.tags, hubForEvent(e).name);
    const townHub = hubFromTown(e.town);
    if (townHub) {
      bump(t.towns, townHub.name);
      if (!t.townNames.has(townHub.name)) t.townNames.set(townHub.name, new Map());
      bump(t.townNames.get(townHub.name)!, e.town);
    }
  }

  const top = (m: Map<string, number>): [string, number] | null =>
    m.size === 0 ? null : Array.from(m.entries()).sort((a, b) => b[1] - a[1])[0];
  const total = (m: Map<string, number>) => Array.from(m.values()).reduce((a, b) => a + b, 0);

  // A town from a different area than the one the event is filed under is a
  // mislabel → show the town this source normally uses in that area instead.
  const fixTown = (e: Event, area: string, t: Tally | undefined): Event => {
    const own = hubFromTown(e.town);
    if (!own || own.name === area) return { ...e, location: area };
    const usual = t ? top(t.townNames.get(area) ?? new Map()) : null;
    return { ...e, location: area, town: usual ? usual[0] : '' };
  };

  return events.map(e => {
    const t = e.sourceLink ? bySource.get(e.sourceLink) : undefined;
    if (e.location) return fixTown(e, hubForEvent(e).name, t);
    let area: string | null = null;
    if (t) {
      const tag = top(t.tags);
      const town = top(t.towns);
      if (tag) area = tag[0];
      else if (town && town[1] / total(t.towns) >= 0.8) area = town[0];
    }
    return fixTown(e, area ?? hubForEvent(e).name, t);
  });
}

export async function fetchEvents(): Promise<EventsData> {
  const csvUrl = process.env.GOOGLE_SHEET_CSV_URL;
  const rawUrl = process.env.RAW_SUBMISSIONS_CSV_URL;

  if (!csvUrl) {
    return {
      events: [],
      rawSubmissions: [],
      hasApprovedTab: false,
      today: todayISO(),
      error: 'GOOGLE_SHEET_CSV_URL is not set. Add it to your environment variables.',
    };
  }

  const csvText = await fetchCsv(csvUrl);
  if (!csvText) {
    return {
      events: [],
      rawSubmissions: [],
      hasApprovedTab: false,
      today: todayISO(),
      error: 'Could not load events from Google Sheets. Please check back soon.',
    };
  }

  const result = Papa.parse<Record<string, string>>(csvText, {
    header: true,
    skipEmptyLines: true,
    transformHeader: (h) => h.trim(),
  });

  if (result.errors.length > 0) {
    console.error('CSV parse errors:', result.errors);
  }

  const rows = result.data.filter(row => Object.values(row).some(v => v?.trim()));

  if (rows.length === 0) {
    return { events: [], rawSubmissions: [], hasApprovedTab: false, today: todayISO(), error: null };
  }

  const keys = Object.keys(rows[0]).map(normalizeKey);
  const hasName = keys.some(k => ['event_name', 'name', 'title'].includes(k));
  const hasVenue = keys.some(k => k === 'venue');
  const hasDate = keys.some(k => ['start_date', 'date', 'event_date'].includes(k));
  const isApprovedSheet = hasName || (hasVenue && hasDate);

  if (isApprovedSheet) {
    const today = todayISO();
    const events = buildEvents(parseApprovedRows(rows), today);

    let rawSubmissions: RawSubmission[] = [];
    if (rawUrl) {
      const rawText = await fetchCsv(rawUrl);
      if (rawText) {
        const rawResult = Papa.parse<Record<string, string>>(rawText, {
          header: true,
          skipEmptyLines: true,
        });
        rawSubmissions = parseRawRows(rawResult.data);
      }
    }

    return { events, rawSubmissions, hasApprovedTab: true, today, error: null };
  }

  // Looks like raw form submissions
  const rawSubmissions = parseRawRows(rows);
  return { events: [], rawSubmissions, hasApprovedTab: false, today: todayISO(), error: null };
}

/** Sort key: by date, then start time (events with no time go last), then name. */
/** "9:00" → "09:00" so times sort (and compare) correctly as text. */
function padTime(t: string): string {
  const m = (t ?? '').trim().match(/^(\d{1,2}):(\d{2})/);
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : (t ?? '').trim();
}

function byWhen(a: Event, b: Event): number {
  const d = (a.startDate ?? '').localeCompare(b.startDate ?? '');
  if (d !== 0) return d;
  const ta = a.startTime || '99:99';
  const tb = b.startTime || '99:99';
  if (ta !== tb) return ta.localeCompare(tb);
  return a.name.localeCompare(b.name);
}

/**
 * Split one area's events into the three things a page shows:
 *  - dated:      everything with a date, soonest first
 *  - ongoing:    repeating events that can't be pinned to specific days
 *  - happyHours: happy hours and food/drink specials, shown on their own tab
 *                (grouped into one card per venue there)
 */
export function splitForDisplay(events: Event[]): { dated: Event[]; ongoing: Event[]; happyHours: Event[] } {
  const happyHours: Event[] = [];
  const seen = new Set<string>();
  const norm = (v: string | null) => (v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

  const rest: Event[] = [];
  // Undated rows first — they carry the canonical happy hour schedule
  const ordered = [...events.filter(e => !e.startDate), ...events.filter(e => e.startDate)];
  for (const e of ordered) {
    if (!isHappyHour(e)) {
      rest.push(e);
      continue;
    }
    const key = `${norm(e.venue || e.name)}|${norm(e.name)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    happyHours.push(e);
  }

  const dated = rest.filter(e => e.startDate).sort(byWhen);
  // An "ongoing" entry is redundant when the same event already shows on real dates
  const onDates = new Set(dated.map(e => `${norm(e.name)}|${norm(e.venue)}`));
  const ongoing = rest
    .filter(e => !e.startDate && !onDates.has(`${norm(e.name)}|${norm(e.venue)}`))
    .sort((a, b) => a.name.localeCompare(b.name));

  return { dated, ongoing, happyHours };
}

export { formatEventDate, formatTime } from '@/lib/format';
